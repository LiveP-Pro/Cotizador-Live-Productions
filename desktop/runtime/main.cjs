'use strict';
const { app, BrowserWindow, Menu, session, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { inspectData, importInitialBundle, exportBundle } = require('./data.cjs');
const { createPdfPrinter } = require('./pdf.cjs');
const { ORIGIN, classifyRequest, safeExternalUrl, isAppPage } = require('./policy.cjs');
const { createHandler } = require('./protocol.cjs');
const { validateFiles, writeFilesAtomically } = require('./files.cjs');
const appRoot = app.getAppPath();
const product = require(path.join(appRoot, 'product.json'));
const manifest = require(path.join(appRoot, 'assets-manifest.json'));
if (!['equipo', 'luxury'].includes(product.id) || product.serverOrigin !== ORIGIN || product.mode !== 'offline') throw new Error('Configuración de aplicación inválida.');
app.setName(product.name);
app.setPath('userData', path.join(app.getPath('appData'), `LiveProductions-${product.id}`));
app.setAppUserModelId(`com.liveproductionsgt.${product.id}`);
const dataDir = path.join(app.getPath('userData'), 'data');
for (const flag of ['disable-background-networking', 'disable-component-update', 'disable-sync', 'disable-domain-reliability']) app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1');
let mainWindow = null, backend = null, backendPort = 0, closing = false, maintenance = false;
const backendToken = crypto.randomBytes(32).toString('hex');
const printPdf = createPdfPrinter({ BrowserWindow, session, appRoot, product, manifest });
const runtimeRoot = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : appRoot;
async function startBackend() {
  return await new Promise((resolve, reject) => {
    const environment = {};
    for (const key of ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'WINDIR', 'LANG']) {
      if (process.env[key]) environment[key] = process.env[key];
    }
    Object.assign(environment, { ELECTRON_RUN_AS_NODE: '1', LIVE_DESKTOP_PRODUCT: product.id,
      LIVE_DESKTOP_DATA_DIR: dataDir, LIVE_DESKTOP_TOKEN: backendToken });
    const child = fork(path.join(runtimeRoot, 'runtime/backend-entry.cjs'), [], {
      execPath: process.execPath, cwd: runtimeRoot, env: environment, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    backend = child; let ready = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error('El almacenamiento local tardó demasiado en abrir.')); }, 45000);
    child.on('message', message => {
      if (message?.type === 'ready' && Number.isInteger(message.port) && message.port > 0 && message.port < 65536) {
        ready = true; clearTimeout(timer); backendPort = message.port; resolve();
      } else if (message?.type === 'closed' && message.clean === true) { child.cleanClose = true; }
      else if (message?.type === 'startup-error') { clearTimeout(timer); reject(new Error(message.error)); }
      else if (message?.type === 'print-pdf' && typeof message.id === 'string') {
        void printPdf(message.html, message.options).then(data => {
          if (child.connected) child.send({ type: 'print-pdf-result', id: message.id, data }, () => {});
        }, error => { if (child.connected) child.send({ type: 'print-pdf-result', id: message.id, error: error.message }, () => {}); });
      }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', () => {
      clearTimeout(timer);
      if (backend === child) { backend = null; backendPort = 0; }
      if (!ready) reject(new Error('No se pudo abrir la base de datos local.'));
      else if (!closing && !child.intentionalStop) dialog.showErrorBox(product.name, 'Se detuvo el almacenamiento local. Cierre y vuelva a abrir la aplicación. Los archivos confirmados se conservan.');
    });
  });
}
async function stopBackend() {
  const child = backend; if (!child) return;
  child.intentionalStop = true;
  await new Promise((resolve, reject) => {
    const softTimer = setTimeout(() => child.kill(), 6000);
    const hardTimer = setTimeout(() => { child.kill('SIGKILL'); }, 10000);
    const failTimer = setTimeout(() => { clearTimeout(softTimer); clearTimeout(hardTimer); reject(new Error('No se confirmó el cierre de la base de datos. No se creó el respaldo.')); }, 15000);
    child.once('exit', () => { clearTimeout(softTimer); clearTimeout(hardTimer); clearTimeout(failTimer); if (closing || child.cleanClose) resolve(); else reject(new Error('La base de datos no confirmó un cierre limpio. No se creó el respaldo.')); });
    if (child.connected) child.send({type:'shutdown'}, error => {if (error) child.kill();}); else child.kill();
  });
}
async function initializeData() {
  if (await inspectData(dataDir, product.id)) return true;
  const info = await dialog.showMessageBox({ type: 'info', title: product.name, message: 'Importar los datos iniciales',
    detail: 'Seleccione el archivo privado .' + 'live' + product.id + ' entregado con esta aplicación. Se copiará una sola vez a esta computadora. Después podrá trabajar sin internet.', buttons: ['Seleccionar archivo', 'Salir'], defaultId: 0, cancelId: 1 });
  if (info.response !== 0) return false;
  const choice = await dialog.showOpenDialog({ title: 'Datos iniciales de ' + product.name, properties: ['openFile'], filters: [{ name: 'Datos de ' + product.name, extensions: ['live' + product.id] }] });
  if (choice.canceled || !choice.filePaths[0]) return false;
  await importInitialBundle(choice.filePaths[0], dataDir, product.id);
  return true;
}
async function saveBackup() {
  if (saving) return; saving = true;
  try {
    const notice = await dialog.showMessageBox(mainWindow, { type: 'info', message: 'Crear respaldo completo', detail: 'Guarde primero los cambios de la pantalla. La aplicación se volverá a abrir al terminar. El respaldo contiene sus datos locales; consérvelo en un lugar privado.', buttons: ['Cancelar', 'Continuar'], defaultId: 0, cancelId: 0 });
    if (notice.response !== 1) return;
    const choice = await dialog.showSaveDialog(mainWindow, { title: 'Guardar respaldo completo', defaultPath: product.name + '.' + 'live' + product.id, filters: [{name: 'Respaldo privado', extensions: ['live' + product.id]}] });
    if (choice.canceled || !choice.filePath) return;
    maintenance = true; mainWindow.setEnabled(false);
    try { await stopBackend(); } catch (error) { if (!backend) { await startBackend(); maintenance = false; await mainWindow.loadURL(url); } throw error; }
    try {
      const bytes = await exportBundle(dataDir, product.id);
      const temporary = choice.filePath + '.tmp-' + crypto.randomUUID();
      try { await fs.writeFile(temporary, bytes, {flag:'wx',mode:0o600}); await fs.rename(temporary, choice.filePath); }
      finally { await fs.rm(temporary, {force:true}); }
    } finally { await startBackend(); maintenance = false; await mainWindow.loadURL(url); }
    await dialog.showMessageBox(mainWindow, {type:'info', message:'Respaldo completo guardado.'});
  } catch (error) { await dialog.showMessageBox(mainWindow, {type:'error',message:'No se pudo guardar el respaldo.',detail:error.message}); }
  finally { maintenance = false; saving = false; mainWindow?.setEnabled(true); }
}
let saving = false;
const url = new URL(product.startPath, ORIGIN).href;
const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false, spellcheck: false };

function isDocumentUrl(value) {
  try { const u = new URL(value); return u.origin === ORIGIN && (/^\/cuadros-equipo\/[^/]+\.pdf$/i.test(u.pathname) || /^\/luxury\/api\/quotes\/[^/]+\/pdf$/.test(u.pathname)); }
  catch { return false; }
}
function guardWindow(win, isMain = false) {
  win.webContents.on('will-navigate', (event, destination) => {
    if ((isMain && isAppPage(destination, product)) || (!isMain && (destination === 'about:blank' || isDocumentUrl(destination)))) return;
    event.preventDefault();

  });
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url: destination }) => {
    if (destination === 'about:blank' || isDocumentUrl(destination) || destination.startsWith(`blob:${ORIGIN}/`)) return {
      action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 800, autoHideMenuBar: true, webPreferences: { ...webPreferences, session: win.webContents.session, preload: undefined } }
    };
    if (isAppPage(destination, product)) { if (mainWindow) void mainWindow.loadURL(destination); }

    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', child => guardWindow(child));
  win.webContents.on('render-process-gone', () => void dialog.showMessageBox(win, { type: 'error', title: product.name, message: 'La ventana dejó de responder.', detail: 'Cierre y vuelva a abrir el programa. Los datos confirmados en esta computadora se conservan.' }));
}
async function saveCurrentPdf() {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win || saving) return;
  saving = true;
  try {
    const choice = await dialog.showSaveDialog(win, { title: 'Guardar PDF', defaultPath: `${product.name}.pdf`, filters: [{ name: 'Documento PDF', extensions: ['pdf'] }] });
    if (choice.canceled || !choice.filePath) return;
    const pdf = await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
    await fs.writeFile(choice.filePath, pdf);
  } catch (error) { await dialog.showMessageBox(win, { type: 'error', message: 'No se pudo guardar el PDF.', detail: error.message }); }
  finally { saving = false; }
}
function setupMenu() {
  const navigation = product.id === 'equipo'
    ? [{ label: 'Requerimiento de Equipo', click: () => mainWindow?.loadURL(`${ORIGIN}/index.html#requerimiento-equipo`) },
       { label: 'Contabilidad de Equipo', click: () => mainWindow?.loadURL(`${ORIGIN}/index.html#contabilidad-equipo`) }]
    : [{ label: 'Luxury Travel', click: () => mainWindow?.loadURL(url) }];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: product.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'Archivo', submenu: [...navigation, { type: 'separator' }, { label: 'Guardar respaldo completo…', click: saveBackup }, { label: 'Guardar vista como PDF…', click: saveCurrentPdf }, { label: 'Imprimir…', accelerator: 'CmdOrCtrl+P', click: () => (BrowserWindow.getFocusedWindow() || mainWindow)?.webContents.print({ printBackground: true }) }, { type: 'separator' }, { role: process.platform === 'darwin' ? 'close' : 'quit', label: process.platform === 'darwin' ? 'Cerrar ventana' : 'Salir' }] },
    { label: 'Edición', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'Vista', submenu: [{ role: 'reload', label: 'Recargar' }, { role: 'resetZoom', label: 'Tamaño original' }, { role: 'zoomIn', label: 'Acercar' }, { role: 'zoomOut', label: 'Alejar' }, { role: 'togglefullscreen', label: 'Pantalla completa' }] },
    { label: 'Ayuda', submenu: [{ label: 'Acerca de esta aplicación', click: () => dialog.showMessageBox(mainWindow, { type: 'info', message: `${product.name} ${product.version}`, detail: 'Aplicación completa sin conexión. Los datos se guardan únicamente en esta computadora. No se sincronizan con la web ni con otros equipos.\n\nEn los reportes, use su botón Imprimir o Guardar PDF.\n\nVersión del código: ' + product.sourceCommit }) }] }
  ]));
}
function createWindow(ses) {
  const win = new BrowserWindow({ title: product.name, width: 1440, height: 960, minWidth: 960, minHeight: 650, backgroundColor: '#101418', show: false,
    webPreferences: { ...webPreferences, session: ses, preload: path.join(__dirname, 'preload.cjs'), additionalArguments: [`--live-desktop-config=${JSON.stringify({ product: product.id, version: product.version })}`] } });
  mainWindow = win;
  guardWindow(win, true);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  void win.loadURL(url).catch(error => dialog.showMessageBox(win, { type: 'error', message: 'No se pudo abrir el programa.', detail: error.message }));
  return win;
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(async () => {
    app.setAboutPanelOptions({ applicationName: product.name, applicationVersion: product.version, copyright: 'Live Productions GT' });
    const ses = session.fromPartition(`persist:live-${product.id}`);
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    await ses.clearStorageData({ storages: ['serviceworkers'] });
    if (!(await initializeData())) { app.quit(); return; }
    await startBackend();
    ses.protocol.handle('http', createHandler({ appRoot, product, manifest, dataDir, fetchBackend: async (request, options) => {
      if (maintenance || !backendPort) throw new Error('El almacenamiento local no está disponible.');
      const original = new URL(request.url);
      const target = new URL(original.pathname + original.search, 'http://127.0.0.1:' + backendPort);
      const headers = new Headers(request.headers);
      for (const key of ['cookie', 'host', 'origin', 'referer']) headers.delete(key);
      headers.set('x-live-desktop-token', backendToken);
      headers.set('x-forwarded-host', 'localhost'); headers.set('x-forwarded-proto', 'http');
      const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
      return ses.fetch(new Request(target, {method:request.method, headers, body}), options);
    } }));
    // No arbitrary outbound requests or local file navigation from document content.
    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'file://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
      const localBackend = backendPort && details.url.startsWith('http://127.0.0.1:' + backendPort + '/');
      const localAsset = details.url.startsWith(ORIGIN + '/') && classifyRequest(details.url, details.method, product, manifest).kind !== 'deny';
      callback({ cancel: !localBackend && !localAsset });
    });
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      if (backendPort && details.url.startsWith('http://127.0.0.1:' + backendPort + '/')) {
        const token = Object.entries(details.requestHeaders).find(([name]) => name.toLowerCase() === 'x-live-desktop-token')?.[1];
        if (token !== backendToken) { callback({cancel:true}); return; }
      }
      callback({requestHeaders:details.requestHeaders});
    });
    ses.on('will-download', (_event, item, contents) => {
      const owner = BrowserWindow.fromWebContents(contents) || mainWindow;
      item.setSaveDialogOptions({ title: 'Guardar archivo', defaultPath: path.join(app.getPath('downloads'), path.basename(item.getFilename())) });
      item.once('done', (_done, state) => { if (state !== 'completed' && state !== 'cancelled' && owner && !owner.isDestroyed()) void dialog.showMessageBox(owner, { type: 'error', message: 'La descarga no se completó.', detail: 'El archivo no quedó confirmado. Compruebe el espacio y los permisos de la carpeta y vuelva a intentar.' }); });
    });
    ipcMain.handle('live:save-files', async (event, input) => {
      if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !isAppPage(event.senderFrame.url, product)) throw new Error('Solicitud de guardado no autorizada.');
      if (saving) throw new Error('Hay otro guardado en curso. Espere a que termine.');
      const files = validateFiles(input);
      saving = true;
      try {
        const choice = await dialog.showOpenDialog(mainWindow, { title: 'Guardar los archivos en esta carpeta', defaultPath: app.getPath('documents'), properties: ['openDirectory', 'createDirectory'] });
        if (choice.canceled || !choice.filePaths[0]) return { saved: false, canceled: true, fileNames: [] };
        let names;
        try { names = await writeFilesAtomically(choice.filePaths[0], files); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const confirm = await dialog.showMessageBox(mainWindow, { type: 'question', message: 'Ya existen archivos con esos nombres.', detail: '¿Desea reemplazarlos por esta versión?', buttons: ['Cancelar', 'Reemplazar'], defaultId: 0, cancelId: 0, noLink: true });
          if (confirm.response !== 1) return { saved: false, canceled: true, fileNames: [] };
          names = await writeFilesAtomically(choice.filePaths[0], files, { overwrite: true });
        }
        return { saved: true, canceled: false, fileNames: names };
      } finally { saving = false; }
    });
    setupMenu(); createWindow(ses);
    app.on('activate', () => { if (!mainWindow) createWindow(ses); });
  }).catch(error => { dialog.showErrorBox(product.name, error.message); app.quit(); });
  app.on('before-quit', event => { if (backend && !closing) { event.preventDefault(); closing = true; void stopBackend().finally(() => app.quit()); } });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
