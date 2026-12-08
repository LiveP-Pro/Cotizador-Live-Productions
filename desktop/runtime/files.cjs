'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { safeFileName } = require('./policy.cjs');
const LIMIT = 100 * 1024 * 1024;
function validateFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 10) throw new Error('Seleccione entre 1 y 10 archivos para guardar.');
  const names = new Set(); let total = 0;
  return files.map(file => {
    const name = safeFileName(file?.name);
    const key = name.normalize('NFC').toLocaleLowerCase('en-US');
    if (names.has(key)) throw new Error('Hay nombres de archivo repetidos.');
    names.add(key);
    if (!(file.bytes instanceof Uint8Array) && !(file.bytes instanceof ArrayBuffer)) throw new Error('El archivo no contiene datos válidos.');
    const data = Buffer.from(file.bytes instanceof ArrayBuffer ? new Uint8Array(file.bytes) : file.bytes);
    total += data.length;
    if (!data.length || total > LIMIT) throw new Error('Los archivos están vacíos o superan el límite de 100 MB.');
    const ext = path.extname(name).toLowerCase();
    if (ext === '.pdf') { if (data.subarray(0, 5).toString() !== '%PDF-') throw new Error('El servidor no entregó un PDF válido.'); }
    else if (ext === '.json') { try { JSON.parse(data.toString('utf8')); } catch { throw new Error('El archivo editable no contiene JSON válido.'); } }
    else if (ext === '.xlsx') { if (!data.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) throw new Error('El archivo Excel no es válido.'); }
    else throw new Error('Solo se admiten archivos PDF, JSON y XLSX.');
    return { name, data };
  });
}
async function writeFilesAtomically(directory, files, { overwrite = false, fs: io = fs } = {}) {
  // Accept only the already validated in-memory bytes; validate again at this boundary.
  const validated = validateFiles(files.map(f => ({ name: f.name, bytes: f.data || f.bytes })));
  const dir = await io.lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Seleccione una carpeta real, no un acceso directo.');
  const existing = [];
  for (const file of validated) {
    try {
      const info = await io.lstat(path.join(directory, file.name));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('El destino contiene un enlace o un archivo incompatible.');
      if (!overwrite) { const error = new Error('Ya existen archivos con esos nombres.'); error.code = 'EEXIST'; throw error; }
      existing.push(file.name);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const temp = await io.mkdtemp(path.join(directory, '.live-guardar-'));
  const moved = [], written = [];
  async function installExclusive(source, destination) {
    try { await io.link(source, destination); return await io.lstat(source); }
    catch (error) {
      // USB drives and some network shares do not support hard links.
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error.code)) throw error;
      await io.copyFile(source, destination, constants.COPYFILE_EXCL);
      return await io.lstat(destination);
    }
  }
  let preserve = false;
  try {
    for (let index = 0; index < validated.length; index++) await io.writeFile(path.join(temp, `new-${index}`), validated[index].data, { flag: 'wx', mode: 0o600 });
    for (const name of existing) {
      const info = await io.lstat(path.join(directory, name));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('El archivo de destino cambió. Intente de nuevo.');
      await io.rename(path.join(directory, name), path.join(temp, `old-${validated.findIndex(f => f.name === name)}`));
      moved.push(name);
    }
    for (let index = 0; index < validated.length; index++) {
      // link is exclusive: a concurrently created file is never silently replaced.
      const identity = await installExclusive(path.join(temp, `new-${index}`), path.join(directory, validated[index].name));
      written.push({ name: validated[index].name, identity });
    }
    return validated.map(f => f.name);
  } catch (error) {
    for (const { name, identity } of written.reverse()) {
      try {
        const destination = path.join(directory, name);
        const current = await io.lstat(destination);
        if (current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) { preserve = true; continue; }
        await io.unlink(destination);
      } catch (recoveryError) { if (recoveryError.code !== 'ENOENT') preserve = true; }
    }
    for (const name of moved.reverse()) {
      try { await installExclusive(path.join(temp, `old-${validated.findIndex(f => f.name === name)}`), path.join(directory, name)); }
      catch { preserve = true; }
    }
    if (preserve) throw new Error(`No se pudo completar el guardado. Las copias de recuperación están en ${temp}.`);
    throw error;
  } finally {
    if (!preserve) await io.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
module.exports = { validateFiles, writeFilesAtomically };
