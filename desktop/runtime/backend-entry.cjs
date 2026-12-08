'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { pathToFileURL } = require('node:url');
const { syncBuiltinESMExports } = require('node:module');

const MAX_PDF_BYTES = 100 * 1024 * 1024;
const NETWORK_ERROR = 'LIVE_DESKTOP_OFFLINE_NETWORK';
function networkError() {
  return Object.assign(new Error('La aplicación local no permite conexiones externas.'), { code: NETWORK_ERROR });
}
function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host || '').toLowerCase());
}
function assertNetworkDestination(value, extra) {
  let options = value;
  if (Array.isArray(options)) options = options[0];
  if (typeof options === 'string' || options instanceof URL) {
    let url;
    try { url = new URL(options); } catch { throw networkError(); }
    if (!['http:', 'https:', 'tcp:', 'tls:'].includes(url.protocol) || url.username || url.password || !isLoopbackHost(url.hostname)) throw networkError();
    options = { hostname: url.hostname };
  }
  if (typeof options === 'number') options = { host: typeof extra === 'string' ? extra : 'localhost' };
  if (!options || typeof options !== 'object' || options.path && !options.hostname && !options.host && !options.port) throw networkError();
  const merged = extra && typeof extra === 'object' && !(extra instanceof URL) ? { ...options, ...extra } : options;
  // HTTP prefers hostname while net.Socket prefers host. Validate both so a
  // conflicting option cannot pass this guard and select an external socket.
  const hosts = [merged.hostname, merged.host].filter(host => host !== undefined);
  if (hosts.some(host => !isLoopbackHost(host)) || merged.socketPath) throw networkError();
}
function installNetworkGuard() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const value = typeof input === 'string' || input instanceof URL ? input : input?.url;
    const url = new URL(value);
    if (url.protocol !== 'data:') assertNetworkDestination(url);
    return originalFetch(input, init);
  };
  for (const api of [http, https]) {
    for (const method of ['request', 'get']) {
      const original = api[method];
      api[method] = function (...args) { assertNetworkDestination(args[0], args[1]); return original.apply(this, args); };
    }
  }
  const socketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) { assertNetworkDestination(args[0], args[1]); return socketConnect.apply(this, args); };
  const tlsConnect = tls.connect;
  tls.connect = function (...args) { assertNetworkDestination(args[0], args[1]); return tlsConnect.apply(this, args); };
  syncBuiltinESMExports();
}

function safeRequestPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || /[\\\x00-\x20]/.test(raw) || /%(?:2f|5c|00)/i.test(raw)) return null;
  try {
    const decoded = decodeURIComponent(raw.split(/[?#]/)[0]);
    if (/[\x00-\x1f\\]/.test(decoded) || decoded.split('/').some(part => part === '.' || part === '..')) return null;
    return new URL(raw, 'http://127.0.0.1').pathname;
  } catch { return null; }
}
function allowedLocalRequest(product, raw, method) {
  let pathname = safeRequestPath(raw);
  if (!pathname || !['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(method)) return false;
  if (product === 'luxury' && pathname.startsWith('/luxury/')) pathname = pathname.slice('/luxury'.length);
  if (/^\/api\/(?:login|logout)$/.test(pathname)) return false;
  if (/^\/api\/(?:sesion|session)$/.test(pathname)) return method === 'GET';
  if (product === 'equipo') {
    if (pathname === '/api/inventario-bodega') return ['GET', 'PUT'].includes(method);
    if (/^\/api\/inventario-bodega\/(?:importar-archivo|ingresos-desde-equipo|restaurar)$/.test(pathname)) return method === 'POST';
    if (pathname === '/api/requerimientos-equipo/importar-eventos') return method === 'POST';
    if (/^\/api\/cuadros-equipo(?:\/|$)/.test(pathname)) return true;
    return ['GET', 'HEAD'].includes(method) && /^\/cuadros-equipo\/[^/]+\.(?:pdf|json|xlsx)$/i.test(pathname);
  }
  if (product !== 'luxury') return false;
  if (/^\/api\/(?:health|bootstrap|dashboard)$/.test(pathname)) return method === 'GET';
  if (/^\/api\/(?:rates|settings)$/.test(pathname)) return method === 'PUT';
  if (pathname === '/api/admin/database-backup') return ['GET', 'POST'].includes(method);
  if (/^\/api\/(?:quotes|clients|vehicles|drivers|itineraries|history)(?:\/[^/]+(?:\/(?:pdf|accept|itineraries))?)?$/.test(pathname)) return true;
  return false;
}
function constantTimeToken(received, expected) {
  if (typeof received !== 'string') return false;
  const actual = Buffer.from(received), wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}
function createLocalServer(handler, { product, token }) {
  let activeRequests = 0;
  const idleWaiters = new Set();
  const server = http.createServer(async (request, response) => {
    activeRequests += 1;
    const reject = (status, error) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error }));
    };
    try {
      if (!constantTimeToken(request.headers['x-live-desktop-token'], token)) return reject(403, 'Acceso local no autorizado.');
      if (!allowedLocalRequest(product, request.url, request.method)) return reject(404, 'Esta ruta no está disponible en la aplicación local.');
      if (product === 'luxury' && request.url.startsWith('/luxury/')) request.url = request.url.slice('/luxury'.length);
      try { await handler(request, response); }
      catch { if (!response.headersSent) reject(500, 'No se pudo completar la operación local.'); else response.destroy(); }
    } finally {
      activeRequests -= 1;
      if (!activeRequests) { for (const resolve of idleWaiters) resolve(); idleWaiters.clear(); }
    }
  });
  // HTTP sockets may close before their asynchronous handler finishes (for
  // example when a browser cancels fetch). A snapshot must wait for both.
  Object.defineProperty(server, 'waitForActiveRequests', { value: () => activeRequests
    ? new Promise(resolve => idleWaiters.add(resolve)) : Promise.resolve() });
  return server;
}

function createPdfBridge(channel, { timeoutMs = 90000 } = {}) {
  const pending = new Map();
  const rejectAll = () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Se cerró el motor local de PDF.')); }
    pending.clear();
  };
  channel.on('disconnect', rejectAll);
  channel.on('message', message => {
    if (message?.type !== 'print-pdf-result' || typeof message.id !== 'string') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    if (message.error) { entry.reject(new Error(String(message.error).slice(0, 1000))); return; }
    try {
      const raw = message.data?.type === 'Buffer' && Array.isArray(message.data.data) ? message.data.data : message.data;
      if (!(raw instanceof Uint8Array) && !Array.isArray(raw) && !(raw instanceof ArrayBuffer)) throw new Error('No se recibió el PDF local.');
      const length = raw.byteLength ?? raw.length;
      if (!length || length > MAX_PDF_BYTES) throw new Error('El PDF local está vacío o supera 100 MB.');
      const bytes = Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw);
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('El motor local no devolvió un PDF válido.');
      entry.resolve(bytes);
    } catch (error) { entry.reject(error); }
  });
  return function printPdf(html, options = {}) {
    if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html) > MAX_PDF_BYTES) return Promise.reject(new Error('El documento para imprimir está vacío o es demasiado grande.'));
    if (!channel.connected || typeof channel.send !== 'function') return Promise.reject(new Error('El motor local de PDF no está conectado.'));
    const picked = {};
    for (const key of ['documentSelector', 'pageSelector', 'missingMessage', 'sizeMessage', 'emptyMessage']) {
      if (typeof options[key] === 'string') picked[key] = options[key].slice(0, 1000);
    }
    for (const key of ['paperWidth', 'paperHeight']) {
      if (Number.isFinite(options[key]) && options[key] > 0 && options[key] <= 30) picked[key] = options[key];
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('La generación local del PDF excedió el tiempo permitido.')); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        channel.send({ type: 'print-pdf', id, html, options: picked }, error => {
          if (!error || !pending.has(id)) return;
          pending.delete(id); clearTimeout(timer); reject(new Error('No se pudo enviar el documento al motor local de PDF.'));
        });
      } catch { pending.delete(id); clearTimeout(timer); reject(new Error('No se pudo enviar el documento al motor local de PDF.')); }
    });
  };
}

async function startBackend() {
  const product = process.env.LIVE_DESKTOP_PRODUCT;
  const rawDirectory = process.env.LIVE_DESKTOP_DATA_DIR;
  const token = process.env.LIVE_DESKTOP_TOKEN;
  if (!['equipo', 'luxury'].includes(product) || typeof rawDirectory !== 'string' || !path.isAbsolute(rawDirectory)
    || typeof token !== 'string' || token.length < 32 || token.length > 256) throw new Error('Falta la configuración privada del servidor local.');
  const directory = path.resolve(rawDirectory);
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('El directorio de datos locales no es válido.');
  const required = product === 'equipo' ? ['inventario-bodega.json', 'equipment-catalog.json'] : ['luxury-travel.json'];
  for (const name of required) {
    const info = fs.lstatSync(path.join(directory, name));
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`El archivo local ${name} no es válido.`);
  }
  for (const name of Object.keys(process.env)) {
    if (/^(?:COTIZADOR_|LUXURY_|LIVE_AUTH_|WHATSAPP_|GOOGLE_|WAREHOUSE_|CHROME_PATH$|DATA_|COOKIE_|PORT$|HOST$|https?_proxy$|all_proxy$|no_proxy$)/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '0',
    COTIZADOR_DATA_DIR: directory, EQUIPMENT_PDF_DIR: path.join(directory, 'Cuadros de Equipo'),
    DISABLE_PDF_WARMUP: '1', COOKIE_SECURE: 'false', ALLOW_ROUTE_FALLBACK: 'false',
  });
  installNetworkGuard();
  globalThis.__liveDesktopCreateServer = handler => createLocalServer(handler, { product, token });
  globalThis.__liveDesktopPrintPdf = createPdfBridge(process);
  const backendRoot = path.resolve(__dirname, '../resources/backend');
  let instance;
  if (product === 'equipo') instance = require(path.join(backendRoot, 'server.js'));
  else {
    const { createApp } = await import(pathToFileURL(path.join(backendRoot, 'luxury/server.js')).href);
    instance = await createApp({ dataFile: path.join(directory, 'luxury-travel.json'),
      mirrorFile: path.join(directory, 'luxury-travel-recovery.json'), backupDirectory: path.join(directory, 'luxury-travel-backups') });
  }
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    // A forced exit is never a clean snapshot. Keep IPC alive during an
    // intentional shutdown so pending PDF replies and writes can finish.
    const timer = setTimeout(() => process.exit(1), 15000); timer.unref();
    instance.server.close(async error => {
      if (error) { clearTimeout(timer); process.exit(1); return; }
      try { await instance.server.waitForActiveRequests(); await instance.closeDatabase?.(); }
      catch { clearTimeout(timer); process.exit(1); return; }
      if (process.connected) {
        try {
          process.send({ type: 'closed', clean: true }, error => { clearTimeout(timer); process.exit(error ? 1 : 0); });
        } catch { clearTimeout(timer); process.exit(1); }
      } else { clearTimeout(timer); process.exit(0); }
    });
  };
  process.on('message', message => { if (message?.type === 'shutdown') close(); });
  process.once('disconnect', close);
  process.once('SIGTERM', close); process.once('SIGINT', close);
  await new Promise((resolve, reject) => { instance.server.once('error', reject); instance.server.listen(0, '127.0.0.1', resolve); });
  if (process.connected) process.send({ type: 'ready', port: instance.server.address().port });
  return instance;
}

if (require.main === module) startBackend().catch(error => {
  const message = String(error.message || 'No se pudo iniciar el servidor local.').slice(0, 1000);
  if (process.connected) process.send({ type: 'startup-error', error: message });
  console.error(message); process.exitCode = 1;
  process.disconnect?.();
});

module.exports = { NETWORK_ERROR, isLoopbackHost, assertNetworkDestination, installNetworkGuard,
  safeRequestPath, allowedLocalRequest, constantTimeToken, createLocalServer, createPdfBridge, startBackend };
