'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const {
  ORIGIN, allowedApiPath, classifyRequest, safeFileName, safeExternalUrl, isAppPage,
} = require('./runtime/policy.cjs');
const { createHandler } = require('./runtime/protocol.cjs');
const { validateFiles, writeFilesAtomically } = require('./runtime/files.cjs');

const EQUIPO = { id: 'equipo', name: 'Equipo sintético', serverOrigin: ORIGIN };
const LUXURY = { id: 'luxury', name: 'Luxury sintético', serverOrigin: ORIGIN };
const MANIFEST = { files: {
  '/': 'resources/ui/index.html',
  '/index.html': 'resources/ui/index.html',
  '/app.js': 'resources/ui/app.js',
  '/luxury/': 'resources/ui/luxury/index.html',
} };
const pdf = value => Buffer.from(`%PDF-1.7\n% synthetic ${value}\n%%EOF\n`);
const pair = value => [
  { name: 'Informe.pdf', bytes: pdf(value), type: 'application/pdf' },
  { name: 'Informe.json', bytes: Buffer.from(JSON.stringify({ synthetic: true, value })), type: 'application/json' },
];
async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'live-desktop-runtime-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
async function readPair(directory) {
  return Promise.all(['Informe.pdf', 'Informe.json'].map(name => fs.readFile(path.join(directory, name), 'utf8')));
}
async function noStaging(directory) {
  assert.equal((await fs.readdir(directory)).some(name => name.startsWith('.live-guardar-')), false);
}

test('assets packaged in the manifest are local and cannot be written through HTTP', () => {
  for (const method of ['GET', 'HEAD']) {
    assert.deepEqual(classifyRequest(`${ORIGIN}/app.js?v=synthetic`, method, EQUIPO, MANIFEST), {
      kind: 'asset', relativePath: 'resources/ui/app.js',
    });
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE']) {
    assert.equal(classifyRequest(`${ORIGIN}/app.js`, method, EQUIPO, MANIFEST).kind, 'deny');
  }
  assert.equal(classifyRequest(`${ORIGIN}/missing.js`, 'GET', EQUIPO, MANIFEST).kind, 'deny');
});

test('product API access is limited to equipment, warehouse, reports and authentication', () => {
  for (const pathname of [
    '/api/login', '/api/logout', '/api/sesion', '/api/inventario-bodega',
    '/api/inventario-bodega/ingresos-desde-equipo', '/api/cuadros-equipo',
    '/api/cuadros-equipo/catalogo', '/api/cuadros-equipo/importar-archivo/synthetic-token',
    '/api/cuadros-equipo/exportar-servicios.xlsx', '/api/requerimientos-equipo/importar-eventos',
    '/cuadros-equipo/Informe-sintetico.pdf', '/cuadros-equipo/Informe.json',
  ]) {
    assert.equal(allowedApiPath(EQUIPO, pathname), true, pathname);
    assert.equal(classifyRequest(ORIGIN + pathname, 'GET', EQUIPO, MANIFEST).kind, 'remote', pathname);
  }
  for (const pathname of [
    '/api/cotizaciones', '/api/secuencia', '/api/requerimientos', '/api/cuadros-equipox',
    '/api/inventario-bodegax', '/api/requerimientos-equipo/importar-eventos/extra',
    '/luxury/api/quotes', '/__live/backup', '/__live/restore', '/server.js',
    '/cotizador-auth.json', '/usuarios-live.json', '/cuadros-equipo/../../server.js',
    '/cuadros-equipo/Informe.exe',
  ]) assert.equal(classifyRequest(ORIGIN + pathname, 'GET', EQUIPO, MANIFEST).kind, 'deny', pathname);
});

test('Luxury API cannot reach equipment, quote or platform administrative endpoints', () => {
  assert.equal(classifyRequest(`${ORIGIN}/luxury/api/quotes/synthetic/pdf`, 'GET', LUXURY, MANIFEST).kind, 'remote');
  assert.equal(classifyRequest(`${ORIGIN}/luxury/api/login`, 'POST', LUXURY, MANIFEST).kind, 'remote');
  for (const pathname of ['/api/cuadros-equipo', '/api/inventario-bodega', '/api/cotizaciones', '/__live/backup', '/luxury/server.js']) {
    assert.equal(classifyRequest(ORIGIN + pathname, 'GET', LUXURY, MANIFEST).kind, 'deny', pathname);
  }
});

test('protocol rejects foreign origins, credentials, schemes, ports and path traversal', () => {
  for (const url of [
    'http://liveproductionsgt.com/app.js', 'https://liveproductionsgt.com:444/app.js',
    'https://liveproductionsgt.com.evil.invalid/app.js', 'https://evil.invalid/app.js',
    'https://fake:fake@liveproductionsgt.com/app.js', 'file:///app.js', 'data:text/html,fake',
    `${ORIGIN}/../app.js`, `${ORIGIN}/%2e%2e/app.js`, `${ORIGIN}/%2e/app.js`,
    `${ORIGIN}/api/cuadros-equipo/%2fsecret`, `${ORIGIN}/api/cuadros-equipo/%5csecret`,
    `${ORIGIN}/api/cuadros-equipo/%00secret`, `${ORIGIN}/api/cuadros-equipo/%01secret`,
    `${ORIGIN}/api/cuadros-equipo/\\secret`, `${ORIGIN}/api/cuadros-equipo/%zz`,
  ]) assert.equal(classifyRequest(url, 'GET', EQUIPO, MANIFEST).kind, 'deny', url);
});

test('manifest cannot select private or outside files even at an allowed frontend URL', () => {
  for (const relativePath of ['server.js', '/etc/passwd', '../private.json', 'resources/ui/../private.json',
    'resources/ui//app.js', 'resources/ui/./app.js', 'resources/ui\\private.json', { path: 'resources/ui/app.js' }]) {
    assert.equal(classifyRequest(`${ORIGIN}/app.js`, 'GET', EQUIPO, { files: { '/app.js': relativePath } }).kind, 'deny');
  }
});

test('privileged app page identity excludes product APIs and external pages', () => {
  assert.equal(isAppPage(`${ORIGIN}/index.html#requerimiento-equipo`, EQUIPO), true);
  assert.equal(isAppPage(`${ORIGIN}/?synthetic=1#contabilidad-equipo`, EQUIPO), true);
  assert.equal(isAppPage(`${ORIGIN}/luxury/?module=dashboard`, LUXURY), true);
  for (const url of [`${ORIGIN}/api/login`, `${ORIGIN}/luxury/`, `${ORIGIN}/app.js`, 'https://evil.invalid/', 'file:///index.html']) {
    assert.equal(isAppPage(url, EQUIPO), false, url);
  }
  assert.equal(isAppPage(`${ORIGIN}/`, LUXURY), false);
  assert.equal(isAppPage('https://fake:fake@liveproductionsgt.com/', EQUIPO), false);
});

test('offline applications never delegate URLs to an external browser', () => {
  assert.equal(safeExternalUrl('https://wa.me/000000000'), false);
  for (const url of [`${ORIGIN}/api/login`, 'file:///tmp/test', 'javascript:alert(1)',
    'data:text/html,fake', 'http://external.invalid/', 'mailto:test@example.invalid',
    'https://fake:fake@external.invalid/', 'invalid']) assert.equal(safeExternalUrl(url), false, url);
});

test('packaged HTML and HEAD are served locally with restrictive response headers', async t => {
  const root = await temporary(t);
  await fs.mkdir(path.join(root, 'resources/ui'), { recursive: true });
  await fs.writeFile(path.join(root, 'resources/ui/index.html'), '<!doctype html><p>Synthetic</p>');
  let remoteCalls = 0;
  const handler = createHandler({ appRoot: root, product: EQUIPO, manifest: MANIFEST,
    fetchBackend: async () => { remoteCalls++; throw new Error('must not fetch'); } });
  const response = await handler(new Request(ORIGIN + '/'));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Synthetic/);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
  const head = await handler(new Request(ORIGIN + '/', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(remoteCalls, 0);
});

test('missing bundled assets fail locally instead of executing a remote frontend', async t => {
  const root = await temporary(t);
  let remoteCalls = 0;
  const handler = createHandler({ appRoot: root, product: EQUIPO, manifest: MANIFEST,
    fetchBackend: async () => { remoteCalls++; return new Response('remote javascript'); } });
  assert.equal((await handler(new Request(ORIGIN + '/app.js'))).status, 500);
  assert.equal((await handler(new Request(ORIGIN + '/unlisted.js'))).status, 403);
  assert.equal(remoteCalls, 0);
});

test('remote POST retains body and synthetic cookie; proxy bypasses itself and returns auth headers', async () => {
  const body = JSON.stringify({ username: 'synthetic-only', password: 'fake-test-value' });
  const request = new Request(ORIGIN + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'synthetic=not-a-real-session' }, body,
  });
  let calls = 0;
  const handler = createHandler({ appRoot: '/unused', product: EQUIPO, manifest: MANIFEST,
    fetchBackend: async (received, options) => {
      calls++;
      assert.equal(received, request);
      assert.equal(received.method, 'POST');
      assert.equal(await received.clone().text(), body);
      assert.equal(received.headers.get('cookie'), 'synthetic=not-a-real-session');
      assert.deepEqual(options, { bypassCustomProtocolHandlers: true, credentials: 'include', redirect: 'manual' });
      return new Response('{"synthetic":true}', { status: 200, headers: {
        'Content-Type': 'application/json', 'Set-Cookie': 'synthetic=accepted; Secure; HttpOnly; Path=/',
      } });
    } });
  const response = await handler(request);
  assert.equal(calls, 1);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /synthetic=accepted/);
  assert.deepEqual(await response.json(), { synthetic: true });
});

test('remote authorization failures and PDF download metadata are not converted into success', async () => {
  for (const status of [401, 403, 409, 500]) {
    const handler = createHandler({ appRoot: '/unused', product: EQUIPO, manifest: MANIFEST,
      fetchBackend: async () => new Response('{"error":"synthetic"}', { status }) });
    assert.equal((await handler(new Request(ORIGIN + '/api/cuadros-equipo'))).status, status);
  }
  const bytes = pdf('remote');
  const handler = createHandler({ appRoot: '/unused', product: EQUIPO, manifest: MANIFEST,
    fetchBackend: async () => new Response(bytes, { headers: {
      'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="Informe.pdf"',
    } }) });
  const response = await handler(new Request(ORIGIN + '/cuadros-equipo/Informe.pdf'));
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test('foreign redirects are stopped and network failure becomes an explicit disconnected response', async () => {
  for (const destination of ['https://evil.invalid/login', '//evil.invalid/login', 'file:///tmp/test']) {
    const handler = createHandler({ appRoot: '/unused', product: EQUIPO, manifest: MANIFEST,
      fetchBackend: async () => new Response(null, { status: 302, headers: { Location: destination } }) });
    assert.equal((await handler(new Request(ORIGIN + '/api/sesion'))).status, 502, destination);
  }
  const offline = createHandler({ appRoot: '/unused', product: EQUIPO, manifest: MANIFEST,
    fetchBackend: async () => { throw new Error('synthetic network outage'); } });
  const response = await offline(new Request(ORIGIN + '/api/sesion'));
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /almacenamiento local/);
});

test('denied requests never invoke filesystem reads or network', async () => {
  let reads = 0, requests = 0;
  const handler = createHandler({ appRoot: '/unused', product: EQUIPO, manifest: MANIFEST,
    readFile: async () => { reads++; return Buffer.from('private'); },
    fetchBackend: async () => { requests++; return new Response('private'); } });
  for (const url of ['https://evil.invalid/', ORIGIN + '/server.js', ORIGIN + '/__live/backup']) {
    assert.equal((await handler(new Request(url))).status, 403);
  }
  assert.equal(reads, 0);
  assert.equal(requests, 0);
});

test('filenames are portable to Windows and cannot escape the selected folder', () => {
  assert.equal(safeFileName('Cotización señor Álvarez 01.pdf'), 'Cotización señor Álvarez 01.pdf');
  for (const name of ['', '.', '..', '../report.pdf', '/tmp/report.pdf', 'a\\b.pdf', 'a:b.pdf',
    'NUL.pdf', 'con', 'COM1.json', 'LPT9.xlsx', 'AUX.pdf', 'name.pdf.', 'name.pdf ',
    'bad\u0000.pdf', 'bad\n.pdf', 'a?b.pdf', 'a*b.pdf', 'a|b.pdf', 'a'.repeat(181)]) {
    assert.throws(() => safeFileName(name), undefined, JSON.stringify(name));
  }
});

test('file validation copies supported bytes and rejects HTML masquerading as a PDF', () => {
  const bytes = pdf('original');
  const validated = validateFiles([{ name: 'Archivo.pdf', bytes }]);
  assert.equal(Buffer.isBuffer(validated[0].data), true);
  bytes.fill(0);
  assert.match(validated[0].data.toString(), /^%PDF-/);
  assert.equal(validateFiles([{ name: 'Libro.xlsx', bytes: Uint8Array.from([80, 75, 3, 4, 0]) }]).length, 1);
  const json = new TextEncoder().encode('{"synthetic":true}');
  assert.equal(validateFiles([{ name: 'Editable.json', bytes: json.buffer }]).length, 1);
  for (const file of [
    { name: 'False.pdf', bytes: Buffer.from('<html>Login</html>') },
    { name: 'False.json', bytes: Buffer.from('{broken') },
    { name: 'False.xlsx', bytes: Buffer.from('<html>Login</html>') },
    { name: 'Run.exe', bytes: Buffer.from('fake') },
    { name: 'Empty.pdf', bytes: Buffer.alloc(0) },
    { name: 'String.pdf', bytes: '%PDF-string' },
  ]) assert.throws(() => validateFiles([file]));
});

test('file validation bounds the batch and rejects case or Unicode equivalent names', () => {
  for (const files of [null, {}, [], Array.from({ length: 11 }, (_, index) => ({ name: `${index}.json`, bytes: Buffer.from('{}') }))]) {
    assert.throws(() => validateFiles(files));
  }
  for (const names of [['Report.pdf', 'REPORT.PDF'], ['Cotización.pdf', 'Cotizacio\u0301n.pdf']]) {
    assert.throws(() => validateFiles(names.map(name => ({ name, bytes: pdf('same') }))), /repetidos/);
  }
  assert.throws(() => validateFiles([{ name: 'Huge.pdf', bytes: new Uint8Array(100 * 1024 * 1024 + 1) }]), /100 MB/);
});

test('saving a pair commits exact PDF and editable snapshot and leaves no staging files', async t => {
  const directory = await temporary(t);
  const files = pair('one');
  assert.deepEqual(await writeFilesAtomically(directory, files), ['Informe.pdf', 'Informe.json']);
  assert.deepEqual(await readPair(directory), files.map(file => file.bytes.toString()));
  await noStaging(directory);
});

test('existing files require explicit overwrite and are unchanged when it is absent', async t => {
  const directory = await temporary(t);
  await writeFilesAtomically(directory, pair('old'));
  await assert.rejects(writeFilesAtomically(directory, pair('new')), { code: 'EEXIST' });
  assert.deepEqual(await readPair(directory), pair('old').map(file => file.bytes.toString()));
  await writeFilesAtomically(directory, pair('new'), { overwrite: true });
  assert.deepEqual(await readPair(directory), pair('new').map(file => file.bytes.toString()));
  await noStaging(directory);
});

test('failure on the second commit removes the first new file', async t => {
  const directory = await temporary(t);
  const io = { ...fs, link: async (source, destination) => {
    if (destination.endsWith('.json')) throw Object.assign(new Error('synthetic disk failure'), { code: 'EIO' });
    return fs.link(source, destination);
  } };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { fs: io }), /synthetic disk failure/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('failure after replacing the first file restores both previous files', async t => {
  const directory = await temporary(t);
  await writeFilesAtomically(directory, pair('old'));
  const io = { ...fs, link: async (source, destination) => {
    if (path.basename(source) === 'new-1') throw new Error('synthetic second commit failure');
    return fs.link(source, destination);
  } };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { overwrite: true, fs: io }), /second commit/);
  assert.deepEqual(await readPair(directory), pair('old').map(file => file.bytes.toString()));
  await noStaging(directory);
});

test('staging failure does not change existing files and cleans partial staging', async t => {
  const directory = await temporary(t);
  await writeFilesAtomically(directory, pair('old'));
  const io = { ...fs, writeFile: async (target, ...args) => {
    if (path.basename(target) === 'new-1') throw new Error('synthetic full disk');
    return fs.writeFile(target, ...args);
  } };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { overwrite: true, fs: io }), /full disk/);
  assert.deepEqual(await readPair(directory), pair('old').map(file => file.bytes.toString()));
  await noStaging(directory);
});

test('a concurrent destination created after preflight is never silently overwritten', async t => {
  const directory = await temporary(t);
  const competing = Buffer.from('{"synthetic":"competing writer"}');
  const io = { ...fs, link: async (source, destination) => {
    if (destination.endsWith('.json')) await fs.writeFile(destination, competing, { flag: 'wx' });
    return fs.link(source, destination);
  } };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { fs: io }), { code: 'EEXIST' });
  assert.deepEqual(await fs.readdir(directory), ['Informe.json']);
  assert.deepEqual(await fs.readFile(path.join(directory, 'Informe.json')), competing);
});

test('rollback after approved overwrite must preserve a new file created by another process', async t => {
  const directory = await temporary(t);
  await writeFilesAtomically(directory, pair('old'));
  const competing = Buffer.from('{"synthetic":"new external edit"}');
  const io = { ...fs, link: async (source, destination) => {
    if (path.basename(source) === 'new-1') await fs.writeFile(destination, competing, { flag: 'wx' });
    return fs.link(source, destination);
  } };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { overwrite: true, fs: io }));
  assert.deepEqual(await fs.readFile(path.join(directory, 'Informe.json')), competing,
    'Rollback may retain its own recovery copy but cannot replace the new external edit.');
});

test('rollback does not delete another process replacement of the first committed file', async t => {
  const directory = await temporary(t);
  await writeFilesAtomically(directory, pair('old'));
  const competing = pdf('external replacement after first commit');
  const io = { ...fs, link: async (source, destination) => {
    if (path.basename(source) === 'new-1') {
      await fs.unlink(path.join(directory, 'Informe.pdf'));
      await fs.writeFile(path.join(directory, 'Informe.pdf'), competing, { flag: 'wx' });
      throw new Error('synthetic second file failure');
    }
    return fs.link(source, destination);
  } };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { overwrite: true, fs: io }));
  assert.deepEqual(await fs.readFile(path.join(directory, 'Informe.pdf')), competing,
    'Rollback must only remove the inode that this operation committed.');
});

test('symlink destinations and symlink directories cannot overwrite their targets', async t => {
  const root = await temporary(t);
  const directory = path.join(root, 'save');
  await fs.mkdir(directory);
  const target = path.join(root, 'outside.pdf');
  await fs.writeFile(target, pdf('untouched'));
  await fs.symlink(target, path.join(directory, 'Informe.pdf'));
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { overwrite: true }), /enlace|incompatible/);
  assert.deepEqual(await fs.readFile(target), pdf('untouched'));
  const alias = path.join(root, 'alias');
  await fs.symlink(directory, alias, 'dir');
  await assert.rejects(writeFilesAtomically(alias, pair('new'), { overwrite: true }), /carpeta real/);
});

test('rollback failure preserves recovery copies and reports their location', async t => {
  const directory = await temporary(t);
  await writeFilesAtomically(directory, pair('old'));
  const io = { ...fs,
    link: async (source, destination) => {
      if (path.basename(source) === 'new-1') throw new Error('synthetic second commit failure');
      if (path.basename(source).startsWith('old-')) throw new Error('synthetic recovery permission failure');
      return fs.link(source, destination);
    },
  };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { overwrite: true, fs: io }), /copias de recuperación/);
  const staged = (await fs.readdir(directory)).filter(name => name.startsWith('.live-guardar-'));
  assert.equal(staged.length, 1);
  assert.equal(await fs.readFile(path.join(directory, staged[0], 'old-0'), 'utf8'), pdf('old').toString());
  assert.equal(await fs.readFile(path.join(directory, staged[0], 'old-1'), 'utf8'), pair('old')[1].bytes.toString());
});

test('volumes without hardlinks can save using exclusive copies', async t => {
  const directory = await temporary(t);
  let copies = 0;
  const io = { ...fs,
    link: async () => { throw Object.assign(new Error('synthetic volume has no hardlinks'), { code: 'ENOTSUP' }); },
    copyFile: async (source, destination, flags) => {
      assert.equal(flags & require('node:fs').constants.COPYFILE_EXCL, require('node:fs').constants.COPYFILE_EXCL);
      copies++;
      return fs.copyFile(source, destination, flags);
    },
  };
  assert.deepEqual(await writeFilesAtomically(directory, pair('fallback'), { fs: io }), ['Informe.pdf', 'Informe.json']);
  assert.equal(copies, 2);
  assert.deepEqual(await readPair(directory), pair('fallback').map(file => file.bytes.toString()));
  await noStaging(directory);
});

test('exclusive copy fallback does not overwrite a file created after preflight', async t => {
  const directory = await temporary(t);
  const competing = Buffer.from('{"synthetic":"competing writer on removable volume"}');
  const io = { ...fs,
    link: async () => { throw Object.assign(new Error('synthetic volume denies hardlinks'), { code: 'EPERM' }); },
    copyFile: async (source, destination, flags) => {
      if (path.basename(source) === 'new-1') await fs.writeFile(destination, competing, { flag: 'wx' });
      return fs.copyFile(source, destination, flags);
    },
  };
  await assert.rejects(writeFilesAtomically(directory, pair('new'), { fs: io }), { code: 'EEXIST' });
  assert.deepEqual(await fs.readdir(directory), ['Informe.json']);
  assert.deepEqual(await fs.readFile(path.join(directory, 'Informe.json')), competing);
});

// Execute the actual main process module with only the Electron boundary mocked.
// File validation and commits below still use the actual runtime modules.
async function mainHarness(t) {
  const directory = await temporary(t);
  const virtualAppRoot = path.join(directory, 'virtual-app');
  const state = { windows: [], ipc: new Map(), external: [], prompts: [], errors: [],
    openResult: { canceled: false, filePaths: [directory] }, overwriteResponse: 0 };
  const app = new EventEmitter();
  Object.assign(app, {
    getAppPath: () => virtualAppRoot, commandLine: {appendSwitch() {}},
    getPath: () => directory,
    setPath: (name, value) => { state.dataPath = [name, value]; },
    setName: () => {}, setAppUserModelId: () => {}, setAboutPanelOptions: () => {},
    requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    quit: () => { state.quit = true; },
  });
  const ses = new EventEmitter();
  Object.assign(ses, {
    setPermissionRequestHandler: callback => { state.permissionRequest = callback; },
    setPermissionCheckHandler: callback => { state.permissionCheck = callback; },
    clearStorageData: async options => { state.clearedStorage = options; },
    protocol: { handle: (scheme, handler) => { state.protocol = { scheme, handler }; } },
    webRequest: { onBeforeSendHeaders: handler => { state.headerFilter = handler; }, onBeforeRequest: (filter, handler) => { state.requestFilter = { filter, handler }; } },
    fetch: async () => new Response('{"synthetic":true}'),
  });
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.webContents = new EventEmitter();
      Object.assign(this.webContents, {
        session: ses, mainFrame: { url: '' },
        setWindowOpenHandler: callback => { this.popupHandler = callback; },
        print: () => {}, printToPDF: async () => pdf('printed'),
      });
      state.windows.push(this);
    }
    async loadURL(url) { this.webContents.mainFrame.url = url; this.loadedUrl = url; }
    show() {} focus() { this.focused = true; } isMinimized() { return false; }
    isDestroyed() { return false; }
    static getFocusedWindow() { return state.windows[0]; }
    static fromWebContents(contents) { return state.windows.find(win => win.webContents === contents); }
  }
  const electron = {
    app, BrowserWindow: FakeWindow,
    Menu: { buildFromTemplate: template => template, setApplicationMenu: menu => { state.menu = menu; } },
    session: { fromPartition: partition => { state.partition = partition; return ses; } },
    dialog: {
      showOpenDialog: async (_win, options) => {
        state.prompts.push(options);
        return state.openDialog ? state.openDialog() : state.openResult;
      },
      showSaveDialog: async () => ({ canceled: true }),
      showMessageBox: async (_win, options) => {
        state.prompts.push(options);
        return { response: state.overwriteResponse };
      },
      showErrorBox: (...args) => { state.errors.push(args); },
    },
    ipcMain: { handle: (channel, handler) => state.ipc.set(channel, handler) },
    shell: { openExternal: async url => { state.external.push(url); } },
  };
  const product = { ...EQUIPO, mode: 'offline', version: '0.0.0-test', sourceCommit: 'synthetic', startPath: '/index.html#requerimiento-equipo' };
  const context = vm.createContext({
    require: name => {
      if (name === 'electron') return electron;
      if (name === './pdf.cjs') return {createPdfPrinter: () => async () => pdf('native')};
      if (name === './data.cjs') return {...require('./runtime/data.cjs'), inspectData: async () => true};
      if (name === 'node:child_process') return {fork: (_entry, _args, options) => {
        state.childOptions = options;
        const child = new EventEmitter(); child.connected = true;
        child.send = () => {}; child.kill = () => child.emit('exit',0);
        child.disconnect = () => { child.connected = false; child.emit('exit',0); };
        queueMicrotask(() => child.emit('message', {type:'ready',port:31415}));
        return child;
      }};
      if (name === path.join(virtualAppRoot, 'product.json')) return product;
      if (name === path.join(virtualAppRoot, 'assets-manifest.json')) return MANIFEST;
      if (name.startsWith('./')) return require(path.join(__dirname, 'runtime', name));
      return require(name);
    },
    process: { platform: process.platform, env: {}, execPath: process.execPath }, __dirname: path.join(__dirname, 'runtime'),
    URL, Headers, Request, console, Buffer, setTimeout, clearTimeout,
  });
  vm.runInContext(await fs.readFile(path.join(__dirname, 'runtime/main.cjs'), 'utf8'), context, { filename: 'main.cjs' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.errors, []);
  assert.equal(state.windows.length, 1);
  const win = state.windows[0];
  return { state, directory, win, ses, app,
    save: input => state.ipc.get('live:save-files')({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, input),
  };
}

test('main uses persistent isolated sandbox, blocks permissions and clears only service workers', async t => {
  const { state, win } = await mainHarness(t);
  const prefs = win.options.webPreferences;
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal(prefs.allowRunningInsecureContent, false);
  assert.equal(state.partition, 'persist:live-equipo');
  assert.deepEqual(Array.from(state.clearedStorage.storages), ['serviceworkers']);
  assert.equal(state.permissionCheck(), false);
  let permission;
  state.permissionRequest(win.webContents, 'media', value => { permission = value; });
  assert.equal(permission, false);
  assert.equal(state.protocol.scheme, 'http');
  assert.match(win.loadedUrl, /^http:\/\/localhost\/index\.html#requerimiento-equipo$/);
  assert.deepEqual([...state.ipc.keys()], ['live:save-files']);
});

test('main IPC refuses a subframe, another webContents, or a non-application URL before any prompt', async t => {
  const { state, win } = await mainHarness(t);
  const handler = state.ipc.get('live:save-files');
  await assert.rejects(handler({ sender: {}, senderFrame: win.webContents.mainFrame }, pair('blocked')), /no autorizada/);
  await assert.rejects(handler({ sender: win.webContents, senderFrame: { url: win.loadedUrl } }, pair('blocked')), /no autorizada/);
  win.webContents.mainFrame.url = ORIGIN + '/api/login';
  await assert.rejects(handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, pair('blocked')), /no autorizada/);
  assert.equal(state.prompts.length, 0);
});

test('main native save commits the actual pair and an invalid payload never opens the folder dialog', async t => {
  const { save, state, directory } = await mainHarness(t);
  await assert.rejects(save([{ name: '../escape.pdf', bytes: pdf('blocked') }]), /nombre/);
  assert.equal(state.prompts.length, 0);
  const result = await save(pair('ipc'));
  assert.equal(result.saved, true);
  assert.equal(result.canceled, false);
  assert.deepEqual(Array.from(result.fileNames), ['Informe.pdf', 'Informe.json']);
  assert.deepEqual(await readPair(directory), pair('ipc').map(file => file.bytes.toString()));
});

test('main canceled overwrite preserves the old pair; confirmed overwrite replaces both', async t => {
  const { save, state, directory } = await mainHarness(t);
  await save(pair('old'));
  const canceled = await save(pair('new'));
  assert.equal(canceled.saved, false);
  assert.equal(canceled.canceled, true);
  assert.deepEqual(await readPair(directory), pair('old').map(file => file.bytes.toString()));
  assert.equal(state.prompts.at(-1).defaultId, 0);
  assert.equal(state.prompts.at(-1).cancelId, 0);
  state.overwriteResponse = 1;
  const saved = await save(pair('new'));
  assert.equal(saved.saved, true);
  assert.deepEqual(await readPair(directory), pair('new').map(file => file.bytes.toString()));
});

test('main serializes native dialogs and releases its guard after cancel or filesystem failure', async t => {
  const { save, state, directory } = await mainHarness(t);
  let settle;
  state.openDialog = () => new Promise(resolve => { settle = resolve; });
  const first = save(pair('first'));
  await assert.rejects(save(pair('second')), /otro guardado/);
  settle({ canceled: true, filePaths: [] });
  assert.equal((await first).canceled, true);
  delete state.openDialog;
  state.openResult = { canceled: false, filePaths: [path.join(directory, 'not-a-directory')] };
  await assert.rejects(save(pair('failure')), { code: 'ENOENT' });
  state.openResult = { canceled: false, filePaths: [directory] };
  assert.equal((await save(pair('final'))).saved, true);
  assert.deepEqual(await readPair(directory), pair('final').map(file => file.bytes.toString()));
});

test('main blocks local and API navigation, rejects external HTTPS, and disables embedded webviews', async t => {
  const { state, win } = await mainHarness(t);
  for (const destination of ['file:///tmp/private', 'http://external.invalid', ORIGIN + '/api/login']) {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    win.webContents.emit('will-navigate', event, destination);
    assert.equal(event.prevented, true, destination);
  }
  assert.equal(state.external.length, 0);
  const legitimate = { prevented: false, preventDefault() { this.prevented = true; } };
  win.webContents.emit('will-navigate', legitimate, ORIGIN + '/index.html#contabilidad-equipo');
  assert.equal(legitimate.prevented, false);
  const outbound = { prevented: false, preventDefault() { this.prevented = true; } };
  win.webContents.emit('will-navigate', outbound, 'https://wa.me/000000000');
  assert.equal(outbound.prevented, true);
  assert.deepEqual(state.external, []);
  const webview = { prevented: false, preventDefault() { this.prevented = true; } };
  win.webContents.emit('will-attach-webview', webview);
  assert.equal(webview.prevented, true);
});

test('document popups have no native preload; other executable or foreign app pages are refused', async t => {
  const { win, state } = await mainHarness(t);
  for (const destination of ['about:blank', ORIGIN + '/cuadros-equipo/Informe.pdf', 'blob:' + ORIGIN + '/synthetic']) {
    const result = win.popupHandler({ url: destination });
    assert.equal(result.action, 'allow');
    const prefs = result.overrideBrowserWindowOptions.webPreferences;
    assert.equal(prefs.preload, undefined);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.contextIsolation, true);
  }
  for (const destination of ['file:///tmp/private', 'javascript:alert(1)', ORIGIN + '/api/login', ORIGIN + '/luxury/']) {
    assert.equal(win.popupHandler({ url: destination }).action, 'deny', destination);
  }
  assert.equal(state.external.length, 0);
});

test('main request filter denies foreign traffic and private endpoints while allowing module API', async t => {
  const { state } = await mainHarness(t);
  function cancelled(url, method = 'GET') {
    let result;
    state.requestFilter.handler({ url, method }, value => { result = value.cancel; });
    return result;
  }
  assert.equal(cancelled(ORIGIN + '/api/cuadros-equipo', 'POST'), false);
  assert.equal(cancelled(ORIGIN + '/app.js'), false);
  for (const url of ['file:///tmp/private', 'http://external.invalid/', 'https://evil.invalid/',
    ORIGIN + '/__live/backup', ORIGIN + '/usuarios-live.json', ORIGIN + '/luxury/api/quotes']) {
    assert.equal(cancelled(url), true, url);
  }
});

test('preload exposes only immutable product metadata and the one bounded IPC capability', async () => {
  let exposed, invocation;
  const config = { product: 'equipo', version: '0.0.0-synthetic' };
  const context = vm.createContext({
    require: name => {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (name, value) => { exposed = { name, value }; } },
        ipcRenderer: { invoke: async (channel, input) => { invocation = { channel, input }; return { saved: true }; } },
      };
    },
    process: { argv: ['electron', '--live-desktop-config=' + JSON.stringify(config)] },
  });
  vm.runInContext(await fs.readFile(path.join(__dirname, 'runtime/preload.cjs'), 'utf8'), context);
  assert.equal(exposed.name, 'LiveDesktop');
  assert.deepEqual(Object.keys(exposed.value).sort(), ['product', 'saveFiles', 'version']);
  assert.equal(Object.isFrozen(exposed.value), true);
  const files = pair('preload');
  await exposed.value.saveFiles(files);
  assert.equal(invocation.channel, 'live:save-files');
  assert.equal(invocation.input, files);
});
