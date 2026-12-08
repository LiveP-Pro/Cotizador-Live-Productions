'use strict';

// Electron integration test. Only the profile, business fixtures and native
// dialog answers are synthetic; main, preload, HTTP proxy, backend and PDF
// renderer are the staged production implementations, loaded unmodified.
const { app, Menu, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');

function argument(name) {
  const index = process.argv.indexOf('--' + name);
  return index < 0 ? undefined : process.argv[index + 1];
}
const productId = argument('product');
if (!['equipo', 'luxury'].includes(productId)) throw new Error('Use --product equipo|luxury');
const stageDir = path.resolve(argument('stage-dir') || path.join(__dirname, '.stage', productId));
const product = JSON.parse(fs.readFileSync(path.join(stageDir, 'product.json'), 'utf8'));
assert.equal(product.id, productId);
assert.equal(product.mode, 'offline');
assert.equal(product.serverOrigin, 'http://localhost');
assert.equal(app.isPackaged, false, 'Run this harness with the development Electron binary');
const outputDir = path.join(__dirname, '.smoke');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `live-main-smoke-${productId}-`));
const appData = path.join(tempRoot, 'app-data');
const dataDir = path.join(appData, `LiveProductions-${productId}`, 'data');
const nativeOutput = path.join(tempRoot, 'native-output');
const backupPath = path.join(tempRoot, `synthetic-backup.live${productId}`);
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(nativeOutput);
fs.mkdirSync(outputDir, { recursive: true });
const writeFixture = (name, value) => fs.writeFileSync(path.join(dataDir, name), JSON.stringify(value));
const catalog = { version: 'synthetic-main-smoke', groups: [], services: {} };
if (productId === 'equipo') {
  writeFixture('equipment-catalog.json', catalog);
  writeFixture('inventario-bodega.json', { savedAt: '2026-12-01T12:00:00.000Z', state: {
    datasetId: 'synthetic-main-smoke', items: [{ id: 'synthetic-unit', name: 'Unidad sintética de prueba',
      category: 'Audio', itemType: 'equipo', quantity: 3 }], movements: [], logs: [],
  } });
} else {
  writeFixture('luxury-travel.json', { schemaVersion: 13, users: [], clients: [], drivers: [], vehicles: [],
    quotes: [], itineraries: [], history: [], rates: { pricePerKm: 5, pricePerMinute: 1, minimumFare: 0, taxPercent: 12 },
    settings: { companyName: 'Empresa sintética de prueba', currency: 'GTQ', quotePrefix: 'SYN' } });
}
// These overrides occur synchronously, before main creates any session, lock,
// window or backend. They never point at the installed application's profile.
app.setPath('appData', appData);
app.setPath('userData', path.join(appData, `LiveProductions-${productId}`));
app.getAppPath = () => stageDir;
app.disableHardwareAcceleration();

const failures = [], warnings = [], requests = [], responses = [], screenshots = [], checks = [];
const backendOrigins = new Set();
const backends = [];
const realFork = childProcess.fork;
childProcess.fork = function (modulePath, ...args) {
  const child = realFork.call(this, modulePath, ...args);
  if (path.resolve(modulePath) === path.join(stageDir, 'runtime/backend-entry.cjs')) {
    const lifecycle = { ready: false, closedCleanly: false, exited: false };
    backends.push(lifecycle);
    child.on('message', message => {
      if (message?.type === 'ready') lifecycle.ready = true;
      if (message?.type === 'closed' && message.clean === true) lifecycle.closedCleanly = true;
    });
    child.once('exit', (code, signal) => { lifecycle.exited = true; lifecycle.code = code; lifecycle.signal = signal; });
  }
  return child;
};
let win, finished = false, dialogMode = '', backupComplete = false, printWindows = 0, nativeSaves = 0;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = message => failures.push(String(message));
const check = name => { checks.push(name); console.log(`Main smoke ${productId}: ${name}`); };
function localRequest(details) {
  const url = new URL(details.url);
  if (!['http:', 'https:', 'file:', 'ws:', 'wss:'].includes(url.protocol)) return;
  const local = url.origin === product.serverOrigin || url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (!local) fail(`Unexpected external request: ${details.method} ${url.href}`);
  if (url.hostname === '127.0.0.1') backendOrigins.add(url.origin);
  if (/\/api\/(?:login|logout)$/.test(url.pathname)) fail(`Unexpected human authentication request: ${url.pathname}`);
  requests.push({ origin: url.origin, pathname: url.pathname, method: details.method });
}
app.on('session-created', ses => {
  // Observe, but do not replace main's onBeforeRequest/onBeforeSendHeaders
  // security handlers. Never inspect, serialize or log their private token.
  ses.webRequest.onSendHeaders(details => localRequest(details));
  ses.webRequest.onCompleted(details => {
    const url = new URL(details.url);
    responses.push({ origin: url.origin, pathname: url.pathname, method: details.method, status: details.statusCode });
    // The real backup deliberately pauses API access while it shuts down the
    // backend. A background refresh may meet that maintenance barrier; writes
    // and any error outside this explicitly awaited restart still fail.
    const pausedRefresh = dialogMode === 'backup' && details.method === 'GET' && details.statusCode === 503
      && url.origin === product.serverOrigin && /^\/(?:api|luxury\/api)\//.test(url.pathname);
    if (pausedRefresh) warnings.push(`Expected paused refresh during backup: ${url.pathname}`);
    else if (details.statusCode >= 400) fail(`HTTP ${details.statusCode}: ${url.pathname}`);
  });
  ses.webRequest.onErrorOccurred(details => {
    if (!finished) { localRequest(details); fail(`Network error ${details.error}: ${details.url}`); }
  });
  ses.on('will-download', (event, item) => {
    event.preventDefault(); fail(`Unexpected browser download: ${item.getFilename()}`);
  });
});
app.on('browser-window-created', (_event, created) => {
  // Keep the real UI hidden during CI without changing any webPreferences,
  // IPC handlers or navigation policy. PDF windows already use offscreen mode.
  created.show = () => {};
  created.webContents.setBackgroundThrottling(false);
  const contents = created.webContents;
  contents.on('preload-error', (_event, preload, error) => fail(`Preload ${path.basename(preload)}: ${error.message}`));
  contents.on('render-process-gone', (_event, details) => { if (!finished) fail(`Renderer exited: ${details.reason}`); });
  contents.on('did-fail-load', (_event, code, message, url) => { if (!finished) fail(`Load failed ${code} ${message}: ${url}`); });
  contents.on('console-message', details => {
    if (details.level === 'error' || details.level === 3) fail(`Renderer console: ${details.message}`);
    else if (details.level === 'warning' || details.level === 2) warnings.push(details.message);
  });
  contents.debugger.attach('1.3');
  contents.debugger.on('message', (_event, method, params) => {
    if (method === 'Runtime.exceptionThrown') fail(`Uncaught renderer exception: ${params.exceptionDetails.exception?.description || params.exceptionDetails.text}`);
  });
  void contents.debugger.sendCommand('Runtime.enable').catch(error => fail(error.message));
  // Main creates its workspace before any PDF window. Electron versions expose
  // the preload path under different keys in getLastWebPreferences().
  if (!win) win = created;
  else printWindows += 1;
});

// Only explicitly expected native save/backup dialogs receive answers. A
// missing-data import, startup error or any other dialog fails the test.
dialog.showErrorBox = (title, message) => fail(`Native error (${title}): ${message}`);
dialog.showOpenDialog = async (...args) => {
  const options = args.at(-1);
  if (dialogMode === 'save' && options.title === 'Guardar los archivos en esta carpeta') {
    nativeSaves += 1;
    return { canceled: false, filePaths: [nativeOutput] };
  }
  fail(`Unexpected open dialog: ${options.title}`);
  return { canceled: true, filePaths: [] };
};
dialog.showSaveDialog = async (...args) => {
  const options = args.at(-1);
  if (dialogMode === 'backup' && options.title === 'Guardar respaldo completo') return { canceled: false, filePath: backupPath };
  fail(`Unexpected save dialog: ${options.title}`);
  return { canceled: true };
};
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (dialogMode === 'backup' && options.message === 'Crear respaldo completo') return { response: 1 };
  if (dialogMode === 'backup' && options.message === 'Respaldo completo guardado.') {
    backupComplete = true; return { response: 0 };
  }
  fail(`Unexpected native message: ${options.message}; ${options.detail || ''}`);
  return { response: options.cancelId ?? 0 };
};

async function evaluate(source) { return win.webContents.executeJavaScript(source, true); }
async function waitFor(test, description, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (failures.length) throw new Error(failures.join('\n'));
    if (await test()) return;
    await pause(75);
  }
  throw new Error(`Timed out: ${description}`);
}
function visible(selector) {
  return `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !e.hidden && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; })()`;
}
async function workspaceReady() {
  await waitFor(() => win && !win.isDestroyed(), 'real main window', 60000);
  await waitFor(() => evaluate(visible(productId === 'equipo' ? '#requerimientoEquipoPage.is-active' : '#app-shell')), 'workspace opens without login');
  await waitFor(() => evaluate("document.querySelector('#desktopStartup')?.hidden === true"), 'local bootstrap complete');
  assert.equal(await evaluate("document.querySelectorAll('input[type=password], #loginForm, #login-form').length"), 0);
  assert.equal(await evaluate(visible(productId === 'equipo' ? '#loginView' : '#login-view')), false);
  assert.equal(await evaluate('window.LiveDesktop?.product'), productId);
  assert.equal(await evaluate('typeof window.LiveDesktop?.saveFiles'), 'function');
  assert.equal(await evaluate('typeof window.require'), 'undefined');
  assert.equal(await evaluate("document.querySelector('#desktopConnectionStatus')?.textContent"), 'Datos guardados en esta computadora');
  const preferences = win.webContents.getLastWebPreferences();
  assert.equal(preferences.sandbox, true); assert.equal(preferences.contextIsolation, true); assert.equal(preferences.nodeIntegration, false);
}
async function api(route, { method = 'GET', body, binary = false, status = 200 } = {}) {
  assert.equal(new URL(route, product.serverOrigin).origin, product.serverOrigin);
  const options = { method, credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) };
  const result = await evaluate(`(async () => {
    const response = await fetch(${JSON.stringify(route)}, ${JSON.stringify(options)});
    return { status: response.status, type: response.headers.get('content-type'),
      payload: ${binary ? 'Array.from(new Uint8Array(await response.arrayBuffer()))' : 'await response.json()'} };
  })()`);
  assert.equal(result.status, status, `API ${method} ${route}: ${JSON.stringify(result.payload).slice(0, 500)}`);
  if (binary) { assert.match(result.type, /application\/pdf/); return Buffer.from(result.payload); }
  return result.payload;
}
function validPdf(bytes) {
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.ok(bytes.length > 1000, 'Real PDF contains a rendered document');
  assert.match(bytes.subarray(-1024).toString('latin1'), /%%EOF/);
}
async function capture(label) {
  await evaluate('document.fonts.ready');
  await pause(250);
  const image = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
  assert.ok(!image.isEmpty(), 'Screenshot contains rendered pixels');
  const name = `${productId}-main-${label}.png`;
  fs.writeFileSync(path.join(outputDir, name), image.toPNG()); screenshots.push(name);
}
async function saveNativePair(pdf, editable) {
  dialogMode = 'save';
  try {
    const files = [ { name: 'Synthetic-main.pdf', type: 'application/pdf', bytes: [...pdf] },
      { name: 'Synthetic-main.json', type: 'application/json', bytes: [...Buffer.from(JSON.stringify(editable))] } ];
    const result = await evaluate(`window.LiveDesktop.saveFiles(${JSON.stringify(files)}.map(file => ({...file, bytes: new Uint8Array(file.bytes)})))`);
    assert.deepEqual(result, { saved: true, canceled: false, fileNames: ['Synthetic-main.pdf', 'Synthetic-main.json'] });
    assert.deepEqual(fs.readFileSync(path.join(nativeOutput, 'Synthetic-main.pdf')), pdf);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(nativeOutput, 'Synthetic-main.json'))), editable);
    assert.equal(nativeSaves, 1, 'One folder selection saves both files');
    check('real sandboxed IPC saves PDF and JSON atomically to the synthetic folder');
  } finally { dialogMode = ''; }
}
async function restartViaBackup() {
  const item = Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items || []).find(item => item.label === 'Guardar respaldo completo…');
  assert.ok(item, 'Actual main backup menu exists');
  dialogMode = 'backup';
  try {
    item.click(item, win);
    await waitFor(() => backupComplete, 'real backup stops and restarts backend then reloads UI', 50000);
    await workspaceReady();
    const bundle = JSON.parse(fs.readFileSync(backupPath));
    const { validateBundle } = require(path.join(stageDir, 'runtime/data.cjs'));
    const parsed = validateBundle(bundle, productId);
    assert.ok(parsed.files.length > 0);
    assert.equal(backends.length, 2, 'Real main forked a second backend process');
    assert.deepEqual(backends[0], { ready: true, closedCleanly: true, exited: true, code: 0, signal: null }, 'First backend acknowledged clean shutdown before the backup');
    assert.equal(backends[1].ready, true, 'Restarted backend is ready');
    check('real backup, backend shutdown/restart and UI reopen preserve business data');
    return parsed.files;
  } finally { dialogMode = ''; }
}

async function run() {
  require(path.join(stageDir, 'runtime/main.cjs'));
  await workspaceReady();
  assert.equal(app.getPath('appData'), appData);
  assert.equal(app.getPath('userData'), path.dirname(dataDir));
  check('actual main + forked backend + token proxy opens without human accounts');
  const session = await api(productId === 'equipo' ? '/api/sesion' : '/luxury/api/session');
  assert.equal(productId === 'equipo' ? session.userId : session.user.id, 'desktop-local');
  assert.deepEqual(await win.webContents.session.cookies.get({}), [], 'No user session cookie was created');
  await evaluate("Object.defineProperty(navigator, 'onLine', {configurable:true,get:()=>false}); window.dispatchEvent(new Event('offline'))");
  assert.equal(await evaluate('navigator.onLine'), false);
  assert.equal(await evaluate("document.querySelector('#desktopConnectionStatus')?.textContent"), 'Datos guardados en esta computadora');
  if (productId === 'equipo') {
    assert.deepEqual(await evaluate('window.requerimientoEquipoCatalog'), catalog);
    const inventory = await api('/api/inventario-bodega');
    const state = structuredClone(inventory.state);
    state.items[0].quantity = 0; state.items[0].notes = 'Cero guardado en prueba integral';
    const saved = await api('/api/inventario-bodega', { method: 'PUT', body: { expectedSavedAt: inventory.savedAt, state } });
    assert.equal(saved.state.items[0].quantity, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'inventario-bodega.json'))).state.items[0].quantity, 0);
    check('inventory quantity zero persists through real API and disk');
    const editable = { mode: 'rent', note: 'Prueba integral sintética', items: [{ description: 'Cantidad cero conservada', quantity: 0 }] };
    const record = await api('/api/cuadros-equipo', { method: 'POST', body: {
      fileName: 'Synthetic-main-equipo.pdf', editableData: editable,
      html: '<!doctype html><html><head><meta charset="utf-8"><style>@page{size:letter;margin:0.18in}body{font:18px Arial;color:#111}.equipment-pdf-document{width:700px;min-height:900px;padding:20px;box-sizing:border-box}h1{color:#173d54}table{border-collapse:collapse;width:100%}td,th{padding:14px;border:1px solid #999}</style></head><body><section class="equipment-pdf-document"><h1>Requerimiento de Equipo — prueba sintética</h1><p>Documento generado por el proceso principal y el motor PDF local.</p><table><tr><th>Equipo</th><th>Cantidad</th></tr><tr><td>Unidad sintética de prueba</td><td>0</td></tr></table><p>No contiene datos de clientes ni de producción.</p></section></body></html>',
    } });
    const pdf = await api(record.pdfUrl, { binary: true }); validPdf(pdf);
    assert.equal(printWindows, 1, 'Equipo PDF used the real main-process Chromium print window');
    assert.deepEqual(fs.readFileSync(path.join(dataDir, 'Cuadros de Equipo', record.fileName)), pdf);
    const storedEditable = await api(record.jsonUrl);
    assert.equal(storedEditable.items[0].quantity, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'Cuadros de Equipo', record.jsonFileName))), storedEditable);
    check('real backend-to-main PDF IPC produces valid PDF and persistent editable JSON');
    await saveNativePair(pdf, storedEditable);
    const backup = await restartViaBackup();
    assert.equal((await api('/api/inventario-bodega')).state.items[0].quantity, 0);
    assert.deepEqual(await api(record.pdfUrl, { binary: true }), pdf);
    assert.equal((await api(record.jsonUrl)).items[0].quantity, 0);
    assert.ok(backup.some(file => file.path === `Cuadros de Equipo/${record.fileName}`));
    assert.ok(!fs.readdirSync(dataDir).some(name => /usuarios-live|cotizador-auth/.test(name)));
    await evaluate("document.querySelector('[data-page-link=contabilidad-equipo]').click()");
    await waitFor(() => evaluate(visible('#contabilidadEquipoPage.is-active')), 'real warehouse screen');
    await waitFor(() => evaluate("document.querySelector('#warehouseModuleHost')?.textContent.includes('Unidad sintética de prueba')"), 'saved synthetic inventory rendered');
    await capture('inventario');
  } else {
    const client = await api('/luxury/api/clients', { method: 'POST', status: 201, body: { name: 'Cliente sintético offline', email: 'client@example.invalid' } });
    const quote = await api('/luxury/api/quotes', { method: 'POST', status: 201, body: {
      allowIncomplete: true, clientId: client.id, clientName: client.name, priceDisplayMode: 'final', finalManualPrice: 1450,
      serviceDate: '2026-12-10', status: 'borrador',
    } });
    const pdf = await api(`/luxury/api/quotes/${quote.id}/pdf`, { binary: true }); validPdf(pdf);
    assert.equal(printWindows, 0, 'Luxury uses its bundled local PDF generator');
    await saveNativePair(pdf, quote);
    check('real Luxury client and quote creation plus valid PDF generation');
    await restartViaBackup();
    assert.equal((await api(`/luxury/api/quotes/${quote.id}`)).clientName, client.name);
    assert.ok((await api('/luxury/api/clients')).some(item => item.id === client.id));
    validPdf(await api(`/luxury/api/quotes/${quote.id}/pdf`, { binary: true }));
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'luxury-travel.json')));
    assert.deepEqual(persisted.users, []); assert.equal(persisted.sessions, undefined);
    assert.ok(persisted.clients.some(item => item.id === client.id));
    assert.ok(persisted.quotes.some(item => item.id === quote.id));
    await evaluate("document.querySelector('#main-nav [data-module=quotes]').click()");
    await waitFor(() => evaluate("document.querySelector('#page-title')?.textContent === 'Cotizador'"), 'Luxury quotes UI');
    await capture('cotizaciones');
  }
  await pause(200);
  assert.ok(responses.some(item => item.origin === product.serverOrigin && item.pathname.endsWith('/app.js')), 'Bundled JavaScript served through the actual protocol');
  assert.ok(responses.some(item => item.origin === product.serverOrigin && item.pathname.endsWith('.css')), 'Bundled CSS served through the actual protocol');
  assert.ok(!requests.some(item => item.origin !== product.serverOrigin && /\.(?:js|css|png|jpe?g|svg|html)$/i.test(item.pathname)), 'Static files never go to the HTTP backend');
  assert.equal(await evaluate('navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(items=>items.length) : 0'), 0);
  check('no external network, no human credentials and no PWA service worker');
  if (failures.length) throw new Error(failures.join('\n'));
}

function writeReport() {
  const report = { product: productId, passed: failures.length === 0, integration: 'actual staged main + forked backend + token proxy + local PDF',
    syntheticDataOnly: true, noHumanLogin: true, profileIsolated: true, checks, printWindows, nativeSaves,
    backendStarts: backends.length, backends, backendOrigins: [...backendOrigins], screenshots, requests, responses, warnings, failures };
  fs.writeFileSync(path.join(outputDir, `${productId}-main-report.json`), JSON.stringify(report, null, 2));
  return report;
}
async function finish(error) {
  if (finished) return;
  finished = true; clearTimeout(watchdog);
  if (error) fail(error.stack || error.message || error);
  if (error && win && !win.isDestroyed()) await capture('failure').catch(() => {});
  writeReport();
  console.log(JSON.stringify({ product: productId, passed: !failures.length, checks, failures }));
  // Actual main's before-quit hook closes the real child before will-quit.
  // The fallback only prevents an indefinitely stuck CI process.
  setTimeout(() => { fail('Main shutdown exceeded 20 seconds'); writeReport(); app.exit(1); }, 20000).unref();
  app.quit();
}
app.on('will-quit', event => {
  event.preventDefault();
  if (!finished) { finished = true; fail('Actual main quit before the smoke finished'); }
  writeReport();
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows Chromium may retain cache files until process exit. */ }
  app.exit(failures.length ? 1 : 0);
});
const watchdog = setTimeout(() => { void finish(new Error('Main integration smoke exceeded 180 seconds')); }, 180000);
process.on('uncaughtException', error => { void finish(error); });
process.on('unhandledRejection', error => { void finish(error); });
void run().then(() => finish(), error => finish(error));
