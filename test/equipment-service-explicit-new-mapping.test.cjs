"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const ExcelJS = require("exceljs");
const Plan = require("../equipment-service-import-plan.cjs");
const { createHarness, inventory } = require("./helpers/equipment-server-harness.cjs");
const NAME = "Cuadro nuevo sintético", OLD = "Cuadro anterior sintético", VERSION = "explicit-new-synthetic";
const source = () => ({ name: NAME, sourceSheet: "Hoja actual", sourceTableIndex: 0, sourceRefs: ["actual:A1", "actual:A2"],
  mainSections: [{ title: "Audio", items: [[0, "Equipo en cero"], [2, "Equipo actual"]] }] });
const old = (name = OLD) => ({ name, groupId: "audio", importSource: { sourceName: NAME, sourceHash: "hash-actual",
  sourceSheet: "Hoja actual", sourceTableIndex: 0, sourceRefs: source().sourceRefs }, mainSections: [{ title: "Audio", items: [[1, "Equipo anterior"]] }] });
const catalog = existing => ({ version: VERSION, groups: [{ id: "audio", label: "Audio", serviceIds: Object.keys(existing) }], services: existing });

test("agregar sin sustituir ignora nombre anterior y lineage aun cuando ambos señalan un cuadro existente", () => {
  const current = catalog({ anterior: old() }), before = JSON.stringify(current);
  const result = Plan.build({ mode: "replace_selected", services: [source()], decisions: [{ index: 0, name: NAME, groupId: "audio", addAsNew: true }],
    catalog: current, sourceHash: "hash-actual" });
  assert.deepEqual(result.blockers, []); assert.equal(result.operations[0].kind, "add");
  assert.notEqual(result.operations[0].targetId, "anterior"); assert.equal(result.summary.updated, 0); assert.equal(result.summary.added, 1);
  assert.equal(JSON.stringify(current), before);
});

test("agregar sin sustituir tampoco restaura otra identidad retirada del mismo libro", () => {
  const current = { ...catalog({}), retiredServices: { retirado: { name: NAME, groupId: "audio", bookKey: "libro-actual" } } };
  const result = Plan.build({ mode: "replace_selected", services: [source()], decisions: [{ index: 0, name: NAME, groupId: "audio", addAsNew: true }],
    catalog: current, bookKey: "libro-actual" });
  assert.deepEqual(result.blockers, []); assert.equal(result.operations[0].kind, "add"); assert.notEqual(result.operations[0].targetId, "retirado");
});

async function setup(t, existing) {
  const h = createHarness(t);
  fs.writeFileSync(path.join(h.dir, "equipment-catalog.js"), "window.requerimientoEquipoCatalog=" + JSON.stringify(catalog(existing)) + ";");
  h.write("warehouseInventoryPath", inventory(9, "explicit-new-current"));
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet("Hoja actual");
  [[`Servicio: ${NAME}`], ["Categoria: Audio"], ["Cantidad", "Descripcion"], [0, "Equipo en cero"], [2, "Equipo actual"]].forEach(row => sheet.addRow(row));
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const upload = await h.dispatch("POST", "/api/cuadros-equipo/importar-archivo", undefined, { body: bytes,
    headers: { "x-file-name": "Cuadros actuales sintéticos.xlsx", "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
  assert.equal(upload.statusCode, 200, upload.body.toString());
  const preview = upload.json(); assert.equal(preview.verification.complete, true);
  return { h, body: { baseCatalogVersion: VERSION, mode: "replace_selected", importToken: preview.importToken,
    services: [{ index: 0, name: NAME, groupId: "audio", addAsNew: true }] } };
}

test("API conserva el cuadro con sourceName coincidente al guardar otro expresamente como nuevo", async t => {
  const { h, body } = await setup(t, { anterior: old() }), stockBefore = fs.readFileSync(h.paths.warehouseInventoryPath, "utf8"),
    baseBefore = fs.readFileSync(path.join(h.dir, "equipment-catalog.js"), "utf8");
  const reviewed = await h.dispatch("POST", "/api/cuadros-equipo/importar-servicios/plan", body);
  assert.equal(reviewed.statusCode, 200, reviewed.body.toString()); const plan = reviewed.json();
  assert.deepEqual(plan.blockers, []); assert.equal(plan.summary.added, 1); assert.equal(plan.summary.updated, 0);
  const saved = await h.dispatch("PUT", "/api/cuadros-equipo/importar-servicios", { ...body, planFingerprint: plan.fingerprint });
  assert.equal(saved.statusCode, 200, saved.body.toString());
  const result = await h.dispatch("GET", "/api/cuadros-equipo/catalogo?baseVersion=" + VERSION);
  assert.ok(!result.json().removedServiceIds.includes("anterior"));
  const current = JSON.parse(fs.readFileSync(h.paths.equipmentCatalogOverridesPath, "utf8"));
  assert.equal(Object.hasOwn(current.services, "anterior"), false, "no se escribió una sustitución sobre el cuadro base anterior");
  assert.equal(fs.readFileSync(path.join(h.dir, "equipment-catalog.js"), "utf8"), baseBefore);
  assert.equal(Object.values(current.services).filter(service => service.name === NAME).length, 1);
  assert.deepEqual(current.services[Object.keys(current.services).find(id => current.services[id].name === NAME)].mainSections.flatMap(section => section.items.map(row => row[0])), [0, 2]);
  assert.equal(fs.readFileSync(h.paths.warehouseInventoryPath, "utf8"), stockBefore);
});

test("API bloquea el mismo nombre en vez de convertir agregar nuevo en reemplazo o duplicado", async t => {
  const { h, body } = await setup(t, { anterior: old(NAME) });
  const reviewed = await h.dispatch("POST", "/api/cuadros-equipo/importar-servicios/plan", body);
  assert.equal(reviewed.statusCode, 200); const plan = reviewed.json();
  assert.ok(plan.blockers.some(message => /sin sustituir.*nombre ya existe/.test(message)));
  assert.equal(plan.summary.updated, 0); assert.equal(plan.summary.added, 0);
  const saved = await h.dispatch("PUT", "/api/cuadros-equipo/importar-servicios", { ...body, planFingerprint: plan.fingerprint });
  assert.equal(saved.statusCode, 422); assert.equal(fs.existsSync(h.paths.equipmentCatalogOverridesPath), false);
});

test("API rechaza intención nueva con destino, tipo falso o modo distinto antes de guardar", async t => {
  const { h, body } = await setup(t, { anterior: old() });
  for (const patch of [{ services: [{ ...body.services[0], targetId: "anterior" }] },
    { services: [{ ...body.services[0], addAsNew: "true" }] }, { mode: "add_new" }, { mode: "replace_all" }]) {
    const reviewed = await h.dispatch("POST", "/api/cuadros-equipo/importar-servicios/plan", { ...body, ...patch });
    assert.equal(reviewed.statusCode, 400, reviewed.body.toString());
    assert.equal(fs.existsSync(h.paths.equipmentCatalogOverridesPath), false);
  }
});
