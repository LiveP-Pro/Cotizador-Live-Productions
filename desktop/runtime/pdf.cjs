'use strict';
const crypto = require('node:crypto');
const { ORIGIN, classifyRequest } = require('./policy.cjs');
const { createHandler } = require('./protocol.cjs');
function createPdfPrinter({ BrowserWindow, session, appRoot, product, manifest }) {
  let chain = Promise.resolve();
  return function print(html, options = {}) {
    const operation = chain.then(async () => {
      if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html) > 100 * 1024 * 1024) throw new Error('Documento PDF vacío o demasiado grande.');
      const id = crypto.randomUUID(); const printUrl = `${ORIGIN}/__print/${id}`;
      const ses = session.fromPartition(`print-${id}`, { cache: false });
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      const assets = createHandler({ appRoot, product, manifest, fetchBackend: async () => { throw new Error('No API in PDF'); } });
      ses.protocol.handle('http', request => {
        if (request.url === printUrl) return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'" } });
        if (classifyRequest(request.url, request.method, product, manifest).kind === 'asset') return assets(request);
        return new Response('Documento local', { status: 403 });
      });
      ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'file://*/*', 'ws://*/*', 'wss://*/*'] }, (details, done) => {
        done({ cancel: details.url !== printUrl && classifyRequest(details.url, details.method, product, manifest).kind !== 'asset' });
      });
      const win = new BrowserWindow({ show: false, width: 1440, height: 1200, webPreferences: {
        session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
        backgroundThrottling: false, offscreen: true, spellcheck: false, allowRunningInsecureContent: false,
      } });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', event => event.preventDefault());
      let timer;
      try {
        const result = (async () => {
          await win.loadURL(printUrl);
          await win.webContents.executeJavaScript(`Promise.all([document.fonts ? document.fonts.ready : Promise.resolve(), ...Array.from(document.images, image => image.complete ? Promise.resolve() : new Promise(resolve => { image.addEventListener('load', resolve, {once:true}); image.addEventListener('error', resolve, {once:true}); }))])`);
          const check = await win.webContents.executeJavaScript(`(() => {
            const doc = document.querySelector(${JSON.stringify(options.documentSelector || '#quoteDocument')});
            const page = document.querySelector(${JSON.stringify(options.pageSelector || '.quote-document')});
            const rect = page?.getBoundingClientRect();
            if (!doc || !page) return 'missing';
            if (!rect || rect.width < 100 || rect.height < 100) return 'size';
            if ((document.body?.innerText || '').trim().length < 20 && !document.images.length) return 'empty';
            if ([...document.images].some(image => !image.complete || !image.naturalWidth)) return 'images';
            return 'ok';
          })()`);
          if (check !== 'ok') throw new Error({ missing: options.missingMessage || 'No se encontró el documento para imprimir.', size: options.sizeMessage || 'El documento no tiene tamaño visible.', empty: options.emptyMessage || 'El documento está vacío.', images: 'No se pudo completar una imagen del PDF.' }[check] || 'No se pudo preparar el PDF.');
          const dimension = (n, fallback) => Number.isFinite(n) && n > 0 && n <= 30 ? n : fallback;
          const data = await win.webContents.printToPDF({ displayHeaderFooter: false, printBackground: true, preferCSSPageSize: true,
            pageSize: { width: dimension(options.paperWidth, 8.5), height: dimension(options.paperHeight, 13) }, margins: { top: 0.18, bottom: 0.18, left: 0.18, right: 0.18 } });
          if (data.subarray(0, 5).toString() !== '%PDF-' || data.length > 100 * 1024 * 1024) throw new Error('No se generó un PDF válido.');
          return data;
        })();
        return await Promise.race([result, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('La generación del PDF tardó demasiado.')), 60000); })]);
      } finally { clearTimeout(timer); if (!win.isDestroyed()) win.destroy(); ses.protocol.unhandle('http'); await ses.closeAllConnections(); }
    });
    chain = operation.catch(() => {});
    return operation;
  };
}
module.exports = { createPdfPrinter };
