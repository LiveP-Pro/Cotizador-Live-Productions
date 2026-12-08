'use strict';
const { app, BrowserWindow, Menu, session, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { ORIGIN, classifyRequest, safeExternalUrl, isAppPage } = require('./policy.cjs');
const { createHandler } = require('./protocol.cjs');
const { validateFiles, writeFilesAtomically } = require('./files.cjs');
const appRoot = app.getAppPath();
const product = require(path.join(appRoot, 'product.json'));
const manifest = require(path.join(appRoot, 'assets-manifest.json'));
if (!['equipo', 'luxury'].includes(product.id) || product.serverOrigin !== ORIGIN) throw new Error('Configuración de aplicación inválida.');
app.setName(product.name);
app.setPath('userData', path.join(app.getPath('appData'), `LiveProductions-${product.id}`));
app.setAppUserModelId(`com.liveproductionsgt.${product.id}`);
let mainWindow = null;
let saving = false;
const url = new URL(product.startPath, ORIGIN).href;
const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false, spellcheck: true };

function isDocumentUrl(value) {
  try { const u = new URL(value); return u.origin === ORIGIN && (/^\/cuadros-equipo\/[^/]+\.pdf$/i.test(u.pathname) || /^\/luxury\/api\/quotes\/[^/]+\/pdf$/.test(u.pathname)); }
  catch { return false; }
}
function guardWindow(win, isMain = false) {
  win.webContents.on('will-navigate', (event, destination) => {
    if ((isMain && isAppPage(destination, product)) || (!isMain && (destination === 'about:blank' || isDocumentUrl(destination)))) return;
    event.preventDefault();
    if (safeExternalUrl(destination)) void shell.openExternal(destination);
  });
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url: destination }) => {
    if (destination === 'about:blank' || isDocumentUrl(destination) || destination.startsWith(`blob:${ORIGIN}/`)) return {
      action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 800, autoHideMenuBar: true, webPreferences: { ...webPreferences, session: win.webContents.session, preload: undefined } }
    };
    if (isAppPage(destination, product)) { if (mainWindow) void mainWindow.loadURL(destination); }
    else if (safeExternalUrl(destination)) void shell.openExternal(destination);
    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', child => guardWindow(child));
  win.webContents.on('render-process-gone', () => void dialog.showMessageBox(win, { type: 'error', title: product.name, message: 'La ventana dejó de responder.', detail: 'Cierre y vuelva a abrir el programa. Los datos confirmados en la web se conservan.' }));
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
    { label: 'Archivo', submenu: [...navigation, { type: 'separator' }, { label: 'Guardar vista como PDF…', click: saveCurrentPdf }, { label: 'Imprimir…', accelerator: 'CmdOrCtrl+P', click: () => (BrowserWindow.getFocusedWindow() || mainWindow)?.webContents.print({ printBackground: true }) }, { type: 'separator' }, { role: process.platform === 'darwin' ? 'close' : 'quit', label: process.platform === 'darwin' ? 'Cerrar ventana' : 'Salir' }] },
    { label: 'Edición', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'Vista', submenu: [{ role: 'reload', label: 'Recargar' }, { role: 'resetZoom', label: 'Tamaño original' }, { role: 'zoomIn', label: 'Acercar' }, { role: 'zoomOut', label: 'Alejar' }, { role: 'togglefullscreen', label: 'Pantalla completa' }] },
    { label: 'Ayuda', submenu: [{ label: 'Acerca de esta aplicación', click: () => dialog.showMessageBox(mainWindow, { type: 'info', message: `${product.name} ${product.version}`, detail: 'Aplicación instalada con datos compartidos de liveproductionsgt.com. Requiere internet para iniciar sesión y guardar.\n\nEn los reportes, use su botón Imprimir o Guardar PDF.\n\nVersión del código: ' + product.sourceCommit }) }] }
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
    ses.protocol.handle('https', createHandler({ appRoot, product, manifest, fetchRemote: (request, options) => ses.fetch(request, options) }));
    // No arbitrary outbound requests or local file navigation from document content.
    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'file://*/*'] }, (details, callback) => {
      callback({ cancel: !details.url.startsWith(`${ORIGIN}/`) || classifyRequest(details.url, details.method, product, manifest).kind === 'deny' });
    });
    ses.on('will-download', (_event, item, contents) => {
      const owner = BrowserWindow.fromWebContents(contents) || mainWindow;
      item.setSaveDialogOptions({ title: 'Guardar archivo', defaultPath: path.join(app.getPath('downloads'), path.basename(item.getFilename())) });
      item.once('done', (_done, state) => { if (state !== 'completed' && state !== 'cancelled' && owner && !owner.isDestroyed()) void dialog.showMessageBox(owner, { type: 'error', message: 'La descarga no se completó.', detail: 'El archivo no quedó confirmado. Compruebe la conexión y vuelva a intentar.' }); });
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
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
