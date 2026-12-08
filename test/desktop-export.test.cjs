"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const LiveAccess = require("../live-access.js");
const { createEquipmentDesktopExport, canExportEquipmentApplication, MAX_EXPORT_BYTES } = require("../desktop-export.cjs");
const exportPath = "/api/cuadros-equipo/exportar-aplicacion";
const admin = { id: "synthetic-admin", role: "administrador", active: true, permissions: ["equipment.read", "warehouse.read"] };
const sourceId = "00000000-0000-4000-8000-000000000001";

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-current-export-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, "current"), equipmentPdfDir = path.join(directory, "documents");
  fs.mkdirSync(dataDir); fs.mkdirSync(equipmentPdfDir);
  const catalog = { version: "synthetic-current", services: { test: { name: "Synthetic current service", mainSections: [{ title: "Synthetic", items: [{ description: "Synthetic zero line", quantity: 0 }] }] } }, groups: [] };
  function write(relative, value, base = dataDir) {
    const target = path.join(base, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.isBuffer(value) || typeof value === "string" ? value : JSON.stringify(value));
    return target;
  }
  const inventory = { savedAt: "2026-12-08T12:00:00Z", state: { version: 4, datasetId: "synthetic-current", items: [{ id: "synthetic-zero", name: "Synthetic zero", quantity: 0 }, { id: "synthetic-unit", name: "Synthetic unit", quantity: 3 }], movements: [] } };
  write("inventario-bodega.json", inventory);
  return { directory, dataDir, equipmentPdfDir, catalog, inventory, write, options: { dataDir, equipmentPdfDir, catalog, now: "2026-12-08T12:00:00Z" } };
}
function decode(result) {
  const packet = JSON.parse(result.body);
  return { packet, files: Object.fromEntries(packet.files.map(entry => [entry.path, Buffer.from(entry.data, "base64")])) };
}
function sourceFunction(name) {
  const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0);
  const end = source.indexOf("\n}", start);
  return source.slice(start, end + 2);
}

test("current export preserves exact business data and zero rows, hashes each file and excludes secrets/backups", t => {
  const f = fixture(t), source = Buffer.from("synthetic current workbook bytes");
  f.write("catalogo-requerimiento-equipo.json", { version: 3, baseCatalogVersion: f.catalog.version, services: {}, groups: {}, imports: { [sourceId]: { id: sourceId, format: "xlsx", sha256: crypto.createHash("sha256").update(source).digest("hex") } } });
  const events = { version: 1, revision: 5, events: [], extras: [], transfers: [], audit: [] };
  f.write(".equipment-private/eventos-y-extras.json", events);
  f.write(`fuentes-requerimiento-equipo/${sourceId}.xlsx`, source);
  f.write(`fuentes-requerimiento-equipo/${sourceId}.json`, { format: "xlsx", verified: true });
  f.write("Current equipment.pdf", "%PDF-synthetic", f.equipmentPdfDir);
  f.write("Current equipment.requerimiento-equipo.json", { event: { id: "synthetic-event" } }, f.equipmentPdfDir);
  const secret = "SYNTHETIC_EXCLUDED_SENTINEL";
  for (const name of ["usuarios-live.json", "cotizador-auth.json", ".env", "cotizaciones.sqlite", "inventario-bodega-anterior.json", "inventario-bodega-inicial.json", "catalogo-requerimiento-equipo-anterior.json", "respaldo-cotizaciones/old.sqlite", "fuentes-requerimiento-equipo/unreferenced.xlsx"]) f.write(name, secret);
  f.write("usuarios-live.json", secret, f.equipmentPdfDir);
  f.write("archive/old.pdf", secret, f.equipmentPdfDir);
  f.write(".tmp-current.pdf", secret, f.equipmentPdfDir);
  const before = fs.readFileSync(path.join(f.dataDir, "inventario-bodega.json"));
  const exported = createEquipmentDesktopExport(f.options), { packet, files } = decode(exported);
  assert.equal(packet.kind, "live-offline-data"); assert.equal(packet.version, 1); assert.equal(packet.product, "equipo");
  assert.equal(packet.exportedAt, "2026-12-08T12:00:00.000Z"); assert.equal(exported.fileCount, 8);
  assert.deepEqual(JSON.parse(files["inventario-bodega.json"]), f.inventory);
  assert.deepEqual(JSON.parse(files["equipment-catalog.json"]), f.catalog);
  assert.deepEqual(JSON.parse(files[".equipment-private/eventos-y-extras.json"]), events);
  assert.deepEqual(files[`fuentes-requerimiento-equipo/${sourceId}.xlsx`], source);
  assert.deepEqual(fs.readFileSync(path.join(f.dataDir, "inventario-bodega.json")), before);
  for (const entry of packet.files) {
    assert.equal(entry.sha256, crypto.createHash("sha256").update(files[entry.path]).digest("hex"));
    assert.ok(!files[entry.path].includes(secret));
    assert.doesNotMatch(entry.path, /usuarios|auth|\.env|sqlite|anterior|inicial|archive|unreferenced|\.tmp/);
    assert.equal(path.posix.isAbsolute(entry.path), false); assert.ok(!entry.path.split("/").includes(".."));
  }
});

test("absent optional catalog overrides/events produce empty current stores but never seed inventory", t => {
  const f = fixture(t), { files } = decode(createEquipmentDesktopExport(f.options));
  assert.deepEqual(JSON.parse(files["catalogo-requerimiento-equipo.json"]).services, {});
  assert.equal(JSON.parse(files["catalogo-requerimiento-equipo.json"]).baseCatalogVersion, f.catalog.version);
  assert.deepEqual(JSON.parse(files[".equipment-private/eventos-y-extras.json"]).events, []);
  fs.unlinkSync(path.join(f.dataDir, "inventario-bodega.json"));
  f.write("inventario-bodega-inicial.json", f.inventory);
  f.write("inventario-bodega-anterior.json", f.inventory);
  assert.throws(() => createEquipmentDesktopExport(f.options), error => error.statusCode === 503 && /Falta el archivo actual inventario-bodega.json/.test(error.message));
});

test("invalid and empty active inventories fail explicitly instead of exporting a prior dataset", t => {
  const f = fixture(t);
  for (const contents of ["invalid json", "{}", JSON.stringify({ state: { items: [] } })]) {
    f.write("inventario-bodega.json", contents);
    assert.throws(() => createEquipmentDesktopExport(f.options), error => error.statusCode === 503);
  }
});

test("sources are limited to current import IDs and must exist with the recorded checksum", t => {
  const f = fixture(t);
  f.write("catalogo-requerimiento-equipo.json", { services: {}, imports: { [sourceId]: { format: "pdf", sha256: "0".repeat(64) } } });
  assert.throws(() => createEquipmentDesktopExport(f.options), /Falta el archivo actual fuentes/);
  f.write(`fuentes-requerimiento-equipo/${sourceId}.pdf`, "%PDF-synthetic");
  assert.throws(() => createEquipmentDesktopExport(f.options), /no coincide/);
  f.write("catalogo-requerimiento-equipo.json", { services: {}, imports: { "../../usuarios-live": { format: "pdf" } } });
  assert.throws(() => createEquipmentDesktopExport(f.options), /identificador no válido/);
});

test("symlinked files, source directories, document directories and hard links cannot escape the allowlist", t => {
  const f = fixture(t), target = f.write("outside.json", f.inventory, f.directory);
  fs.unlinkSync(path.join(f.dataDir, "inventario-bodega.json"));
  fs.symlinkSync(target, path.join(f.dataDir, "inventario-bodega.json"));
  assert.throws(() => createEquipmentDesktopExport(f.options), /enlaces simbólicos/);
  fs.unlinkSync(path.join(f.dataDir, "inventario-bodega.json"));
  fs.linkSync(target, path.join(f.dataDir, "inventario-bodega.json"));
  assert.throws(() => createEquipmentDesktopExport(f.options), /archivos enlazados/);
  fs.unlinkSync(path.join(f.dataDir, "inventario-bodega.json")); f.write("inventario-bodega.json", f.inventory);
  fs.symlinkSync(f.directory, path.join(f.dataDir, ".equipment-private"), "dir");
  assert.throws(() => createEquipmentDesktopExport(f.options), /enlaces simbólicos/);
  fs.unlinkSync(path.join(f.dataDir, ".equipment-private"));
  fs.rmdirSync(f.equipmentPdfDir); fs.symlinkSync(f.directory, f.equipmentPdfDir, "dir");
  assert.throws(() => createEquipmentDesktopExport(f.options), /enlaces simbólicos/);
});

test("portable document names reject device names and case-colliding exports", t => {
  const f = fixture(t);
  f.write("CON.pdf", "%PDF-synthetic", f.equipmentPdfDir);
  assert.throws(() => createEquipmentDesktopExport(f.options), /nombre no compatible/);
  fs.unlinkSync(path.join(f.equipmentPdfDir, "CON.pdf"));
  // Cases can collide only on case-sensitive volumes; test if both can exist.
  f.write("Report.pdf", "%PDF-synthetic", f.equipmentPdfDir);
  f.write("report.pdf", "%PDF-synthetic", f.equipmentPdfDir);
  if (fs.readdirSync(f.equipmentPdfDir).length === 2) assert.throws(() => createEquipmentDesktopExport(f.options), /nombres incompatibles/);
});

test("a changed source during reading aborts instead of returning a mixed snapshot", t => {
  const f = fixture(t), original = fs.readSync;
  let changed = false;
  try {
    fs.readSync = function (...args) {
      const count = original.apply(this, args);
      if (!changed) { changed = true; fs.appendFileSync(path.join(f.dataDir, "inventario-bodega.json"), " "); }
      return count;
    };
    assert.throws(() => createEquipmentDesktopExport(f.options), /cambi[oó]/);
  } finally { fs.readSync = original; }
});

test("preflight bounds base64 package size and cannot override the 200 MB maximum", t => {
  const f = fixture(t);
  assert.equal(MAX_EXPORT_BYTES, 200 * 1024 * 1024);
  assert.throws(() => createEquipmentDesktopExport({ ...f.options, maxBytes: 512 }), error => error.statusCode === 413);
  assert.throws(() => createEquipmentDesktopExport({ ...f.options, maxBytes: MAX_EXPORT_BYTES + 1 }), error => error.statusCode === 400);
});

test("export requires administrator role and both existing module read permissions", () => {
  for (const user of [null, { ...admin, active: false }, { ...admin, role: "consulta" }, { ...admin, permissions: [] }, { ...admin, permissions: ["equipment.read"] }, { ...admin, permissions: ["warehouse.read"] }]) assert.equal(canExportEquipmentApplication(user), false);
  assert.equal(canExportEquipmentApplication(admin), true);
  assert.equal(LiveAccess.canRoute(admin, "GET", exportPath), true);
  for (const method of ["HEAD", "POST", "PUT", "DELETE"]) assert.equal(LiveAccess.canRoute(admin, method, exportPath), false);
});

test("real server handler authenticates before reading data and returns a no-store attachment after queued writes", async t => {
  const f = fixture(t);
  let release, calls = 0;
  const pendingWrite = new Promise(resolve => { release = resolve; });
  const ctx = vm.createContext({
    URL, Buffer, LiveAccess, dataDir: f.dataDir, equipmentPdfDir: f.equipmentPdfDir,
    authenticatedPrincipal: request => request.principal,
    canExportEquipmentApplication,
    currentEquipmentBaseCatalog: () => f.catalog,
    createEquipmentDesktopExport: options => { calls++; return createEquipmentDesktopExport({ ...options, now: f.options.now }); },
    saveQueue: pendingWrite,
    serveStatic: (_request, response) => response.writeHead(404).end("not found")
  });
  vm.runInContext(["jsonResponse", "errorResponse", "requireAuth", "enqueueSave", "handleRequest"].map(sourceFunction).join("\n\n"), ctx);
  async function dispatch(principal, method = "GET") {
    const response = { statusCode: 0, headers: {}, body: "", writeHead(status, headers = {}) { this.statusCode = status; this.headers = headers; return this; }, end(body = "") { this.body = String(body); return this; } };
    await ctx.handleRequest({ method, url: exportPath, headers: { host: "synthetic.invalid" }, principal }, response);
    return response;
  }
  assert.equal((await dispatch(null)).statusCode, 401);
  assert.equal((await dispatch({ ...admin, permissions: ["equipment.read"] })).statusCode, 403);
  assert.equal((await dispatch({ ...admin, role: "consulta" })).statusCode, 403);
  assert.equal(calls, 0);
  const task = dispatch(admin);
  await Promise.resolve(); assert.equal(calls, 0);
  f.inventory.state.items[1].quantity = 7;
  f.write("inventario-bodega.json", f.inventory); release();
  const response = await task;
  assert.equal(response.statusCode, 200); assert.equal(calls, 1);
  assert.match(response.headers["Content-Disposition"], /attachment; filename="equipo-2026-12-08.liveequipo"/);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.equal(response.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(response.headers["Content-Length"], Buffer.byteLength(response.body));
  assert.equal(JSON.parse(decode(response).files["inventario-bodega.json"]).state.items[1].quantity, 7);
  assert.equal((await dispatch(admin, "POST")).statusCode, 405);
});
