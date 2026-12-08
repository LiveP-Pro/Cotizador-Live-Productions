'use strict';

// These transformations apply only to the packaged desktop copy. The original
// web server and its operational data are never edited or used as build input.
const EQUIPO_FILES = [
  'server.js', 'desktop-export.cjs', 'equipment-document-audit.js', 'equipment-draft-logistics.js',
  'equipment-event-import.cjs', 'equipment-event-store.cjs', 'equipment-handoffs.js',
  'equipment-identity.js', 'equipment-import-identity.js', 'equipment-location.js',
  'equipment-pdf-ocr.cjs', 'equipment-plan-response.cjs', 'equipment-reporting.cjs',
  'equipment-route-bundles.cjs', 'equipment-route-policy.cjs', 'equipment-service-export.cjs',
  'equipment-service-import-plan.cjs', 'equipment-service-import.cjs',
  'equipment-transfer-presentation.js', 'equipment-transfer-priority.cjs',
  'live-access.js', 'live-users.cjs', 'live-warehouse-access.cjs',
  'warehouse-import.cjs', 'warehouse-ledger.cjs', 'warehouse-xlsx-normalize.cjs',
];
const LUXURY_FILES = [
  'luxury/package.json', 'luxury/server.js', 'luxury/lib/auth.js', 'luxury/lib/db.js',
  'luxury/lib/pdf.js', 'luxury/lib/pricing.js', 'luxury/lib/routes.js',
];
const BACKEND_FILES = Object.freeze({
  equipo: Object.freeze(EQUIPO_FILES), luxury: Object.freeze(LUXURY_FILES),
});

function replaceOnce(source, before, after, label) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + before.length) !== -1) {
    throw new Error(`No se pudo adaptar el servidor local: ${label}. Revise la versión de origen.`);
  }
  return source.slice(0, start) + after + source.slice(start + before.length);
}
function replaceBetween(source, first, next, replacement, label) {
  const start = source.indexOf(first), end = source.indexOf(next, start + first.length);
  if (start < 0 || end <= start || source.indexOf(first, start + first.length) !== -1) {
    throw new Error(`No se pudo adaptar el servidor local: ${label}. Revise la versión de origen.`);
  }
  return source.slice(0, start) + replacement + source.slice(end);
}

function transformEquipo(source) {
  source = replaceOnce(source,
    'if (!state || !Array.isArray(state.items) || state.items.length === 0) {',
    'if (!state || !Array.isArray(state.items) || (state.items.length === 0 && process.env.LIVE_DESKTOP_ALLOW_EMPTY_INVENTORY !== "1")) {',
    'inventario vacío explícito');
  source = replaceBetween(source, 'function ensureWarehouseInventoryStorage() {', '\nasync function writeWarehouseInventoryFile(',
    `function ensureWarehouseInventoryStorage() {
  if (!fs.existsSync(warehouseInventoryPath)) throw new Error("Importe el inventario local antes de iniciar Equipo. No se cargó una fuente histórica.");
  readWarehouseInventory();
}
`, 'sin inventario de demostración');
  source = replaceBetween(source, 'const authConfigPath = path.join(dataDir, "cotizador-auth.json");', '\nconst db = new DatabaseSync(dbPath);',
    'const localPrincipal = Object.freeze({ id: "desktop-local", username: "Aplicación local", displayName: "Aplicación local", role: "administrador", active: true, sessionVersion: 1, permissions: require("./live-users.cjs").ALL_PERMISSION_IDS.filter(permission => /^(equipment|warehouse)\\./.test(permission)) });\n', 'operación local sin cuentas');
  source = replaceBetween(source, 'function signSession(payload) {', '\nfunction authenticatedUser(', '', 'sin sesiones con contraseña');
  source = replaceBetween(source, 'function authenticatedPrincipal(request) {', '\nfunction liveSessionResponse(',
    'function authenticatedPrincipal() { return localPrincipal; }\n', 'principal local de aplicación');
  source = replaceBetween(source, 'function sessionCookie(request, token) {', '\nfunction requireAuth(', '', 'sin cookies de acceso');
  source = replaceBetween(source, '    if (request.method === "POST" && url.pathname === "/api/login") {',
    '\n    if (request.method === "GET" && url.pathname === "/api/inventario-bodega") {', '', 'sin inicio de sesión local');
  source = replaceBetween(source, 'async function generatePdf(html, pdfPath, options = {}) {', '\nfor (const signal of ["SIGINT", "SIGTERM"]) {',
    `async function generatePdf(html, pdfPath, options = {}) {
  const bytes = await globalThis.__liveDesktopPrintPdf(String(html), options);
  const temporary = pdfPath + ".tmp-" + crypto.randomUUID();
  try {
    await fsp.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await fsp.rename(temporary, pdfPath);
  } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); }
}
`, 'impresión integrada');
  source = replaceBetween(source, 'for (const signal of ["SIGINT", "SIGTERM"]) {', '\nfunction rowToRecord(', '', 'cierre supervisado');
  source = replaceBetween(source, 'function currentEquipmentBaseCatalog() {', '\nfunction currentEquipmentImportCatalog(',
    'function currentEquipmentBaseCatalog() {\n  return JSON.parse(fs.readFileSync(path.join(dataDir, "equipment-catalog.json"), "utf8"));\n}\n',
    'catálogo actual local');
  const marker = '\nconst server = http.createServer(handleRequest);';
  const start = source.indexOf(marker);
  if (start < 0 || source.indexOf(marker, start + marker.length) !== -1) throw new Error('No se encontró el arranque del servidor Equipo.');
  return source.slice(0, start) + `
const server = globalThis.__liveDesktopCreateServer(handleRequest);
module.exports = { server, closeDatabase: () => db.close() };
`;
}

function transformBackend(relativePath, content, productId) {
  if (!BACKEND_FILES[productId]?.includes(relativePath)) throw new Error(`Archivo backend no permitido para ${productId}: ${relativePath}`);
  // Windows checkouts may use CRLF; all transformation markers use LF.
  let source = (Buffer.isBuffer(content) ? content.toString('utf8') : String(content)).replace(/\r\n/g, '\n');
  if (relativePath === 'server.js') source = transformEquipo(source);
  if (relativePath === 'equipment-pdf-ocr.cjs') {
    source = '"use strict";\nmodule.exports = { readPage: require("../../runtime/ocr.cjs").readPage };\n';
  }
  if (relativePath === 'luxury/server.js') {
    source = replaceOnce(source, '  await loadDotEnv();', '  // Desktop configuration is supplied by its local supervisor; never load .env.', 'configuración Luxury');
    source = replaceOnce(source,
      '  const server = createHttpServer(async (req, res) => {',
      '  const server = globalThis.__liveDesktopCreateServer(async (req, res) => {', 'router Luxury local');
    source = replaceOnce(source, 'import LiveAuth from "./lib/live-auth.cjs";', '', 'sin puente de cuentas web');
    source = replaceOnce(source,
      '  const liveAuth = LiveAuth.createLiveAuthBridge({ directory: options.liveAuthDataDir || process.env.LIVE_AUTH_DATA_DIR || "" });',
      '  const localPrincipal = Object.freeze({ id: "desktop-local", name: "Aplicación local", role: "administrador", active: true });\n  const liveAuth = { enabled: false, resolveActor: id => id === localPrincipal.id ? localPrincipal : null };', 'principal local Luxury');
    source = replaceBetween(source, '  const production = String(process.env.NODE_ENV || "").toLowerCase() === "production";', '\n  async function apiHandler(',
      '  function getSession() { return { user: localPrincipal }; }\n', 'sin cuentas ni sesiones Luxury');
    source = replaceBetween(source, '    if (pathname === "/api/login" && req.method === "POST") {', '\n    const session = getSession(req);', '', 'sin login Luxury');
    source = replaceBetween(source, '    if (pathname === "/api/logout" && req.method === "POST") {', '\n    if (pathname === "/api/session"', '', 'sin logout Luxury');
    source = replaceOnce(source, '      sessions.clear();', '', 'sin sesiones al importar');
    source = replaceBetween(source, '      json(\n        res,\n        200,\n        { ok: true, counts, message: "Respaldo importado. Inicie sesión nuevamente." },', '\n      return;',
      '      json(res, 200, { ok: true, counts, message: "Respaldo local importado." });', 'importación sin acceso');
  }
  if (relativePath === 'luxury/lib/db.js') {
    source = replaceBetween(source, '  const administrator = value.users.find(', '\n  return cloneJson(value);',
      '  if (value.users.length || Object.prototype.hasOwnProperty.call(value, "sessions")) throw new Error("El respaldo local no debe incluir usuarios ni sesiones.");', 'datos Luxury sin cuentas');
    source = replaceOnce(source, 'function validateSnapshot(value) {',
      'function validateSnapshot(value) {\n  if (value?.schemaVersion !== 13) throw new Error("Importe una exportación actual de Luxury Travel (versión 13). No se aplicaron migraciones ni datos históricos.");',
      'solo datos actuales Luxury');
    source = replaceBetween(source, 'function luxuryVehicles(adminId, createdAt) {', '\nfunction seedDatabase()',
      'function luxuryVehicles() { throw new Error("La aplicación local no crea vehículos predeterminados."); }\n', 'sin vehículos predeterminados');
    source = replaceBetween(source, 'function seedDatabase() {', '\nexport class JsonDatabase',
      'function seedDatabase() { throw new Error("Importe los datos locales de Luxury antes de iniciar. No se crearon datos de demostración."); }\n', 'sin datos ni contraseña de demostración');
  }
  if (relativePath === 'luxury/lib/routes.js') {
    source = 'export async function calculateRoute() { const error = new Error("Esta aplicación funciona sin internet. Ingrese kilómetros y minutos manualmente."); error.statusCode = 409; throw error; }\n';
  }
  return Buffer.from(source, 'utf8');
}

module.exports = { BACKEND_FILES, transformBackend };
