const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");
const { createHarness, inventory } = require("./helpers/equipment-server-harness.cjs");
const { parseServiceFile } = require("../equipment-service-import.cjs");
const LiveAccess = require("../live-access.js");

function installCatalog(h) {
  fs.writeFileSync(path.join(h.dir, "equipment-catalog.js"), "window.requerimientoEquipoCatalog = " + JSON.stringify({
    version: "synthetic-current", groups: [{ id: "audio", label: "Audio", serviceIds: ["updated", "retired"] }],
    services: {
      updated: { name: "Nombre anterior de prueba", mainSections: [{ title: "Audio", items: [[99, "Cantidad anterior"]] }] },
      retired: { name: "Servicio retirado", mainSections: [{ title: "Audio", items: [[10, "Equipo retirado"]] }] }
    }
  }) + ";");
  h.write("equipmentCatalogOverridesPath", { version: 3, baseCatalogVersion: "synthetic-current",
    groups: { luces: { id: "luces", label: "Iluminación", serviceIds: ["added"] } },
    services: {
      updated: { name: "Servicio vigente", mainSections: [{ title: "Audio", items: [[0, "Equipo cero"], [2, "Equipo vigente"]] }] },
      added: { name: "Servicio nuevo", groupId: "luces", mainSections: [{ title: "Luces", items: [[3, "Luz de prueba"]] }] }
    }, removedServiceIds: ["retired"] });
  h.write("warehouseInventoryPath", inventory(5));
}

test("editable service export snapshots only active current services without writing catalog or stock", async (t) => {
  const h = createHarness(t);
  installCatalog(h);
  const before = [h.paths.equipmentCatalogOverridesPath, h.paths.warehouseInventoryPath].map(file => fs.readFileSync(file));
  const response = await h.dispatch("GET", "/api/cuadros-equipo/exportar-servicios.xlsx");
  assert.equal(response.statusCode, 200, response.body.toString());
  assert.match(response.headers["Content-Type"], /spreadsheetml/);
  assert.match(response.headers["Content-Disposition"], /attachment.*\.xlsx/);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.equal(response.headers["Content-Length"], response.body.length);
  const parsed = await parseServiceFile(response.body, { fileName: "Editable actual.xlsx" });
  assert.equal(parsed.verification.complete, true, JSON.stringify(parsed.warnings));
  assert.deepEqual(parsed.services.map(service => service.name), ["Servicio vigente", "Servicio nuevo"]);
  assert.deepEqual(parsed.services[0].mainSections.flatMap(section => section.items), [[0, "Equipo cero"], [2, "Equipo vigente"]]);
  assert.deepEqual(parsed.services[1].mainSections.flatMap(section => section.items), [[3, "Luz de prueba"]]);
  before.forEach((buffer, index) => assert.deepEqual(fs.readFileSync([h.paths.equipmentCatalogOverridesPath, h.paths.warehouseInventoryPath][index]), buffer));
  assert.equal(fs.existsSync(h.paths.equipmentCatalogOverridesBackupPath), false);
  assert.equal(fs.existsSync(h.paths.equipmentServiceSourcesDir), false);
});

test("export requires the same authenticated equipment read permissions as catalog and rejects unknown IDs", async (t) => {
  const h = createHarness(t);
  installCatalog(h);
  assert.equal((await h.dispatch("GET", "/api/cuadros-equipo/exportar-servicios.xlsx", undefined, { auth: false })).statusCode, 401);
  const reader = { active: true, permissions: ["equipment.read"] };
  assert.equal(LiveAccess.canRoute(reader, "GET", "/api/cuadros-equipo/exportar-servicios.xlsx"), true);
  assert.equal(LiveAccess.canRoute({ active: true, permissions: ["quotes.read"] }, "GET", "/api/cuadros-equipo/exportar-servicios.xlsx"), false);
  assert.equal(LiveAccess.canRoute(reader, "PUT", "/api/cuadros-equipo/exportar-servicios.xlsx"), false);
  const selected = await h.dispatch("GET", "/api/cuadros-equipo/exportar-servicios.xlsx?serviceId=added");
  assert.equal(selected.statusCode, 200);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(selected.body);
  assert.equal(workbook.worksheets.length, 1);
  const absent = await h.dispatch("GET", "/api/cuadros-equipo/exportar-servicios.xlsx?serviceId=retired");
  assert.equal(absent.statusCode, 400);
});

test("service upload keeps every sheet including names previously reserved for inventory and preserves zero and comments", async (t) => {
  const h = createHarness(t);
  const book = new ExcelJS.Workbook();
  for (const name of ["Inventario disponible", "Otro cuadro"]) {
    const sheet = book.addWorksheet(name);
    sheet.addRows([["Cantidad", "Descripción"], [0, "Equipo en cero"], [2, "Equipo de prueba"]]);
    sheet.getCell("B3").note = "Conservar observación de celda";
  }
  const buffer = Buffer.from(await book.xlsx.writeBuffer());
  const response = await h.dispatch("POST", "/api/cuadros-equipo/importar-archivo", undefined, {
    body: buffer, headers: { "x-file-name": "Cuadros.xlsx", "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }
  });
  assert.equal(response.statusCode, 200, response.body.toString());
  const preview = response.json();
  assert.equal(preview.services.length, 2);
  assert.equal(preview.verification.complete, true, JSON.stringify(preview.warnings));
  assert.equal(preview.source.excludedSheets.length, 0);
  assert.equal(preview.sourceCells.filter(cell => cell.value === 0).length, 2);
  assert.match(JSON.stringify(preview.services), /Conservar observación de celda/);
  assert.equal(fs.existsSync(h.paths.equipmentCatalogOverridesPath), false);
  assert.equal(fs.existsSync(h.paths.warehouseInventoryPath), false);
});
