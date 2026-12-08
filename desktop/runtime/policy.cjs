'use strict';

const ORIGIN = 'https://liveproductionsgt.com';
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
function productId(product) { return typeof product === 'string' ? product : product?.id; }
function allowedApiPath(product, pathname) {
  if (/^\/api\/(?:login|logout|sesion|session)$/.test(pathname)) return true;
  if (productId(product) === 'equipo') return /^\/api\/(?:inventario-bodega|cuadros-equipo)(?:\/|$)/.test(pathname)
    || pathname === '/api/requerimientos-equipo/importar-eventos'
    || /^\/cuadros-equipo\/[^/]+\.(?:pdf|json|xlsx)$/i.test(pathname);
  return productId(product) === 'luxury' && /^\/luxury\/api\//.test(pathname);
}
function classifyRequest(rawUrl, method, product, manifest) {
  try {
    const url = new URL(rawUrl);
    if (url.origin !== ORIGIN || url.username || url.password || !METHODS.has(method)) return { kind: 'deny' };
    // Reject encoded separators/dot segments before URL normalization can hide them.
    const originalPath = String(rawUrl).slice(String(rawUrl).indexOf('://') + 3).replace(/^[^/]+/, '').split(/[?#]/)[0];
    if (/%(?:2f|5c|00)/i.test(originalPath) || originalPath.includes('\\')) return { kind: 'deny' };
    const decoded = decodeURIComponent(originalPath);
    if (decoded.split('/').some(part => part === '.' || part === '..') || /[\x00-\x1f]/.test(decoded)) return { kind: 'deny' };
    const entry = manifest?.files?.[url.pathname];
    if (entry && ['GET', 'HEAD'].includes(method)) {
      if (typeof entry !== 'string' || !entry.startsWith('resources/ui/') || entry.includes('\\') || entry.split('/').some(p => !p || p === '.' || p === '..')) return { kind: 'deny' };
      return { kind: 'asset', relativePath: entry };
    }
    return allowedApiPath(product, url.pathname) ? { kind: 'remote' } : { kind: 'deny' };
  } catch { return { kind: 'deny' }; }
}
function safeFileName(value) {
  if (typeof value !== 'string' || !value || value.length > 180 || /[\x00-\x1f<>:"/\\|?*]/.test(value)
    || /[. ]$/.test(value) || value === '.' || value === '..' || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)) {
    throw new Error('El nombre del archivo no es válido para Mac y Windows.');
  }
  return value;
}
function safeExternalUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.origin !== ORIGIN; }
  catch { return false; }
}
function isAppPage(value, product) {
  try {
    const url = new URL(value);
    if (url.origin !== ORIGIN || url.username || url.password) return false;
    return productId(product) === 'equipo' ? ['/', '/index.html'].includes(url.pathname)
      : productId(product) === 'luxury' && ['/luxury/', '/luxury/index.html'].includes(url.pathname);
  } catch { return false; }
}
module.exports = { ORIGIN, allowedApiPath, classifyRequest, safeFileName, safeExternalUrl, isAppPage };
