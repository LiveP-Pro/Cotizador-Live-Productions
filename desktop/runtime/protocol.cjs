'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { ORIGIN, classifyRequest } = require('./policy.cjs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.pdf': 'application/pdf' };
const jsonError = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
function createHandler({ appRoot, product, manifest, fetchBackend, dataDir, readFile = fs.readFile }) {
  return async function handle(request) {
    const route = classifyRequest(request.url, request.method, product, manifest);
    if (route.kind === 'deny') return jsonError(403, 'Esta dirección no pertenece a los módulos de esta aplicación.');
    if (route.kind === 'asset') {
      try {
        const full = path.resolve(appRoot, route.relativePath);
        const root = path.resolve(appRoot, 'resources/ui') + path.sep;
        if (!full.startsWith(root)) return jsonError(403, 'Ruta no permitida.');
        let bytes;
        if (product.id === 'equipo' && new URL(request.url).pathname === '/equipment-catalog.js') {
          if (!dataDir) throw new Error('Falta el catálogo local privado.');
          const catalog = JSON.parse(await readFile(path.join(dataDir, 'equipment-catalog.json'), 'utf8'));
          bytes = Buffer.from('window.requerimientoEquipoCatalog = ' + JSON.stringify(catalog) + ';\n');
        } else bytes = await readFile(full);
        return new Response(request.method === 'HEAD' ? null : bytes, { headers: {
          'Content-Type': TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          ...(full.endsWith('.html') ? { 'Content-Security-Policy': "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' blob:; object-src 'self' blob:; base-uri 'self'; form-action 'self'" } : {})
        } });
      } catch { return jsonError(500, 'Falta un archivo del programa. Vuelva a instalar la aplicación.'); }
    }
    try {
      const response = await fetchBackend(request, { bypassCustomProtocolHandlers: true, credentials: 'include', redirect: 'manual' });
      const location = response.headers.get('location');
      if (location && new URL(location, request.url).origin !== ORIGIN) return jsonError(502, 'El servidor redirigió fuera del servicio permitido.');
      return response;
    } catch {
      return jsonError(503, 'No se pudo abrir el almacenamiento local. Cierre y vuelva a abrir la aplicación.');
    }
  };
}
module.exports = { createHandler };
