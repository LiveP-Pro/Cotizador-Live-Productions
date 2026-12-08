'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const MAX_BYTES = 256 * 1024 * 1024;
const REQUIRED = {
  equipo: ['inventario-bodega.json', 'equipment-catalog.json'],
  luxury: ['luxury-travel.json'],
};
function allowedDataPath(product, name) {
  if (typeof name !== 'string' || name.length > 220 || name.includes('\\') || /[\x00-\x1f<>:"|?*]/.test(name)) return false;
  const parts = name.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))) return false;
  if (product === 'luxury') return name === 'luxury-travel.json';
  if (product !== 'equipo') return false;
  return [...REQUIRED.equipo, 'catalogo-requerimiento-equipo.json', '.equipment-private/eventos-y-extras.json'].includes(name)
    || /^fuentes-requerimiento-equipo\/[^/]+\.(?:pdf|xlsx|json)$/i.test(name)
    || /^Cuadros de Equipo\/[^/]+\.(?:pdf|json|xlsx)$/i.test(name);
}
function validateBundle(input, product) {
  const bundle = typeof input === 'string' || Buffer.isBuffer(input) ? JSON.parse(input.toString()) : input;
  if (!bundle || bundle.kind !== 'live-offline-data' || bundle.version !== 1 || bundle.product !== product
      || !Array.isArray(bundle.files) || !bundle.files.length || bundle.files.length > 10000 || !Number.isFinite(Date.parse(bundle.exportedAt))) {
    throw new Error('El archivo no corresponde a un respaldo válido de esta aplicación.');
  }
  let size = 0; const seen = new Set(); const files = [];
  for (const entry of bundle.files) {
    if (!allowedDataPath(product, entry.path) || seen.has(entry.path.toLowerCase()) || typeof entry.data !== 'string'
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.data) || entry.data.length % 4 || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('El respaldo contiene un archivo inválido o duplicado.');
    seen.add(entry.path.toLowerCase());
    const data = Buffer.from(entry.data, 'base64'); size += data.length;
    if (size > MAX_BYTES || crypto.createHash('sha256').update(data).digest('hex') !== entry.sha256) throw new Error('El respaldo está incompleto, alterado o supera el tamaño permitido.');
    if (/\.json$/i.test(entry.path)) JSON.parse(data.toString('utf8'));
    if (/\.pdf$/i.test(entry.path) && data.subarray(0, 5).toString() !== '%PDF-') throw new Error('Un PDF del respaldo está dañado.');
    if (/\.xlsx$/i.test(entry.path) && data.subarray(0, 2).toString() !== 'PK') throw new Error('Un libro del respaldo está dañado.');
    files.push({ path: entry.path, data });
  }
  const required = REQUIRED[product];
  for (const name of required) if (!seen.has(name)) throw new Error(`Falta ${name} en el respaldo. Use el archivo inicial preparado para esta aplicación.`);
  const read = name => JSON.parse(files.find(file => file.path === name).data.toString());
  if (product === 'equipo') {
    const raw = read('inventario-bodega.json');
    if (!Array.isArray((raw.state || raw).items) || !(raw.state || raw).items.length) throw new Error('El inventario inicial no tiene el formato esperado.');
    const catalog = read('equipment-catalog.json');
    if (!catalog || !catalog.services || typeof catalog.services !== 'object' || Array.isArray(catalog.services) || !Array.isArray(catalog.groups)) throw new Error('El catálogo inicial no tiene el formato esperado.');
  } else {
    const db = read('luxury-travel.json');
    if (!db.settings || typeof db.settings !== 'object' || Array.isArray(db.settings) || !db.rates || typeof db.rates !== 'object' || Array.isArray(db.rates)) throw new Error('Faltan las tarifas o configuración actuales de Luxury.');
    if (db.schemaVersion !== 13) throw new Error('La copia Luxury no corresponde a la versión actual de los datos.');
    if (!Array.isArray(db.users) || db.users.length || Object.hasOwn(db, 'sessions')) throw new Error('El respaldo de esta aplicación no debe contener cuentas ni sesiones.');
    for (const name of ['clients', 'drivers', 'vehicles', 'quotes', 'itineraries', 'history']) if (!Array.isArray(db[name])) throw new Error('La copia Luxury está incompleta.');
  }
  return { product, exportedAt: bundle.exportedAt, files };
}
async function importInitialBundle(filePath, dataDir, product) {
  const info = await fs.lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES * 1.5) throw new Error('El respaldo no es un archivo válido o es demasiado grande.');
  const bundle = validateBundle(await fs.readFile(filePath), product);
  try { await fs.lstat(dataDir); throw new Error('Ya existen datos locales. La importación inicial no puede reemplazarlos.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.mkdir(path.dirname(dataDir), { recursive: true });
  const temporary = await fs.mkdtemp(path.join(path.dirname(dataDir), '.importar-'));
  await fs.chmod(temporary, 0o700);
  try {
    for (const file of bundle.files) {
      const target = path.join(temporary, ...file.path.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, file.data, { flag: 'wx', mode: 0o600 });
    }
    await fs.writeFile(path.join(temporary, 'desktop-data.json'), JSON.stringify({ product, version: 1, importedAt: new Date().toISOString(), exportedAt: bundle.exportedAt }), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, dataDir);
  } catch (error) { await fs.rm(temporary, { recursive: true, force: true }); throw error; }
  return { count: bundle.files.length, exportedAt: bundle.exportedAt };
}
async function inspectData(dataDir, product) {
  try {
    const directory = await fs.lstat(dataDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('El almacenamiento local no es un directorio válido.');
    for (const name of REQUIRED[product]) {
      const stat = await fs.lstat(path.join(dataDir, name));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`El archivo local ${name} no es válido.`);
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' && !(await fs.lstat(dataDir).then(() => true, () => false))) return false;
    throw new Error('Los datos locales están incompletos. Se conservaron para recuperación; no se cargó un inventario vacío. ' + error.message);
  }
}
async function exportBundle(dataDir, product) {
  const files = []; let total = 0;
  async function visit(relative = '') {
    for (const item of await fs.readdir(path.join(dataDir, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${item.name}` : item.name;
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (product === 'equipo' && ['.equipment-private', 'fuentes-requerimiento-equipo', 'Cuadros de Equipo'].includes(name)) await visit(name);
      } else if (item.isFile() && allowedDataPath(product, name)) {
        const data = await fs.readFile(path.join(dataDir, name)); total += data.length;
        if (total > MAX_BYTES) throw new Error('El respaldo supera 256 MB.');
        files.push({ path: name, data: data.toString('base64'), sha256: crypto.createHash('sha256').update(data).digest('hex') });
      }
    }
  }
  await visit();
  const bundle = { kind: 'live-offline-data', version: 1, product, exportedAt: new Date().toISOString(), files };
  validateBundle(bundle, product);
  return Buffer.from(JSON.stringify(bundle));
}
module.exports = { REQUIRED, MAX_BYTES, allowedDataPath, validateBundle, inspectData, importInitialBundle, exportBundle };
