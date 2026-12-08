'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fork, spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { BACKEND_FILES, transformBackend } = require('./backend.cjs');
const { NETWORK_ERROR, assertNetworkDestination, safeRequestPath, allowedLocalRequest, constantTimeToken, createPdfBridge, createLocalServer } = require('./runtime/backend-entry.cjs');
const source = path.resolve(__dirname, '..');
const ENTRY = path.join(__dirname, 'runtime/backend-entry.cjs');
const PDF = Buffer.from('%PDF-1.4\n% synthetic bridge fixture\n%%EOF\n');

async function fixture(t, product) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'live-offline-backend-test-'));
  const stoppers = new Set();
  // Windows cannot remove SQLite files while a child still owns them. Use one
  // hook, including when a later assertion or startup fails, so order is fixed.
  t.after(async () => {
    const stopped = await Promise.allSettled([...stoppers].map(stop => stop()));
    const failures = stopped.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Could not stop synthetic backends before cleanup');
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const data = path.join(root, 'data');
  await fs.mkdir(data);
  await fs.mkdir(path.join(root, 'runtime'));
  await fs.copyFile(ENTRY, path.join(root, 'runtime/backend-entry.cjs'));
  await fs.symlink(path.join(__dirname, 'node_modules'), path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const file of BACKEND_FILES[product]) {
    const destination = path.join(root, 'resources/backend', file);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, transformBackend(file, await fs.readFile(path.join(source, file)), product));
  }
  const token = crypto.randomBytes(32).toString('hex');
  if (product === 'equipo') {
    await fs.writeFile(path.join(data, 'inventario-bodega.json'), JSON.stringify({ savedAt: '2026-12-01T12:00:00.000Z',
      state: { datasetId: 'synthetic-offline', items: [{ id: 'synthetic-unit', name: 'Unidad sintética', category: 'Audio', itemType: 'equipo', quantity: 3 }], movements: [], logs: [] } }));
    await fs.writeFile(path.join(data, 'equipment-catalog.json'), JSON.stringify({ version: 'synthetic-offline', groups: [], services: {} }));
  } else {
    await fs.writeFile(path.join(data, 'luxury-travel.json'), JSON.stringify({ schemaVersion: 13,
      users: [],
      clients: [], drivers: [], vehicles: [], quotes: [], itineraries: [], history: [],
      rates: { pricePerKm: 5, pricePerMinute: 1, minimumFare: 0, taxPercent: 12 },
      settings: { companyName: 'Synthetic Test Company', currency: 'GTQ', quotePrefix: 'SYN' } }));
  }
  return { root, data, token, product, stoppers };
}

async function launch(t, f, options = {}) {
  const child = fork(path.join(f.root, 'runtime/backend-entry.cjs'), [], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      ELECTRON_RUN_AS_NODE: '1', LIVE_DESKTOP_PRODUCT: f.product, LIVE_DESKTOP_DATA_DIR: f.data, LIVE_DESKTOP_TOKEN: f.token, ...options.env },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced',
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data.toString(); });
  const prints = [], messages = [];
  child.on('message', message => {
    messages.push(message);
    if (message.type !== 'print-pdf') return;
    prints.push(message);
    const result = options.print ? options.print(message) : { data: PDF };
    if (result && child.connected) child.send({ type: 'print-pdf-result', id: message.id, ...result });
  });
  let stopping;
  const stop = () => stopping ||= (async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'close');
    const forced = setTimeout(() => child.kill('SIGKILL'), 5000);
    let timeout;
    try {
      if (child.connected) child.send({ type: 'shutdown' }, error => { if (error) child.kill(); });
      else child.kill();
      await Promise.race([exited, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Synthetic backend did not close within ten seconds')), 10000);
      })]);
    } finally { clearTimeout(forced); clearTimeout(timeout); }
  })();
  f.stoppers.add(stop);
  const startup = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Backend startup timeout: ' + stderr)), 15000);
    const onExit = code => { clearTimeout(timer); reject(new Error(`Backend exited ${code}: ${stderr}`)); };
    child.once('exit', onExit);
    child.on('message', message => {
      if (!['ready', 'startup-error'].includes(message.type)) return;
      clearTimeout(timer); child.removeListener('exit', onExit); resolve(message);
    });
  });
  let cookie = '';
  const api = async (route, { method = 'GET', body, headers = {}, authenticated = true, withToken = true } = {}) => {
    const response = await fetch(`http://127.0.0.1:${startup.port}${route}`, {
      method, headers: { ...(withToken ? { 'x-live-desktop-token': f.token } : {}), 'x-forwarded-host': 'localhost',
        ...(authenticated && cookie ? { Cookie: cookie } : {}), ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(15000),
    });
    return response;
  };
  const session = async () => {
    const response = await api(f.product === 'luxury' ? '/luxury/api/session' : '/api/sesion');
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(f.product === 'luxury' ? result.user.id : result.userId, 'desktop-local');
    assert.equal(f.product === 'luxury' ? result.user.role : result.role, 'administrador');
    if (f.product === 'equipo') { assert.equal(result.authenticated, true); assert.ok(result.permissions.every(p => /^(equipment|warehouse)\./.test(p))); }
    return result;
  };
  return { child, startup, prints, messages, stop, api, session, get stderr() { return stderr; } };
}

async function json(response, expected = 200) {
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

test('backend build allows code only, removes seeds and leaves original web sources unchanged', async () => {
  for (const product of Object.keys(BACKEND_FILES)) {
    assert.equal(new Set(BACKEND_FILES[product]).size, BACKEND_FILES[product].length);
    for (const file of BACKEND_FILES[product]) {
      assert.doesNotMatch(file, /(?:^|\/)(?:\.env|data|inventory-initial-state|equipment-catalog)/);
      const before = await fs.readFile(path.join(source, file));
      const built = transformBackend(file, before, product);
      assert.ok(built.length);
      assert.deepEqual(await fs.readFile(path.join(source, file)), before);
    }
  }
  const db = transformBackend('luxury/lib/db.js', await fs.readFile(path.join(source, 'luxury/lib/db.js')), 'luxury').toString();
  assert.doesNotMatch(db, /hashPassword\("Luxury2026!"\)|Piloto de demostración|plate: "SPRINTER-/);
  assert.throws(() => transformBackend('server.js', 'changed-unexpectedly', 'equipo'), /adaptar/);
  assert.throws(() => transformBackend('usuarios-live.json', '{}', 'equipo'), /no permitido/);
});

test('every packaged backend has identical output for LF and Windows CRLF checkouts', async () => {
  for (const [product, files] of Object.entries(BACKEND_FILES)) {
    for (const file of files) {
      const lf = (await fs.readFile(path.join(source, file), 'utf8')).replace(/\r\n/g, '\n');
      const crlf = lf.replace(/\n/g, '\r\n');
      assert.deepEqual(transformBackend(file, Buffer.from(crlf), product), transformBackend(file, lf, product), `${product}: ${file}`);
    }
  }
});

test('fixture cleanup closes a live SQLite backend before removing its directory', async t => {
  let cleanup;
  const fixtureContext = { after(callback) { assert.equal(cleanup, undefined); cleanup = callback; } };
  t.after(async () => { if (cleanup) await cleanup(); });
  const f = await fixture(fixtureContext, 'equipo');
  const running = await launch(fixtureContext, f);
  assert.equal(running.startup.type, 'ready', running.startup.error);
  assert.equal((await running.api('/api/inventario-bodega')).status, 200);
  assert.equal(running.child.exitCode, null);
  await cleanup();
  assert.equal(running.child.exitCode, 0);
  assert.deepEqual(running.messages.filter(message => message.type === 'closed'), [{ type: 'closed', clean: true }]);
  await assert.rejects(fs.access(f.root), { code: 'ENOENT' });
});

test('local API boundary rejects private, cross-product and encoded traversal routes', () => {
  for (const value of ['/api/../usuarios-live.json', '/api/%2e%2e/x', '/api/a%2fb', '/api/a%5cb', '//remote/x', 'https://remote/api/login', '/api/\u0000x', '/api/\\x']) {
    assert.equal(safeRequestPath(value), null, value);
    assert.equal(allowedLocalRequest('equipo', value, 'GET'), false, value);
  }
  for (const route of ['/api/usuarios', '/usuarios-live.json', '/api/cotizaciones', '/api/requerimientos', '/assets/private.json']) assert.equal(allowedLocalRequest('equipo', route, 'GET'), false);
  assert.equal(allowedLocalRequest('equipo', '/api/cuadros-equipo/catalogo/importar-archivo', 'POST'), true);
  assert.equal(allowedLocalRequest('equipo', '/cuadros-equipo/synthetic.pdf', 'GET'), true);
  assert.equal(allowedLocalRequest('equipo', '/cuadros-equipo/synthetic.pdf', 'PUT'), false);
  assert.equal(allowedLocalRequest('luxury', '/luxury/api/quotes/id/pdf', 'GET'), true);
  assert.equal(allowedLocalRequest('luxury', '/luxury/api/routes/calculate', 'POST'), false);
  assert.equal(allowedLocalRequest('luxury', '/luxury/api/users', 'GET'), false);
  assert.equal(allowedLocalRequest('luxury', '/api/inventario-bodega', 'GET'), false);
  assert.equal(constantTimeToken('secret', 'secret'), true);
  for (const value of [undefined, ['secret'], '', 'wrong', 'secret-extra']) assert.equal(constantTimeToken(value, 'secret'), false);
});

test('network destination checks accept loopback and reject external overrides and Unix sockets', () => {
  for (const value of ['http://127.0.0.1:10/api', 'http://localhost:10', 'http://[::1]:10', { host: 'localhost', port: 10 }, 10]) assert.doesNotThrow(() => assertNetworkDestination(value));
  for (const value of ['https://example.invalid', 'http://127.0.0.1.example.invalid', 'http://u@localhost', 'file:///tmp/x', { host: 'example.invalid' }, { path: '/tmp/socket' }]) {
    assert.throws(() => assertNetworkDestination(value), { code: NETWORK_ERROR });
  }
  assert.throws(() => assertNetworkDestination('http://localhost', { hostname: 'example.invalid' }), { code: NETWORK_ERROR });
  assert.throws(() => assertNetworkDestination({ hostname: 'localhost', host: 'example.invalid', port: 443 }), { code: NETWORK_ERROR });
  assert.throws(() => assertNetworkDestination({ hostname: 'localhost', socketPath: '/tmp/private-socket' }), { code: NETWORK_ERROR });
});

test('real Node transport guard rejects every external transport before DNS while loopback fetch works', async () => {
  const script = `const assert=require('node:assert/strict'); const {installNetworkGuard,NETWORK_ERROR}=require(${JSON.stringify(ENTRY)}); installNetworkGuard();
(async()=>{for(const operation of [()=>fetch('https://example.invalid'),()=>require('http').get('http://example.invalid'),()=>require('https').request('https://example.invalid'),()=>require('net').connect({host:'example.invalid',port:443}),()=>require('tls').connect({host:'example.invalid',port:443})]){try{await operation();throw Error('escaped')}catch(e){assert.equal(e.code,NETWORK_ERROR)}}
const server=require('http').createServer((q,s)=>s.end('local'));await new Promise(r=>server.listen(0,'127.0.0.1',r));assert.equal(await (await fetch('http://127.0.0.1:'+server.address().port)).text(),'local');await new Promise(r=>server.close(r));})().catch(e=>{console.error(e);process.exitCode=1});`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
  let output = ''; child.stderr.on('data', data => { output += data; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
});

function channel() {
  const c = new EventEmitter(); c.connected = true; c.sent = [];
  c.send = (value, callback) => { c.sent.push(value); callback?.(); };
  return c;
}
test('PDF bridge correlates messages, preserves page options and validates binary output', async () => {
  const c = channel(); const print = createPdfBridge(c, { timeoutMs: 200 });
  const result = print('<section>one</section>', { paperWidth: 11, paperHeight: 8.5, documentSelector: '.document', unsafe: 'discard' });
  const request = c.sent[0];
  assert.equal(request.type, 'print-pdf');
  assert.deepEqual(request.options, { documentSelector: '.document', paperWidth: 11, paperHeight: 8.5 });
  c.emit('message', { type: 'print-pdf-result', id: 'unrelated', data: PDF });
  c.emit('message', { type: 'print-pdf-result', id: request.id, data: PDF.toJSON() });
  assert.deepEqual(await result, PDF);
  const invalid = print('<section>two</section>');
  c.emit('message', { type: 'print-pdf-result', id: c.sent[1].id, data: Buffer.from('<html>error</html>') });
  await assert.rejects(invalid, /PDF válido/);
});
test('PDF bridge handles parent failure, timeout, disconnect and late completion', async () => {
  const c = channel(); const print = createPdfBridge(c, { timeoutMs: 25 });
  const fail = print('one'); c.emit('message', { type: 'print-pdf-result', id: c.sent[0].id, error: 'synthetic rendering error' });
  await assert.rejects(fail, /synthetic rendering error/);
  const expired = print('two'); await assert.rejects(expired, /tiempo permitido/);
  c.emit('message', { type: 'print-pdf-result', id: c.sent[1].id, data: PDF });
  const disconnected = print('three'); c.emit('disconnect'); await assert.rejects(disconnected, /cerró/);
  c.connected = false; await assert.rejects(print('four'), /no está conectado/);
  await assert.rejects(print(''), /vacío/);
});

test('Equipo real server: private token, no login, inventory revision, XLSX zero rows and PDF+JSON IPC', async t => {
  const f = await fixture(t, 'equipo');
  const running = await launch(t, f, { env: { COTIZADOR_ADMIN_PASSWORD: 'must-not-override-local-account' } });
  assert.equal(running.startup.type, 'ready', running.startup.error);
  assert.equal((await running.api('/api/inventario-bodega', { withToken: false })).status, 403);
  assert.equal((await running.api('/api/inventario-bodega', { headers: { 'x-live-desktop-token': 'wrong-token', Cookie: 'cotizador_session=forged' } })).status, 403);
  assert.equal((await running.api('/api/inventario-bodega')).status, 200);
  assert.equal((await running.api('/api/login', { method: 'POST', body: {} })).status, 404);
  assert.equal((await running.api('/api/cotizaciones')).status, 404);
  assert.equal((await running.api('/server.js')).status, 404);
  await running.session();
  const original = await json(await running.api('/api/inventario-bodega'));
  assert.equal(original.state.items[0].quantity, 3);
  const modified = structuredClone(original.state); modified.items[0].notes = 'Cambio sintético persistente';
  const saved = await json(await running.api('/api/inventario-bodega', { method: 'PUT', body: { expectedSavedAt: original.savedAt, state: modified } }));
  assert.notEqual(saved.savedAt, original.savedAt);
  await json(await running.api('/api/inventario-bodega', { method: 'PUT', body: { expectedSavedAt: original.savedAt, state: original.state } }), 409);
  const ExcelJS = require('exceljs'); const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Inventario sintético'); sheet.addRows([['Descripción', 'Cantidad', 'Observaciones'], ['Unidad cero sintética', 0, 'Conservar cero'], ['Otra unidad sintética', 3, 'Prueba']]);
  const preview = await json(await running.api('/api/inventario-bodega/importar-archivo', { method: 'POST', body: Buffer.from(await book.xlsx.writeBuffer()),
    headers: { 'x-file-name': 'synthetic.xlsx', 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } }));
  assert.ok(preview.items.some(item => item.quantity === 0), JSON.stringify(preview));
  assert.deepEqual((await json(await running.api('/api/inventario-bodega'))).state.items, saved.state.items, 'preview must not replace active inventory');
  const record = await json(await running.api('/api/cuadros-equipo', { method: 'POST', body: { fileName: 'Synthetic-offline.pdf',
    html: '<!doctype html><section class="equipment-pdf-document">Documento de equipo sintético.</section>', editableData: { mode: 'rent', note: 'synthetic' } } }));
  assert.equal(running.prints.length, 1);
  assert.equal(running.prints[0].options.paperWidth, 8.5);
  assert.equal(running.prints[0].options.paperHeight, 11);
  assert.match(record.absolutePdfUrl, /^http:\/\/localhost\/cuadros-equipo\//);
  assert.deepEqual(Buffer.from(await (await running.api(record.pdfUrl)).arrayBuffer()), PDF);
  const editable = await json(await running.api(record.jsonUrl)); assert.equal(editable.note, 'synthetic');
  assert.deepEqual(await fs.readFile(path.join(f.data, 'Cuadros de Equipo', record.fileName)), PDF);
  const persistedBeforeReport = await fs.readFile(path.join(f.data, 'inventario-bodega.json'));
  const generatedFiles = await fs.readdir(path.join(f.data, 'Cuadros de Equipo'));
  const reportPayload = { mode: 'summary', format: 'pdf', events: [{ id: 'synthetic-event', status: 'draft', name: 'Evento de prueba',
    place: 'Lugar sintético', date: '2026-12-10', setupAt: '2026-12-10T08:00', startAt: '2026-12-10T12:00', endAt: '2026-12-10T20:00', equipmentInAt: '2026-12-11T10:00',
    sections: [{ title: 'Cuadro sintético', items: [{ quantity: 3, description: 'Unidad sintética', warehouseInventoryId: 'synthetic-unit' },
      { quantity: 0, description: 'Cero conservado' }] }] }] };
  const report = await running.api('/api/cuadros-equipo/reportes/provisional', { method: 'POST', body: reportPayload });
  assert.equal(report.status, 200, report.status === 200 ? '' : await report.text());
  assert.equal(report.headers.get('x-equipment-report-status'), 'provisional');
  assert.deepEqual(Buffer.from(await report.arrayBuffer()), PDF);
  assert.equal(running.prints[1].options.paperWidth, 11); assert.equal(running.prints[1].options.paperHeight, 8.5);
  assert.match(running.prints[1].html, /Cero conservado/);
  assert.deepEqual(await fs.readFile(path.join(f.data, 'inventario-bodega.json')), persistedBeforeReport);
  assert.deepEqual(await fs.readdir(path.join(f.data, 'Cuadros de Equipo')), generatedFiles, 'provisional PDF must leave no permanent report or JSON');
  const exported = await json(await running.api('/api/cuadros-equipo/exportar-aplicacion'));
  const { validateBundle } = require('./runtime/data.cjs');
  const exportedFiles = validateBundle(exported, 'equipo', { requireAccounts: false }).files;
  assert.ok(exportedFiles.some(file => file.path === 'equipment-catalog.json'));
  assert.ok(exportedFiles.some(file => file.path === `Cuadros de Equipo/${record.fileName}`));
  assert.ok(!exportedFiles.some(file => /usuarios-live|cotizador-auth/.test(file.path)));
  assert.ok(!(await fs.readdir(f.data)).some(name => /cotizador-auth|usuarios-live/.test(name))); 
  await running.stop();
  const restarted = await launch(t, f); assert.equal(restarted.startup.type, 'ready', restarted.startup.error); await restarted.session();
  assert.equal((await json(await restarted.api('/api/inventario-bodega'))).state.items[0].notes, 'Cambio sintético persistente');
  assert.deepEqual(Buffer.from(await (await restarted.api(record.pdfUrl)).arrayBuffer()), PDF);
});

test('Equipo PDF failure never returns success or creates a JSON-only saved record', async t => {
  const f = await fixture(t, 'equipo'); const running = await launch(t, f, { print: () => ({ error: 'Synthetic PDF render failure' }) });
  assert.equal(running.startup.type, 'ready', running.startup.error); await running.session();
  await json(await running.api('/api/cuadros-equipo', { method: 'POST', body: { fileName: 'Must-not-exist.pdf', html: '<section class="equipment-pdf-document">Test</section>', editableData: { mode: 'rent' } } }), 500);
  assert.deepEqual(await fs.readdir(path.join(f.data, 'Cuadros de Equipo')), []);
});

test('Equipo missing current inventory stops without loading a historical initial source or creating accounts', async t => {
  const f = await fixture(t, 'equipo');
  await fs.rename(path.join(f.data, 'inventario-bodega.json'), path.join(f.data, 'inventario-bodega-inicial.json'));
  const running = await launch(t, f); assert.equal(running.startup.type, 'startup-error');
  await assert.rejects(fs.access(path.join(f.data, 'inventario-bodega.json')), { code: 'ENOENT' });
  assert.ok(!(await fs.readdir(f.data)).some(name => /cotizador-auth|usuarios-live/.test(name))); 
});

test('Equipo empty current inventory is allowed only with the explicit empty-state flag', async t => {
  const f = await fixture(t, 'equipo');
  await fs.writeFile(path.join(f.data, 'inventario-bodega.json'), JSON.stringify({ state: { items: [], movements: [] }, savedAt: '2026-12-01T00:00:00Z' }));
  const refused = await launch(t, f); assert.equal(refused.startup.type, 'startup-error'); await refused.stop();
  const allowed = await launch(t, f, { env: { LIVE_DESKTOP_ALLOW_EMPTY_INVENTORY: '1' } });
  assert.equal(allowed.startup.type, 'ready', allowed.startup.error); await allowed.session();
  assert.deepEqual((await json(await allowed.api('/api/inventario-bodega'))).state.items, []);
});

test('Luxury real server: no accounts, persistent clients/quotes, built-in PDF and no remote route API', async t => {
  const f = await fixture(t, 'luxury');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.data, 'luxury-travel.json'))).users, []);
  const running = await launch(t, f, { env: { LUXURY_ADMIN_PASSWORD: 'must-not-override-native-account', LIVE_AUTH_DATA_DIR: '/must/not/read' } });
  assert.equal(running.startup.type, 'ready', running.startup.error);
  assert.equal((await running.api('/luxury/api/bootstrap', { withToken: false })).status, 403);
  assert.equal((await running.api('/luxury/api/bootstrap')).status, 200);
  assert.equal((await running.api('/luxury/api/login', { method: 'POST', body: {} })).status, 404);
  await running.session();
  const client = await json(await running.api('/luxury/api/clients', { method: 'POST', body: { name: 'Cliente sintético offline', email: 'client@example.invalid' } }), 201);
  assert.ok(client.id);
  const quote = await json(await running.api('/luxury/api/quotes', { method: 'POST', body: { allowIncomplete: true, clientName: client.name, clientId: client.id,
    priceDisplayMode: 'final', finalManualPrice: 1450, serviceDate: '2026-12-10', status: 'borrador' } }), 201);
  assert.ok(quote.id);
  const pdf = await running.api(`/luxury/api/quotes/${quote.id}/pdf`);
  assert.equal(pdf.status, 200, pdf.status === 200 ? '' : await pdf.text());
  assert.match(pdf.headers.get('Content-Type'), /application\/pdf/);
  assert.match(pdf.headers.get('Content-Disposition'), /\.pdf/);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  assert.equal(running.prints.length, 0, 'Luxury PDF must use its local native generator');
  assert.equal((await running.api('/luxury/api/routes/calculate', { method: 'POST', body: {} })).status, 404);
  assert.equal((await running.api('/luxury/api/users')).status, 404);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.data, 'luxury-travel.json'))).users, []);
  const backup = await json(await running.api('/luxury/api/admin/database-backup'));
  assert.equal(backup.users, undefined);
  const restored = await running.api('/luxury/api/admin/database-backup', { method: 'POST', body: { confirmation: 'IMPORTAR RESPALDO', database: backup } });
  assert.equal(restored.headers.get('set-cookie'), null);
  assert.equal((await json(restored)).ok, true);
  await running.session();
  await running.stop();
  const restarted = await launch(t, f); assert.equal(restarted.startup.type, 'ready', restarted.startup.error); await restarted.session();
  assert.equal((await json(await restarted.api(`/luxury/api/quotes/${quote.id}`))).clientName, client.name);
  assert.ok((await json(await restarted.api('/luxury/api/clients'))).some(item => item.id === client.id));
});

test('Luxury missing or corrupt primary data stops without default accounts or demonstration data', async t => {
  const f = await fixture(t, 'luxury');
  await fs.unlink(path.join(f.data, 'luxury-travel.json'));
  const missing = await launch(t, f); assert.equal(missing.startup.type, 'startup-error'); await missing.stop();
  await assert.rejects(fs.access(path.join(f.data, 'luxury-travel.json')), { code: 'ENOENT' });
  const broken = '{"invalid":"synthetic"'; await fs.writeFile(path.join(f.data, 'luxury-travel.json'), broken);
  const corrupt = await launch(t, f); assert.equal(corrupt.startup.type, 'startup-error');
  assert.equal(await fs.readFile(path.join(f.data, 'luxury-travel.json'), 'utf8'), broken);
});

test('Luxury rejects historical schemas unchanged instead of creating predefined fleet through migrations', async t => {
  const f = await fixture(t, 'luxury');
  const dataPath = path.join(f.data, 'luxury-travel.json');
  const old = JSON.parse(await fs.readFile(dataPath)); old.schemaVersion = 1;
  const bytes = JSON.stringify(old); await fs.writeFile(dataPath, bytes);
  const running = await launch(t, f);
  assert.equal(running.startup.type, 'startup-error'); assert.match(running.startup.error, /exportación actual/);
  assert.equal(await fs.readFile(dataPath, 'utf8'), bytes);
});


test('private preparation preserves current business data and strips production accounts/sessions without creating credentials', async t => {
  const f = await fixture(t, 'equipo'), luxuryFixture = await fixture(t, 'luxury');
  const { createEquipmentDesktopExport } = require('../desktop-export.cjs');
  const { preparePrivateData, OUTPUT_NAMES } = require('./scripts/prepare-private-data.cjs');
  const { validateBundle, importInitialBundle } = require('./runtime/data.cjs');
  const documents = path.join(f.data, 'Cuadros de Equipo'); await fs.mkdir(documents);
  await fs.writeFile(path.join(documents, 'Synthetic.pdf'), PDF);
  const editable = { type: 'live-productions-equipment-requirement', note: 'https://liveproductionsgt.com stays as user text', quantity: 0,
    pdfUrl: 'https://liveproductionsgt.com/cuadros-equipo/Synthetic.pdf', absolutePdfUrl: 'https://liveproductionsgt.com/cuadros-equipo/Synthetic.pdf' };
  await fs.writeFile(path.join(documents, 'Synthetic.requerimiento-equipo.json'), JSON.stringify(editable));
  const raw = createEquipmentDesktopExport({ dataDir: f.data, equipmentPdfDir: documents,
    catalog: JSON.parse(await fs.readFile(path.join(f.data, 'equipment-catalog.json'))) });
  const equipoInput = path.join(f.root, 'current-equipo.bundle'); await fs.writeFile(equipoInput, raw.body);
  const luxuryInput = path.join(f.root, 'current-luxury-backup.json');
  const luxuryOriginal = JSON.parse(await fs.readFile(path.join(luxuryFixture.data, 'luxury-travel.json')));
  luxuryOriginal.clients = [{ id: 'synthetic-preserved-client', name: 'Cliente actual sintético', balance: 0 }];
  luxuryOriginal.sessions = { must: 'not-copy-synthetic-session' };
  luxuryOriginal.users = [{ id: 'synthetic-old-account', passwordHash: 'must-not-copy-synthetic-hash' }];
  await fs.writeFile(luxuryInput, JSON.stringify(luxuryOriginal));
  const output = path.join(f.root, 'private-prepared');
  const result = await preparePrivateData({ equipoInput, luxuryInput, output });
  assert.equal(result.files.length, 2); assert.deepEqual((await fs.readdir(output)).sort(), [OUTPUT_NAMES.equipo, OUTPUT_NAMES.luxury].sort());
  for (const name of result.files) if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(output, name))).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal((await fs.stat(output)).mode & 0o777, 0o700);
  const equipoBuffer = await fs.readFile(path.join(output, OUTPUT_NAMES.equipo)), luxuryBuffer = await fs.readFile(path.join(output, OUTPUT_NAMES.luxury));
  const equipoFiles = validateBundle(equipoBuffer, 'equipo').files;
  assert.ok(!equipoFiles.some(file => /cotizador-auth|usuarios-live/.test(file.path)));
  assert.deepEqual(equipoFiles.find(file => file.path === 'inventario-bodega.json').data, await fs.readFile(path.join(f.data, 'inventario-bodega.json')));
  assert.deepEqual(equipoFiles.find(file => file.path === 'Cuadros de Equipo/Synthetic.pdf').data, PDF);
  const localized = JSON.parse(equipoFiles.find(file => file.path === 'Cuadros de Equipo/Synthetic.requerimiento-equipo.json').data.toString());
  assert.equal(localized.pdfUrl, '/cuadros-equipo/Synthetic.pdf'); assert.equal(localized.absolutePdfUrl, 'http://localhost/cuadros-equipo/Synthetic.pdf');
  assert.equal(localized.note, editable.note); assert.equal(localized.quantity, 0);
  const luxury = JSON.parse(validateBundle(luxuryBuffer, 'luxury').files[0].data.toString());
  assert.deepEqual(luxury.users, []); assert.equal(luxury.sessions, undefined); assert.deepEqual(luxury.clients, luxuryOriginal.clients);
  assert.ok(!JSON.stringify(luxury).includes('must-not-copy-synthetic-hash'));
  assert.equal((await fs.readFile(equipoInput, 'utf8')), raw.body);
  assert.deepEqual(JSON.parse(await fs.readFile(luxuryInput)), luxuryOriginal);
  const localData = path.join(f.root, 'imported-equipo');
  await importInitialBundle(path.join(output, OUTPUT_NAMES.equipo), localData, 'equipo');
  const running = await launch(t, { ...f, data: localData }); assert.equal(running.startup.type, 'ready', running.startup.error);
  await running.session(); assert.equal((await running.api('/api/inventario-bodega')).status, 200);
  assert.ok(!(await fs.readdir(localData)).some(name => /cotizador-auth|usuarios-live/.test(name)));
  const before = await fs.readFile(path.join(output, OUTPUT_NAMES.equipo));
  await assert.rejects(preparePrivateData({ equipoInput, luxuryInput, output }), /ya existe/);
  assert.deepEqual(await fs.readFile(path.join(output, OUTPUT_NAMES.equipo)), before);
  await assert.rejects(preparePrivateData({ equipoInput, luxuryInput, output: path.join(source, 'desktop/must-not-create-private-output') }), /fuera del código/);
  const corruptInput = path.join(f.root, 'bad-input.bundle'); await fs.writeFile(corruptInput, '{}');
  const neverOutput = path.join(f.root, 'must-not-create');
  await assert.rejects(preparePrivateData({ equipoInput: corruptInput, luxuryInput, output: neverOutput }), /respaldo válido/);
  await assert.rejects(fs.access(neverOutput), { code: 'ENOENT' });
});

test('shutdown drains an active write lasting over three seconds before acknowledging a clean snapshot', async t => {
  const f = await fixture(t, 'equipo'), running = await launch(t, f);
  assert.equal(running.startup.type, 'ready', running.startup.error);
  const current = await json(await running.api('/api/inventario-bodega'));
  current.state.items[0].notes = 'Persistido antes de confirmar el cierre';
  const body = Buffer.from(JSON.stringify({ expectedSavedAt: current.savedAt, state: current.state }));
  const request = require('node:http').request({ hostname: '127.0.0.1', port: running.startup.port, path: '/api/inventario-bodega', method: 'PUT',
    headers: { 'x-live-desktop-token': f.token, 'Content-Type': 'application/json', 'Content-Length': body.length, Expect: '100-continue', Connection: 'close' } });
  const completed = new Promise((resolve, reject) => {
    request.once('error', reject);
    request.once('response', response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      response.once('error', reject);
    });
  });
  // Expect/continue proves the server accepted this request before shutdown.
  const accepted = once(request, 'continue'); request.flushHeaders(); await accepted;
  request.write(body.subarray(0, Math.floor(body.length / 2)));
  const exited = once(running.child, 'exit');
  running.child.send({ type: 'shutdown' });
  await new Promise(resolve => setTimeout(resolve, 3500));
  assert.equal(running.child.exitCode, null, 'a pending write must not be cut off by the old three-second exit');
  assert.ok(!running.messages.some(message => message.type === 'closed'));
  request.end(body.subarray(Math.floor(body.length / 2)));
  const response = await completed; assert.equal(response.status, 200, response.body);
  const [code, signal] = await exited; assert.equal(code, 0); assert.equal(signal, null);
  assert.deepEqual(running.messages.filter(message => message.type === 'closed'), [{ type: 'closed', clean: true }]);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.data, 'inventario-bodega.json'))).state.items[0].notes, 'Persistido antes de confirmar el cierre');
});

test('a canceled client socket cannot make an unfinished asynchronous write look idle', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'live-backend-drain-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let begin, finish;
  const started = new Promise(resolve => { begin = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const target = path.join(directory, 'synthetic-write.json');
  const server = createLocalServer(async (_request, response) => {
    begin(); await gate;
    await fs.writeFile(target, JSON.stringify({ committed: true }));
    response.end('written');
  }, { product: 'equipo', token: 'synthetic-private-token' });
  t.after(() => { finish(); server.close(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = require('node:http').get({ hostname: '127.0.0.1', port: server.address().port, path: '/api/inventario-bodega', headers: { 'x-live-desktop-token': 'synthetic-private-token' } });
  request.on('error', () => {});
  await started;
  const disconnected = new Promise(resolve => request.once('close', resolve)); request.destroy(); await disconnected;
  await new Promise(resolve => server.close(resolve));
  let drained = false;
  const idle = server.waitForActiveRequests().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, 'TCP shutdown alone cannot acknowledge the pending write');
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
  finish(); await idle;
  assert.deepEqual(JSON.parse(await fs.readFile(target)), { committed: true });
});
