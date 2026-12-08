'use strict';
// Run locally against exports supplied for this transfer. This script never
// connects to a service and never writes credentials into the source tree.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateBundle, MAX_BYTES } = require('../runtime/data.cjs');
const SOURCE_ROOT = path.resolve(__dirname, '../..');
const OUTPUT_NAMES = Object.freeze({ equipo: 'Datos-iniciales-Equipo.liveequipo', luxury: 'Datos-iniciales-Luxury.liveluxury' });
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function fileEntry(name, data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
  return { path: name, data: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
function bundle(product, exportedAt, files) {
  const value = { kind: 'live-offline-data', version: 1, product, exportedAt, files };
  validateBundle(value, product);
  return Buffer.from(JSON.stringify(value));
}
async function readInput(file) {
  if (typeof file !== 'string' || !file) throw new Error('Indique ambos archivos de origen actuales.');
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES * 1.5) throw new Error('El archivo de origen no es válido o es demasiado grande.');
  return fs.readFile(file);
}
async function privateOutputDirectory(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Indique --output con una carpeta privada nueva fuera del código fuente.');
  const resolved = path.resolve(raw);
  const parent = await fs.realpath(path.dirname(resolved));
  const target = path.join(parent, path.basename(resolved));
  const sourceRoot = await fs.realpath(SOURCE_ROOT);
  const relative = path.relative(sourceRoot, target);
  if (!relative || !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) {
    throw new Error('La carpeta de salida debe estar fuera del código fuente.');
  }
  try { await fs.lstat(target); throw new Error('La carpeta de salida ya existe. Use una carpeta privada nueva para no sobrescribir datos.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return target;
}

// Only saved links to documents that are actually included in this transfer
// are rebased. Notes, map links, names, quantities and document bytes stay intact.
function localizeEquipmentLinks(value, includedFiles) {
  let changed = false;
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    for (const [key, child] of Object.entries(node)) {
      if (typeof child === 'string' && /^(?:source|absolute)?(?:Pdf|Json)Url$/i.test(key)) {
        let url;
        try { url = new URL(child); } catch { continue; }
        if (!['https:', 'http:'].includes(url.protocol) || !['liveproductionsgt.com', 'www.liveproductionsgt.com'].includes(url.hostname)
          || url.username || url.password || !url.pathname.startsWith('/cuadros-equipo/')) continue;
        let name;
        try { name = decodeURIComponent(url.pathname.slice('/cuadros-equipo/'.length)); } catch { continue; }
        if (!name || /[/\\]/.test(name) || !includedFiles.has(`Cuadros de Equipo/${name}`)) continue;
        node[key] = key.toLowerCase().startsWith('absolute') ? `http://localhost${url.pathname}${url.search}${url.hash}` : `${url.pathname}${url.search}${url.hash}`;
        changed = true;
      } else if (child && typeof child === 'object') visit(child);
    }
  }
  visit(value);
  return changed;
}

async function preparePrivateData({ equipoInput, luxuryInput, output }) {
  const target = await privateOutputDirectory(output);
  const [equipoBytes, luxuryBytes] = await Promise.all([readInput(equipoInput), readInput(luxuryInput)]);
  const rawEquipo = JSON.parse(equipoBytes.toString());
  const currentEquipo = validateBundle(rawEquipo, 'equipo', { requireAccounts: false });
  if (currentEquipo.files.some(file => ['cotizador-auth.json', 'usuarios-live.json'].includes(file.path))) {
    throw new Error('Use la exportación web de Equipo sin cuentas, no un respaldo local con credenciales existentes.');
  }
  const luxury = JSON.parse(luxuryBytes.toString());
  if (!luxury || Array.isArray(luxury) || luxury.schemaVersion !== 13) throw new Error('Luxury requiere la exportación actual de base de datos, versión 13.');
  for (const name of ['clients', 'drivers', 'vehicles', 'quotes', 'itineraries', 'history']) {
    if (!Array.isArray(luxury[name])) throw new Error(`La exportación Luxury está incompleta: ${name}.`);
  }
  for (const name of ['rates', 'settings']) {
    if (!luxury[name] || typeof luxury[name] !== 'object' || Array.isArray(luxury[name])) throw new Error(`La exportación Luxury está incompleta: ${name}.`);
  }
  const includedFiles = new Set(currentEquipo.files.map(file => file.path));
  const equipoFiles = currentEquipo.files.map(file => {
    if (!file.path.endsWith('.json')) return fileEntry(file.path, file.data);
    const value = JSON.parse(file.data.toString());
    return fileEntry(file.path, localizeEquipmentLinks(value, includedFiles) ? value : file.data);
  });
  const equipoBundle = bundle('equipo', currentEquipo.exportedAt, equipoFiles);
  const business = { ...luxury, users: [] };
  delete business.sessions;
  const luxuryBundle = bundle('luxury', new Date().toISOString(), [fileEntry('luxury-travel.json', business)]);
  const files = [[OUTPUT_NAMES.equipo, equipoBundle], [OUTPUT_NAMES.luxury, luxuryBundle]];
  let created = false;
  try {
    // Validate both complete packages before creating an exclusive destination.
    await fs.mkdir(target, { mode: 0o700 }); created = true;
    for (const [name, data] of files) await fs.writeFile(path.join(target, name), data, { flag: 'wx', mode: 0o600 });
    return { output: target, files: files.map(([name]) => name), equipoFileCount: equipoFiles.length, luxuryFileCount: 1 };
  } catch (error) {
    if (created) await fs.rm(target, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function parseArguments(args) {
  const names = { '--equipo-input': 'equipoInput', '--luxury-input': 'luxuryInput', '--output': 'output' };
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = names[args[i]];
    if (!key || own(options, key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Uso: node prepare-private-data.cjs --equipo-input archivo --luxury-input archivo --output carpeta-privada-nueva');
    options[key] = args[i + 1];
  }
  if (Object.keys(options).length !== 3) throw new Error('Indique --equipo-input, --luxury-input y --output.');
  return options;
}
if (require.main === module) Promise.resolve().then(() => preparePrivateData(parseArguments(process.argv.slice(2))))
  .then(result => console.log(`Preparación privada completada: ${result.files.length} archivos en ${result.output}. Sin cuentas ni contraseñas.`))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { preparePrivateData, parseArguments, localizeEquipmentLinks, OUTPUT_NAMES };
