"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_EXPORT_BYTES = 200 * 1024 * 1024;
const MAX_EXPORT_FILES = 5000;
const SOURCE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

function failure(message, statusCode = 409) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function canExportEquipmentApplication(user) {
  return Boolean(user && user.active !== false && user.role === "administrador"
    && Array.isArray(user.permissions)
    && ["equipment.read", "warehouse.read"].every(permission => user.permissions.includes(permission)));
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function portableName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 240
    && !/[\\/:*?"<>|\x00-\x1f]/.test(name) && !/[ .]$/.test(name) && !name.startsWith(".")
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

// The caller runs this synchronous snapshot within its existing save queue.
// No directory is copied recursively, no original file is written, and every
// selected path is checked again before the attachment is returned.
function createEquipmentDesktopExport({ dataDir, equipmentPdfDir, catalog, now = new Date(), maxBytes = MAX_EXPORT_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_EXPORT_BYTES) throw failure("Límite de exportación no válido.", 400);
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog) || !catalog.services || !Array.isArray(catalog.groups)) {
    throw failure("No se pudo leer el catálogo actual. No se exportó otra fuente.", 503);
  }
  const observed = new Map();
  const absent = new Set();
  const encodedFiles = [];
  const names = new Set();
  let estimatedBytes = 256;

  function observe(target, type) {
    let stat;
    try { stat = fs.lstatSync(target); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw failure("No se pudo leer un archivo de los datos actuales.", 503);
    }
    if (stat.isSymbolicLink() || (type === "directory" ? !stat.isDirectory() : !stat.isFile())) {
      throw failure("La exportación no admite enlaces simbólicos ni rutas ajenas a los datos actuales.");
    }
    if (type === "file" && stat.nlink !== 1) throw failure("La exportación no admite archivos enlazados.");
    const previous = observed.get(target);
    if (previous && previous.signature !== fingerprint(stat)) throw failure("Los datos cambiaron durante la exportación. Vuelva a exportar.");
    observed.set(target, { signature: fingerprint(stat), type });
    return stat;
  }

  function root(directory, optional = false) {
    if (typeof directory !== "string" || !directory) throw failure("Falta el directorio de datos actuales.", 503);
    const target = path.resolve(directory);
    if (!observe(target, "directory")) {
      if (optional) { absent.add(target); return null; }
      throw failure("No existe el directorio de datos actuales.", 503);
    }
    // Resolve trusted deployment prefixes (for example macOS /var), while
    // refusing a symlink at the configured data directory itself.
    const canonical = fs.realpathSync(target);
    observe(canonical, "directory");
    return canonical;
  }

  function selectedFile(directory, relative, optional = false) {
    const parts = relative.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || /[\\\x00]/.test(part))) throw failure("Ruta de exportación no válida.");
    let target = directory;
    for (let index = 0; index < parts.length; index++) {
      target = path.join(target, parts[index]);
      const stat = observe(target, index === parts.length - 1 ? "file" : "directory");
      if (!stat) {
        absent.add(target);
        if (optional) return null;
        throw failure(`Falta el archivo actual ${relative}. No se exportó una copia anterior.`, 503);
      }
      if (index === parts.length - 1) return { target, stat };
    }
  }

  function checkBudget(relative, size) {
    const estimate = Math.ceil(size / 3) * 4 + Buffer.byteLength(JSON.stringify(relative)) + 130;
    if (encodedFiles.length >= MAX_EXPORT_FILES || size < 0 || !Number.isSafeInteger(size) || estimatedBytes + estimate > maxBytes) {
      throw failure("La exportación de datos actuales supera el límite de 200 MB o de archivos permitidos.", 413);
    }
    return estimate;
  }

  function addBytes(relative, bytes) {
    const folded = relative.toLowerCase();
    if (names.has(folded)) throw failure("Dos archivos actuales tienen nombres incompatibles entre Mac y Windows.");
    const estimate = checkBudget(relative, bytes.length);
    names.add(folded);
    encodedFiles.push({ path: relative, data: bytes.toString("base64"), sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
    estimatedBytes += estimate;
  }

  function readSelected(relative, selected) {
    checkBudget(relative, selected.stat.size);
    let descriptor;
    try {
      descriptor = fs.openSync(selected.target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const before = fs.fstatSync(descriptor);
      if (!before.isFile() || before.nlink !== 1 || fingerprint(before) !== fingerprint(selected.stat)) throw failure("Los datos cambiaron durante la exportación. Vuelva a exportar.");
      // Read at most the preflight size, even if another process grows a file.
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
        if (!count) throw failure("Un archivo cambió durante la exportación. Vuelva a exportar.");
        offset += count;
      }
      const extra = fs.readSync(descriptor, Buffer.alloc(1), 0, 1, offset);
      if (extra || fingerprint(fs.fstatSync(descriptor)) !== fingerprint(before)) throw failure("Un archivo cambió durante la exportación. Vuelva a exportar.");
      observe(selected.target, "file");
      return bytes;
    } catch (error) {
      if (error.statusCode) throw error;
      throw failure(`No se pudo leer de forma segura el archivo actual ${relative}.`, 503);
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }

  function jsonFile(directory, relative, defaultValue, validate) {
    const selected = selectedFile(directory, relative, defaultValue !== undefined);
    const bytes = selected ? readSelected(relative, selected) : Buffer.from(JSON.stringify(defaultValue));
    let value;
    try { value = JSON.parse(bytes.toString("utf8")); }
    catch { throw failure(`El archivo actual ${relative} no contiene datos válidos.`, 503); }
    if (!validate(value)) throw failure(`El archivo actual ${relative} está incompleto.`, 503);
    addBytes(relative, bytes);
    return value;
  }

  const storage = root(dataDir);
  jsonFile(storage, "inventario-bodega.json", undefined, value => {
    const state = value?.state || value;
    return state && Array.isArray(state.items) && state.items.length > 0;
  });
  addBytes("equipment-catalog.json", Buffer.from(JSON.stringify(catalog)));
  const overrides = jsonFile(storage, "catalogo-requerimiento-equipo.json", {
    version: 3, baseCatalogVersion: String(catalog.version || ""), savedAt: "", services: {}, groups: {}, imports: {}, removedServiceIds: [], retiredServices: {}
  }, value => value && typeof value === "object" && !Array.isArray(value) && value.services && typeof value.services === "object" && !Array.isArray(value.services));
  jsonFile(storage, ".equipment-private/eventos-y-extras.json", { version: 1, revision: 0, events: [], extras: [], transfers: [], audit: [] }, value => value?.version === 1 && Number.isSafeInteger(value.revision) && Array.isArray(value.events) && Array.isArray(value.extras) && Array.isArray(value.audit) && (value.transfers === undefined || Array.isArray(value.transfers)));

  const imports = overrides.imports || {};
  if (typeof imports !== "object" || Array.isArray(imports)) throw failure("Las fuentes del catálogo actual no son válidas.", 503);
  for (const id of Object.keys(imports).sort()) {
    const entry = imports[id];
    if (!SOURCE_ID.test(id) || !entry || !["xlsx", "pdf"].includes(entry.format) || (own(entry, "id") && entry.id !== id)) {
      throw failure("Una fuente del catálogo actual tiene un identificador no válido.", 503);
    }
    for (const extension of [entry.format, "json"]) {
      const relative = `fuentes-requerimiento-equipo/${id}.${extension}`;
      const bytes = readSelected(relative, selectedFile(storage, relative));
      if (extension === entry.format && entry.sha256 && crypto.createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw failure("El archivo de origen no coincide con el catálogo actual.", 503);
      addBytes(relative, bytes);
    }
  }

  const documents = root(equipmentPdfDir, true);
  if (documents) {
    for (const name of fs.readdirSync(documents).sort()) {
      // Source documents and equipment editables only. Ignore temporary files,
      // other JSON, unrelated archives and historical backup directories.
      if (name.startsWith(".")) continue;
      if (!/\.pdf$/i.test(name) && !/\.requerimiento-equipo\.json$/i.test(name)) continue;
      if (!portableName(name)) throw failure("Un documento tiene un nombre no compatible con la aplicación de escritorio.");
      const relative = `Cuadros de Equipo/${name}`;
      addBytes(relative, readSelected(relative, selectedFile(documents, name)));
    }
  }

  for (const [target, entry] of observed) {
    if (!observe(target, entry.type)) throw failure("Un archivo desapareció durante la exportación. Vuelva a exportar.");
  }
  for (const target of absent) {
    try { fs.lstatSync(target); }
    catch (error) { if (error.code === "ENOENT") continue; throw failure("No se pudo verificar la exportación actual.", 503); }
    throw failure("Los datos cambiaron durante la exportación. Vuelva a exportar.");
  }
  const exportedAt = new Date(now).toISOString();
  const body = JSON.stringify({ kind: "live-offline-data", version: 1, product: "equipo", exportedAt, files: encodedFiles });
  if (Buffer.byteLength(body) > maxBytes) throw failure("La exportación de datos actuales supera el límite de 200 MB.", 413);
  return { body, exportedAt, fileCount: encodedFiles.length };
}

module.exports = { createEquipmentDesktopExport, canExportEquipmentApplication, MAX_EXPORT_BYTES };
