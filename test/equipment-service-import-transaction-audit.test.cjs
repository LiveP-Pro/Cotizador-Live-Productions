"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const ExcelJS = require("exceljs");
const { createHarness, inventory } = require("./helpers/equipment-server-harness.cjs");
const VERSION = "synthetic-current", PLAN_URL = "/api/cuadros-equipo/importar-servicios/plan", SAVE_URL = "/api/cuadros-equipo/importar-servicios";
const ALPHA = "Servicio actual Alfa de auditoría", BETA = "Servicio actual Beta de auditoría", GAMMA = "Servicio actual Gamma de auditoría";

// Every input below is freshly constructed synthetic data. The test never
// loads a real customer book, cached business catalog or inventory export.
const oldService = name => ({ name, groupId: "audio", mainSections: [{ title: "Audio actual", items: [[1, "Equipo anterior de auditoría"]] }], audioOptions: {} });
function setup(t, base = {}) {
  const h = createHarness(t);
  fs.writeFileSync(path.join(h.dir, "equipment-catalog.js"), "window.requerimientoEquipoCatalog=" + JSON.stringify({ version: VERSION, groups: [{ id: "audio", label: "Audio", serviceIds: Object.keys(base) }], services: base }) + ";");
  h.write("warehouseInventoryPath", inventory(19, "current-service-import-audit"));
  return h;
}
async function book(specs = [{ name: ALPHA }], metadataDate = "2026-12-07T10:00:00Z") {
  const workbook = new ExcelJS.Workbook(); workbook.created = new Date(metadataDate); workbook.modified = new Date(metadataDate);
  for (const [index, spec] of specs.entries()) {
    const sheet = workbook.addWorksheet(`Cuadro actual ${index + 1}`);
    [[`Servicio: ${spec.name}`], ["Categoria: Audio actual"], ["Cantidad", "Descripcion", "Referencia física", "Observaciones"],
      [0, "Luminaria portátil de auditoría", spec.physical || "PP-A-01", "Nota de cantidad cero intacta"],
      [spec.quantity ?? 3, "Cable portátil de auditoría", "PP-C-01", "Detalle literal de fuente"],
      [null, null, null, "Nota independiente que debe conservarse"]].forEach(row => sheet.addRow(row));
    sheet.getCell("B4").note = "Comentario literal del equipo en cero";
    sheet.getCell("D7").note = "Comentario en celda sin valor";
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
async function upload(h, specs, fileName = "Auditoría actual.xlsx", bytes = null) {
  const source = bytes || await book(specs);
  const response = await h.dispatch("POST", "/api/cuadros-equipo/importar-archivo", undefined, { body: source, headers: { "x-file-name": encodeURIComponent(fileName), "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-length": String(source.length) } });
  assert.equal(response.statusCode, 200, response.body.toString());
  const preview = response.json(); assert.equal(preview.verification.complete, true);
  return { source, preview, body: { baseCatalogVersion: VERSION, importToken: preview.importToken, mode: "replace_selected", services: preview.services.map((service, index) => ({ index, name: service.name, groupId: "audio" })) } };
}
async function plan(h, body) {
  const response = await h.dispatch("POST", PLAN_URL, body); assert.equal(response.statusCode, 200, response.body.toString());
  const result = response.json(); assert.equal(typeof result.fingerprint, "string"); assert.ok(result.fingerprint.length >= 32); assert.ok(Array.isArray(result.rows)); assert.ok(Array.isArray(result.blockers));
  return result;
}
async function save(h, body, reviewed) {
  const response = await h.dispatch("PUT", SAVE_URL, { ...body, planFingerprint: reviewed.fingerprint });
  assert.equal(response.statusCode, 200, response.body.toString()); return response.json();
}
const readPrivate = h => fs.existsSync(h.paths.equipmentCatalogOverridesPath) ? JSON.parse(fs.readFileSync(h.paths.equipmentCatalogOverridesPath, "utf8")) : null;
function state(h) {
  const sourceDir = h.paths.equipmentServiceSourcesDir;
  return { catalog: fs.existsSync(h.paths.equipmentCatalogOverridesPath) ? fs.readFileSync(h.paths.equipmentCatalogOverridesPath).toString("base64") : null,
    inventory: fs.readFileSync(h.paths.warehouseInventoryPath).toString("base64"), base: fs.readFileSync(path.join(h.dir, "equipment-catalog.js")).toString("base64"),
    sources: fs.existsSync(sourceDir) ? Object.fromEntries(fs.readdirSync(sourceDir).sort().map(name => [name, fs.readFileSync(path.join(sourceDir, name)).toString("base64")])) : null };
}
const summary = (result, expected) => { for (const [key, count] of Object.entries(expected)) assert.equal(result.summary[key], count, `summary.${key}`); };

test("auditoría transaccional: leer y planificar los tres modos nunca modifica catálogo, archivos fuente ni inventario", async t => {
  const h = setup(t, { alpha: oldService(ALPHA), beta: oldService(BETA) }), before = state(h), input = await upload(h, [{ name: ALPHA }, { name: GAMMA }]);
  for (const mode of ["replace_all", "replace_selected", "add_new"]) await plan(h, { ...input.body, mode });
  assert.deepEqual(state(h), before);
});

test("auditoría transaccional: el plan requiere autenticación y permiso de catálogo, no basta leer o editar eventos", async t => {
  const h = setup(t), input = await upload(h), before = state(h);
  assert.equal((await h.dispatch("POST", PLAN_URL, input.body, { auth: false })).statusCode, 401);
  h.api.authenticatedPrincipal = request => request.user ? { id: "current-auditor-reader", username: "current-auditor-reader", active: true, permissions: ["equipment.read", "equipment.write"] } : null;
  assert.equal((await h.dispatch("POST", PLAN_URL, input.body)).statusCode, 403);
  assert.deepEqual(state(h), before);
});

test("auditoría transaccional: sustituir existentes actualiza Alfa, añade Gamma y conserva Beta con IDs estables", async t => {
  const h = setup(t, { alpha: oldService(ALPHA), beta: oldService(BETA) }), input = await upload(h, [{ name: ALPHA }, { name: GAMMA }]), reviewed = await plan(h, input.body), before = state(h);
  summary(reviewed, { added: 1, updated: 1, unchanged: 0, removed: 0 }); assert.deepEqual(reviewed.blockers, []);
  await save(h, input.body, reviewed); const current = readPrivate(h);
  assert.equal(current.services.alpha.name, ALPHA); assert.equal(Object.values(current.services).filter(service => service.name === GAMMA).length, 1);
  const get = await h.dispatch("GET", "/api/cuadros-equipo/catalogo?baseVersion=" + VERSION); assert.equal(get.statusCode, 200);
  assert.ok(!get.json().removedServiceIds.includes("beta")); assert.equal(state(h).inventory, before.inventory); assert.equal(state(h).base, before.base);
});

test("auditoría transaccional: reemplazar todo retira exactamente los omitidos y un GET nuevo no revive servicios base", async t => {
  const h = setup(t, { alpha: oldService(ALPHA), beta: oldService(BETA) }), input = await upload(h, [{ name: GAMMA }]); input.body.mode = "replace_all";
  const reviewed = await plan(h, input.body); summary(reviewed, { added: 1, updated: 0, unchanged: 0, removed: 2 });
  await save(h, input.body, reviewed);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await h.dispatch("GET", "/api/cuadros-equipo/catalogo?baseVersion=" + VERSION); assert.equal(response.statusCode, 200);
    assert.ok(response.json().removedServiceIds.includes("alpha")); assert.ok(response.json().removedServiceIds.includes("beta"));
    assert.equal(response.json().services.alpha, undefined); assert.equal(response.json().services.beta, undefined);
  }
});

test("auditoría transaccional: reemplazar todo depura duplicados antiguos con una sola tabla completa de la fuente actual", async t => {
  const h = setup(t, { "old-duplicate-z": oldService(ALPHA), "old-duplicate-a": { ...oldService(ALPHA), notes: ["Nota antigua que no pertenece a la fuente"] }, "old-unrelated": oldService(BETA) });
  const input = await upload(h, [{ name: ALPHA }], "Depuración total actual.xlsx"); input.body.mode = "replace_all";
  const reviewed = await plan(h, input.body), before = state(h);
  summary(reviewed, { added: 0, updated: 1, unchanged: 0, removed: 2 }); assert.deepEqual(reviewed.blockers, []);
  const chosenId = reviewed.rows[0].targetId; assert.ok(["old-duplicate-a", "old-duplicate-z"].includes(chosenId));
  const removedIds = reviewed.removedTargets.map(target => target.id).sort();
  assert.deepEqual(removedIds, ["old-duplicate-a", "old-duplicate-z", "old-unrelated"].filter(id => id !== chosenId).sort());
  assert.equal(new Set(removedIds).size, reviewed.summary.removed); assert.deepEqual(state(h), before);
  await save(h, input.body, reviewed);
  const current = readPrivate(h).services; assert.deepEqual(Object.keys(current), [chosenId]);
  assert.deepEqual(current[chosenId].mainSections.map(({ id, importSource, ...sourceContent }) => sourceContent), input.preview.services[0].mainSections);
  assert.deepEqual(current[chosenId].importSource.sourceRefs, input.preview.services[0].sourceRefs);
  assert.equal(JSON.stringify(current[chosenId]).includes("Equipo anterior de auditoría"), false);
  assert.equal(JSON.stringify(current[chosenId]).includes("Nota antigua"), false);
  assert.equal(current[chosenId].mainSections.flatMap(section => section.items)[0][0], 0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await h.dispatch("GET", "/api/cuadros-equipo/catalogo?baseVersion=" + VERSION); assert.equal(response.statusCode, 200);
    assert.deepEqual(Object.keys(response.json().services), [chosenId]);
    for (const id of removedIds) assert.ok(response.json().removedServiceIds.includes(id));
  }
  const repeat = await upload(h, [{ name: ALPHA }], "Depuración total actual.xlsx"); repeat.body.mode = "replace_all";
  const repeated = await plan(h, repeat.body); summary(repeated, { added: 0, updated: 0, unchanged: 1, removed: 0 }); assert.deepEqual(repeated.blockers, []);
  assert.equal(repeated.rows[0].targetId, chosenId); await save(h, repeat.body, repeated);
  assert.deepEqual(Object.keys(readPrivate(h).services), [chosenId]); assert.equal(state(h).inventory, before.inventory);
});

test("auditoría transaccional: depurar catálogo exige reemplazo total y nunca autoriza duplicados dentro del archivo", async t => {
  const h = setup(t, { "old-a": oldService(ALPHA), "old-b": oldService(ALPHA) }), input = await upload(h), before = state(h);
  for (const mode of ["add_new", "replace_selected"]) {
    const body = { ...input.body, mode }, reviewed = await plan(h, body);
    assert.ok(reviewed.blockers.length); assert.equal(reviewed.rows[0].status, "ambiguous");
    assert.equal((await h.dispatch("PUT", SAVE_URL, { ...body, planFingerprint: reviewed.fingerprint })).statusCode, 422);
    assert.deepEqual(state(h), before);
  }
  const duplicateSource = await upload(h, [{ name: ALPHA, physical: "FISICO-01" }, { name: ALPHA, physical: "FISICO-02" }], "Fuente con dos tablas distintas.xlsx");
  duplicateSource.body.mode = "replace_all";
  assert.equal(duplicateSource.preview.services.length, 2); assert.equal(duplicateSource.preview.verification.complete, true);
  const duplicatePlan = await plan(h, duplicateSource.body); assert.ok(duplicatePlan.blockers.length);
  assert.equal((await h.dispatch("PUT", SAVE_URL, { ...duplicateSource.body, planFingerprint: duplicatePlan.fingerprint })).statusCode, 422);
  assert.deepEqual(state(h), before);
});

test("auditoría transaccional: reemplazo total admite un nombre nuevo con el slug de otro cuadro que será retirado", async t => {
  const oldName = "Paquete A-B", newName = "Paquete A B", oldId = "paquete-a-b";
  for (const namespaceOccupied of [false, true]) {
    const base = { [oldId]: oldService(oldName), "old-extra": oldService(BETA),
      ...(namespaceOccupied ? { "audio--paquete-a-b": oldService("Otro cuadro actual distinto ocupa el namespace") } : {}) };
    const h = setup(t, base), input = await upload(h, [{ name: newName, physical: "NUEVO-FISICO-01" }], "Sustitución total actual.xlsx");
    input.body.mode = "replace_all";
    const reviewed = await plan(h, input.body), before = state(h); assert.deepEqual(reviewed.blockers, []);
    summary(reviewed, { added: 1, updated: 0, unchanged: 0, removed: Object.keys(base).length });
    assert.deepEqual(reviewed.removedTargets.map(target => target.id).sort(), Object.keys(base).sort());
    await save(h, input.body, reviewed);
    const saved = readPrivate(h).services, ids = Object.keys(saved); assert.equal(ids.length, 1); assert.equal(Object.hasOwn(base, ids[0]), false);
    assert.equal(saved[ids[0]].name, newName);
    assert.deepEqual(saved[ids[0]].mainSections.map(({ id, importSource, ...sourceContent }) => sourceContent), input.preview.services[0].mainSections);
    assert.deepEqual(saved[ids[0]].importSource.sourceRefs, input.preview.services[0].sourceRefs);
    assert.equal(JSON.stringify(saved).includes("Equipo anterior de auditoría"), false); assert.equal(state(h).inventory, before.inventory);
    const current = await h.dispatch("GET", "/api/cuadros-equipo/catalogo?baseVersion=" + VERSION);
    assert.equal(current.statusCode, 200); assert.deepEqual(Object.keys(current.json().services), ids);
    for (const id of Object.keys(base)) assert.ok(current.json().removedServiceIds.includes(id));
    const repeat = await upload(h, [{ name: newName, physical: "NUEVO-FISICO-01" }], "Sustitución total actual.xlsx"); repeat.body.mode = "replace_all";
    const repeated = await plan(h, repeat.body); summary(repeated, { added: 0, updated: 0, unchanged: 1, removed: 0 }); assert.deepEqual(repeated.blockers, []);
    await save(h, repeat.body, repeated); assert.deepEqual(Object.keys(readPrivate(h).services), ids);
  }
});

test("auditoría transaccional: agregar nuevos bloquea cambios de existentes y no guarda parcialmente Gamma", async t => {
  const h = setup(t, { alpha: oldService(ALPHA) }), input = await upload(h, [{ name: ALPHA }, { name: GAMMA }]); input.body.mode = "add_new";
  const reviewed = await plan(h, input.body), before = state(h); assert.ok(reviewed.blockers.length);
  const response = await h.dispatch("PUT", SAVE_URL, { ...input.body, planFingerprint: reviewed.fingerprint });
  assert.equal(response.statusCode, 422); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: agregar nuevos es suplemental aunque el mismo archivo omita cuadros ya guardados", async t => {
  const h = setup(t), first = await upload(h, [{ name: ALPHA }, { name: BETA }], "Suplemento actual.xlsx");
  first.body.mode = "add_new"; await save(h, first.body, await plan(h, first.body));
  const original = structuredClone(readPrivate(h).services), byName = Object.fromEntries(Object.entries(original).map(([id, service]) => [service.name, id]));
  const next = await upload(h, [{ name: ALPHA }, { name: GAMMA }], "Suplemento actual.xlsx"); next.body.mode = "add_new";
  const reviewed = await plan(h, next.body), before = state(h);
  summary(reviewed, { added: 1, updated: 0, unchanged: 1, removed: 0 }); assert.deepEqual(reviewed.blockers, []);
  assert.deepEqual(reviewed.removedTargets, []); assert.deepEqual(state(h), before);
  await save(h, next.body, reviewed);
  const supplemented = readPrivate(h).services, gammaId = Object.keys(supplemented).find(id => supplemented[id].name === GAMMA);
  assert.ok(gammaId); assert.equal(Object.keys(supplemented).length, 3);
  assert.deepEqual(supplemented[byName[ALPHA]], original[byName[ALPHA]]); assert.deepEqual(supplemented[byName[BETA]], original[byName[BETA]]);
  assert.equal(state(h).inventory, before.inventory); assert.equal(state(h).base, before.base);
  // A later supplemental file can contain only Gamma. Neither omitted service
  // is retired, and the already added Gamma keeps its ID without another copy.
  const repeat = await upload(h, [{ name: GAMMA }], "Suplemento actual.xlsx"); repeat.body.mode = "add_new";
  const repeatPlan = await plan(h, repeat.body), unchanged = state(h);
  summary(repeatPlan, { added: 0, updated: 0, unchanged: 1, removed: 0 }); assert.deepEqual(repeatPlan.blockers, []);
  await save(h, repeat.body, repeatPlan); assert.deepEqual(state(h), unchanged);
  assert.equal(Object.keys(readPrivate(h).services).filter(id => readPrivate(h).services[id].name === GAMMA).length, 1);
  assert.equal(readPrivate(h).services[gammaId].name, GAMMA);
});

test("auditoría transaccional: igual nombre en categorías distintas conserva dos identidades estables sin sufijos de copia", async t => {
  const h = setup(t), name = "Paquete actual compartido", bytes = await book([{ name, physical: "AUDIO-01" }, { name, physical: "ILUMINACION-01" }]);
  const first = await upload(h, undefined, "Categorías actuales.xlsx", bytes); assert.equal(first.preview.services.length, 2);
  first.body.mode = "add_new"; first.body.services[1] = { index: 1, name, groupLabel: "Iluminación actual" };
  const reviewed = await plan(h, first.body); summary(reviewed, { added: 2, updated: 0, unchanged: 0, removed: 0 }); assert.deepEqual(reviewed.blockers, []);
  await save(h, first.body, reviewed);
  const initial = readPrivate(h).services, ids = Object.keys(initial).sort(), before = state(h);
  assert.equal(ids.length, 2); assert.deepEqual(Object.values(initial).map(service => service.name), [name, name]);
  assert.deepEqual(Object.values(initial).map(service => service.groupId).sort(), ["audio", "iluminacion-actual"]);
  assert.ok(Object.values(initial).some(service => service.groupId === "audio" && JSON.stringify(service.mainSections).includes("AUDIO-01")));
  assert.ok(Object.values(initial).some(service => service.groupId === "iluminacion-actual" && JSON.stringify(service.mainSections).includes("ILUMINACION-01")));
  const repeat = await upload(h, undefined, "Archivo con nombre distinto.xlsx", bytes); repeat.body.mode = "add_new";
  repeat.body.services[1] = { index: 1, name, groupId: "iluminacion-actual" };
  const repeated = await plan(h, repeat.body); summary(repeated, { added: 0, updated: 0, unchanged: 2, removed: 0 }); assert.deepEqual(repeated.blockers, []);
  await save(h, repeat.body, repeated); assert.deepEqual(Object.keys(readPrivate(h).services).sort(), ids); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: repetir bytes con otro nombre de archivo no duplica, no cambia IDs ni reescribe", async t => {
  const h = setup(t), bytes = await book(), first = await upload(h, undefined, "Primer nombre actual.xlsx", bytes), firstPlan = await plan(h, first.body);
  await save(h, first.body, firstPlan); const before = state(h), ids = Object.keys(readPrivate(h).services);
  const second = await upload(h, undefined, "Nombre cambiado actual.xlsx", bytes); second.body.mode = "add_new";
  const secondPlan = await plan(h, second.body); summary(secondPlan, { added: 0, updated: 0, unchanged: 1, removed: 0 }); assert.deepEqual(secondPlan.blockers, []);
  await save(h, second.body, secondPlan); assert.deepEqual(Object.keys(readPrivate(h).services), ids); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: Excel regenerado con metadatos distintos conserva la identidad por contenido actual", async t => {
  const h = setup(t), bytes = await book(), input = await upload(h, undefined, "Actual.xlsx", bytes); await save(h, input.body, await plan(h, input.body));
  const regenerated = await book(undefined, "2026-12-07T11:00:00Z"); assert.notDeepEqual(regenerated, bytes);
  const next = await upload(h, undefined, "Regenerado.xlsx", regenerated); next.body.mode = "add_new";
  const reviewed = await plan(h, next.body), before = state(h); summary(reviewed, { added: 0, updated: 0, unchanged: 1, removed: 0 });
  await save(h, next.body, reviewed); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: cambiar nombre y contenido sólo sustituye el destino indicado expresamente", async t => {
  const h = setup(t), first = await upload(h); await save(h, first.body, await plan(h, first.body)); const id = Object.keys(readPrivate(h).services)[0];
  const next = await upload(h, [{ name: "Nombre revisado de auditoría", quantity: 7 }], "Otra fuente actual.xlsx"); next.body.services[0].targetId = id;
  const reviewed = await plan(h, next.body); summary(reviewed, { added: 0, updated: 1, unchanged: 0, removed: 0 });
  await save(h, next.body, reviewed); assert.deepEqual(Object.keys(readPrivate(h).services), [id]); assert.equal(readPrivate(h).services[id].name, "Nombre revisado de auditoría");
});

test("auditoría transaccional: el nombre visible editado en revisión no crea otra copia al reimportar la misma fuente", async t => {
  const h = setup(t), bytes = await book(), input = await upload(h, undefined, "Fuente actual.xlsx", bytes);
  input.body.services[0].name = "Alias revisado para el cuadro actual";
  await save(h, input.body, await plan(h, input.body)); const ids = Object.keys(readPrivate(h).services), before = state(h);
  const next = await upload(h, undefined, "Archivo renombrado actual.xlsx", bytes); next.body.mode = "add_new"; next.body.services[0].name = "Alias revisado para el cuadro actual";
  const reviewed = await plan(h, next.body); summary(reviewed, { added: 0, updated: 0, unchanged: 1, removed: 0 }); assert.deepEqual(reviewed.blockers, []);
  await save(h, next.body, reviewed); assert.deepEqual(Object.keys(readPrivate(h).services), ids); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: dos nombres nuevos que generan el mismo ID bloquean todo sin perder una tabla", async t => {
  const h = setup(t), input = await upload(h, [{ name: "Paquete A-B" }, { name: "Paquete A B" }]), before = state(h), reviewed = await plan(h, input.body);
  assert.ok(reviewed.blockers.length); assert.equal(input.preview.services.length, 2); assert.equal(input.preview.verification.complete, true);
  const response = await h.dispatch("PUT", SAVE_URL, { ...input.body, planFingerprint: reviewed.fingerprint }); assert.equal(response.statusCode, 422); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: notas generales forman parte del diagnóstico y se guardan completas desde la fuente revisada", async t => {
  const comparison = require("../equipment-service-import-plan.cjs");
  const source = { name: ALPHA, groupId: "audio", notes: ["Nueva nota general de la fuente actual"], mainSections: [{ title: "Actual", items: [[0, "Unidad física distinta"]], notes: ["Nota de sección intacta"] }], audioOptions: {} };
  const catalog = { version: VERSION, groups: [{ id: "audio", label: "Audio" }], services: { stable: { ...structuredClone(source), notes: ["Nota general anterior"] } } };
  const before = JSON.stringify({ source, catalog }), diagnosis = comparison.diagnostic([source], catalog);
  assert.equal(diagnosis.rows[0].status, "changed"); assert.equal(diagnosis.summary.updated, 1);
  assert.equal(JSON.stringify({ source, catalog }), before);
  const h = setup(t), input = await upload(h);
  // The literal note already belongs to the current uploaded source cell D6.
  // This exercises preservation when the reader also provides service notes.
  h.api.equipmentServiceImportPreviews.get(input.preview.importToken).preview.services[0].notes = ["Nota independiente que debe conservarse"];
  await save(h, input.body, await plan(h, input.body));
  assert.deepEqual(Object.values(readPrivate(h).services)[0].notes, ["Nota independiente que debe conservarse"]);
});

test("auditoría transaccional: una referencia física distinta en una columna extra nunca se declara igual por compartir descripción", async t => {
  const h = setup(t), first = await upload(h, [{ name: ALPHA, physical: "PP-A-01" }]); await save(h, first.body, await plan(h, first.body));
  const next = await upload(h, [{ name: ALPHA, physical: "PP-A-02" }]), reviewed = await plan(h, next.body);
  summary(reviewed, { added: 0, updated: 1, unchanged: 0, removed: 0 }); assert.deepEqual(reviewed.blockers, []);
  await save(h, next.body, reviewed); const saved = Object.values(readPrivate(h).services)[0];
  assert.ok(JSON.stringify(saved).includes("PP-A-02")); assert.equal(JSON.stringify(saved.mainSections).includes("PP-A-01"), false);
});

test("auditoría transaccional: guardar exige el fingerprint revisado y rechaza cambios de decisión posteriores", async t => {
  const h = setup(t), input = await upload(h), reviewed = await plan(h, input.body), before = state(h);
  for (const body of [input.body, { ...input.body, planFingerprint: "0".repeat(64) }, { ...input.body, mode: "replace_all", planFingerprint: reviewed.fingerprint }]) {
    const response = await h.dispatch("PUT", SAVE_URL, body); assert.ok([409, 428].includes(response.statusCode), response.body.toString()); assert.deepEqual(state(h), before);
  }
});

test("auditoría transaccional: modificar el catálogo entre revisión y guardado da 409 sin perder el cambio ajeno", async t => {
  const h = setup(t, { alpha: oldService(ALPHA) }), input = await upload(h), reviewed = await plan(h, input.body);
  h.write("equipmentCatalogOverridesPath", { version: 3, baseCatalogVersion: VERSION, groups: {}, imports: {}, services: { alpha: oldService("Cambio de otro usuario") } });
  const before = state(h), response = await h.dispatch("PUT", SAVE_URL, { ...input.body, planFingerprint: reviewed.fingerprint });
  assert.equal(response.statusCode, 409); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: reintentar tras perder la respuesta devuelve el mismo resultado sin otra escritura", async t => {
  const h = setup(t), input = await upload(h), reviewed = await plan(h, input.body), result = await save(h, input.body, reviewed), before = state(h);
  assert.deepEqual(await save(h, input.body, reviewed), result); assert.deepEqual(state(h), before);
  const changed = await h.dispatch("PUT", SAVE_URL, { ...input.body, mode: "replace_all", planFingerprint: reviewed.fingerprint });
  assert.equal(changed.statusCode, 409); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: la verificación final detecta una celda perdida después de revisar y no publica nada", async t => {
  const h = setup(t), input = await upload(h), reviewed = await plan(h, input.body), before = state(h);
  const retained = h.api.equipmentServiceImportPreviews.get(input.preview.importToken);
  retained.preview.services[0].mainSections.find(section => section.items.length).items[0][0] = 999;
  const response = await h.dispatch("PUT", SAVE_URL, { ...input.body, planFingerprint: reviewed.fingerprint });
  assert.equal(response.statusCode, 422); assert.deepEqual(state(h), before);
});

test("auditoría transaccional: autenticación, dueño del token, vencimiento y descarte no permiten guardar", async t => {
  for (const condition of ["anonymous", "different-owner", "expired", "cancelled"]) {
    const h = setup(t), input = await upload(h), reviewed = await plan(h, input.body), before = state(h);
    if (condition === "expired") h.advance(20 * 60 * 1000 + 1);
    if (condition === "cancelled") assert.equal((await h.dispatch("DELETE", "/api/cuadros-equipo/importar-archivo/" + input.preview.importToken)).statusCode, 204);
    const options = condition === "anonymous" ? { auth: false } : condition === "different-owner" ? { owner: "other-current-session" } : {};
    const response = await h.dispatch("PUT", SAVE_URL, { ...input.body, planFingerprint: reviewed.fingerprint }, options);
    assert.equal(response.statusCode, condition === "anonymous" ? 401 : 410); assert.deepEqual(state(h), before);
  }
});

test("auditoría transaccional: comentarios, columnas físicas, notas y ceros sobreviven fuente→catálogo→Excel editable", async t => {
  const h = setup(t), input = await upload(h); await save(h, input.body, await plan(h, input.body)); const service = Object.values(readPrivate(h).services)[0];
  assert.equal(service.mainSections.flatMap(section => section.items)[0][0], 0);
  assert.deepEqual(service.mainSections.map(({ items, notes, rows }) => ({ items, notes, rows })), input.preview.services[0].mainSections.map(({ items, notes, rows }) => ({ items, notes, rows })));
  const exported = await h.dispatch("GET", "/api/cuadros-equipo/exportar-servicios.xlsx"); assert.equal(exported.statusCode, 200, exported.body.toString().slice(0, 100));
  const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(exported.body);
  const values = []; workbook.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => values.push({ value: cell.value, note: cell.note }))));
  assert.ok(values.some(cell => cell.value === 0)); assert.ok(JSON.stringify(values).includes("PP-A-01")); assert.ok(JSON.stringify(values).includes("Nota independiente que debe conservarse"));
  assert.ok(JSON.stringify(values).includes("Comentario literal del equipo en cero")); assert.ok(JSON.stringify(values).includes("Comentario en celda sin valor"));
});

test("auditoría transaccional: PDF de varios cuadros conserva páginas, notas y cero antes y después del guardado", async t => {
  const h = setup(t), pdf = require("./helpers/synthetic-equipment-pdf.cjs"), bytes = pdf([
    [[40, 760, "Servicio: Cuadro PDF A", true], [40, 730, "Cantidad"], [150, 730, "Descripcion"], [55, 705, "0"], [150, 705, "Unidad fisica PDF A"], [40, 680, "Nota: conservar primer cuadro"]],
    [[40, 760, "Servicio: Cuadro PDF B", true], [40, 730, "Cantidad"], [150, 730, "Descripcion"], [55, 705, "2"], [150, 705, "Unidad fisica PDF B"], [40, 680, "Nota: conservar segundo cuadro"]]
  ]), before = state(h);
  const response = await h.dispatch("POST", "/api/cuadros-equipo/importar-archivo", undefined, { body: bytes, headers: { "x-file-name": "Cuadros actuales.pdf", "content-type": "application/pdf", "content-length": String(bytes.length) } });
  assert.equal(response.statusCode, 200, response.body.toString()); const preview = response.json();
  assert.equal(preview.services.length, 2); assert.equal(preview.verification.complete, true);
  const body = { baseCatalogVersion: VERSION, importToken: preview.importToken, mode: "add_new", services: preview.services.map((service, index) => ({ index, name: service.name, groupId: "audio" })) };
  const reviewed = await plan(h, body); assert.deepEqual(state(h), before); await save(h, body, reviewed);
  const saved = Object.values(readPrivate(h).services); assert.equal(saved.length, 2);
  assert.deepEqual(saved.flatMap(service => service.mainSections.flatMap(section => section.items)), [[0, "Unidad fisica PDF A"], [2, "Unidad fisica PDF B"]]);
  assert.ok(JSON.stringify(saved).includes("conservar primer cuadro")); assert.ok(JSON.stringify(saved).includes("conservar segundo cuadro"));
  assert.equal(state(h).inventory, before.inventory); assert.ok(Object.keys(state(h).sources).some(file => file.endsWith(".pdf")));
});
