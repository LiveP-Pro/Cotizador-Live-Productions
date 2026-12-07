const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const identity = require("../equipment-import-identity.js");

function fixture() {
  const sourceCells = [];
  const services = Array.from({ length: 4 }, (_, index) => {
    const sheet = `Hoja ${index + 1}`;
    const cells = [
      { ref: `${sheet}!A1`, sheet, row: 1, column: 1, value: 0 },
      { ref: `${sheet}!B1`, sheet, row: 1, column: 2, value: `Equipo sintético ${index + 1}` },
      { ref: `${sheet}!B2`, sheet, row: 2, column: 2, value: `Nota ${index + 1}` }
    ];
    sourceCells.push(...cells);
    return { name: "CUADRO DE MONTAJE", sourceName: "Nombre fuente", sourceSheet: sheet,
      sourceRefs: cells.map(cell => cell.ref), notes: [`Observación general ${index + 1}`],
      mainSections: [{ title: "Audio", items: [[0, `Equipo sintético ${index + 1}`]], notes: [`Nota ${index + 1}`],
        rows: [{ type: "item", itemIndex: 0, quantity: 0, description: `Equipo sintético ${index + 1}`, notes: [`Detalle ${index + 1}`], sourceRefs: cells.slice(0, 2).map(cell => cell.ref), cells: cells.slice(0, 2) },
          { type: "note", description: `Nota ${index + 1}`, sourceRefs: [cells[2].ref], cells: [cells[2]] }] }] };
  });
  return { source: { fileName: "Cuadros sintéticos.xlsx", format: "xlsx", sha256: "a".repeat(64) }, services, sourceCells,
    documentLines: [], verification: { complete: true, sourceCellCount: 12, representedCellCount: 12, missingRefs: [] } };
}

function harness() {
  const requests = [], switches = [], fields = new Map();
  const context = vm.createContext({
    window: { requerimientoEquipoCatalog: { version: "synthetic-once", services: { permanent: { name: "Permanente", mainSections: [] } }, groups: [{ id: "audio", label: "Audio", serviceIds: ["permanent"] }] },
      EquipmentImportIdentity: identity,
      EquipmentPlanner: { create() { return { init() {} }; } } },
    document: { querySelector(selector) { return fields.get(selector) || null; }, addEventListener() {} },
    fetch(...args) { requests.push(args); throw new Error("La carga temporal no debe realizar solicitudes de guardado"); }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "equipment.js"), "utf8"), context);
  context.switches = switches;
  vm.runInContext(`
    syncActiveEquipmentEvent = function () {};
    loadEquipmentEvent = function (id) { equipmentState.selectedEventId = id; return true; };
    switchEquipmentWindow = function (name) { switches.push(name); };
    initEquipmentPlannerBridge();
    equipmentWarehouseInventoryState.records = [{ id: 'physical', item: { name: 'Equipo físico', stock: 9 } }];
  `, context);
  const evaluate = code => vm.runInContext(code, context);
  return { context, requests, switches, evaluate,
    load(payload) { context.payload = payload; return evaluate("importEquipmentServicesForOnce(payload)"); },
    events() { return JSON.parse(evaluate("JSON.stringify(equipmentState.events)")); },
    snapshot() { return evaluate("JSON.stringify({services:equipmentServices,groups:equipmentServiceGroups,inventory:equipmentWarehouseInventoryState.records})"); } };
}

test("usar esta ocasión carga cuatro cuadros homónimos sin tocar catálogo, inventario o API de guardado", () => {
  const h = harness(), before = h.snapshot(), payload = fixture(), original = JSON.stringify(payload);
  const result = h.load(payload), events = h.events();
  assert.equal(result.count, 4);
  assert.equal(events.length, 4);
  assert.equal(new Set(events.map(event => event.id)).size, 4);
  assert.deepEqual(events.map(event => event.name), Array(4).fill("CUADRO DE MONTAJE"));
  assert.ok(events.every(event => event.status === "draft" && event.snapshotLocked && event.pendingLogistics));
  assert.ok(events.every(event => event.serviceId === "" && event.serviceIds.length === 0));
  assert.equal(h.snapshot(), before);
  assert.equal(JSON.stringify(payload), original);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.switches, ["summary"]);
});

test("reimportar el mismo archivo conserva los cuatro borradores y sus ediciones sin duplicarlos", () => {
  const h = harness(), payload = fixture();
  h.load(payload);
  const ids = h.events().map(event => event.id);
  h.evaluate("equipmentState.events[0].place = 'Lugar editado'; equipmentState.events[0].sections[0].items[0].quantity = 3");
  const result = h.load(JSON.parse(JSON.stringify(payload))), events = h.events();
  assert.equal(result.count, 4);
  assert.equal(result.addedCount, 0);
  assert.equal(result.reusedCount, 4);
  assert.deepEqual(events.map(event => event.id), ids);
  assert.equal(events[0].place, "Lugar editado");
  assert.equal(events[0].sections[0].items[0].quantity, 3);
  assert.equal(h.requests.length, 0);
});

test("cada snapshot conserva cero, correspondencia de filas, notas y todas las celdas originales", () => {
  const h = harness(), payload = fixture();
  h.load(payload);
  const events = h.events();
  events.forEach((event, index) => {
    const section = event.sections[0], item = section.items[0];
    assert.equal(item.quantity, 0);
    assert.equal(item.sourceItemIndex, 0);
    assert.equal(section.rows[0].sourceItemIndex, 0);
    assert.equal(section.rows[0].itemIndex, 0);
    assert.deepEqual(item.notes, [`Detalle ${index + 1}`]);
    assert.deepEqual(section.notes, [`Nota ${index + 1}`]);
    assert.deepEqual(event.sections[1].rows.map(row => row.description), [`Observación general ${index + 1}`]);
    assert.deepEqual(event.sourceCells, payload.sourceCells.filter(cell => cell.sheet === `Hoja ${index + 1}`));
    assert.deepEqual(event.sourceImport.fileSourceCells, payload.sourceCells);
    assert.deepEqual(event.documentSections, event.sections);
    assert.equal(event.sourceImport.sha256, payload.source.sha256);
    assert.equal(event.sourceImport.block, index + 1);
  });
  assert.deepEqual(events.flatMap(event => event.sourceCells), payload.sourceCells);
});

test("cuadros temporales no inventan fechas, lugar ni horas y quedan pendientes de logística", () => {
  const h = harness(); h.load(fixture());
  for (const event of h.events()) {
    for (const field of ["place", "date", "setupAt", "startAt", "endAt", "teardownAt", "equipmentInAt"]) assert.equal(event[field], "", field);
    assert.equal(event.pendingLogistics, true);
    assert.equal(Object.hasOwn(event, "setupApplies"), false);
    assert.equal(Object.hasOwn(event, "updatedAt"), false);
  }
});

test("también conserva cuadros de extras, filas de encabezado y notas sin cantidades", () => {
  const h = harness(), payload = fixture();
  payload.services[0].extras = [{ title: "Extra temporal", items: [[2, "Extra sintético"]], rows: [{ type: "header", description: "Encabezado original" }, { type: "item", itemIndex: 0, quantity: 2, description: "Extra sintético" }, { type: "note", description: "Nota extra" }] }];
  payload.services[0].notes = "Nota general sin arreglo";
  h.load(payload);
  const sections = h.events()[0].sections;
  assert.equal(sections.length, 3);
  assert.equal(sections[1].items[0].quantity, 2);
  assert.deepEqual(sections[1].rows.map(row => row.type), ["header", "item", "note"]);
  assert.equal(sections[1].rows[1].sourceItemIndex, 0);
  assert.equal(sections[2].rows[0].description, "Nota general sin arreglo");
});

test("las notas estructuradas conservan sus datos y se muestran una sola vez como texto legible", () => {
  const h = harness(), payload = fixture();
  const originalNotes = [{ text: "Nota estructurada", author: "Autor de prueba" }, { description: "Otra observación", reference: "Documento" }, 0];
  payload.services[0].notes = originalNotes;
  h.load(payload);
  const event = h.events()[0];
  assert.deepEqual(event.sourceImport.sourceServiceNotes, originalNotes);
  assert.deepEqual(event.sections.at(-1).notes, ["Nota estructurada", "Otra observación", "0"]);
  h.context.sections = event.sections;
  const html = h.evaluate("tableForEquipmentSections(sections, true)");
  assert.equal((html.match(/Nota estructurada/g) || []).length, 1);
  assert.equal((html.match(/Otra observación/g) || []).length, 1);
  assert.doesNotMatch(html, /\[object Object\]/);
  assert.equal(h.requests.length, 0);
});

test("un cuadro inválido o lectura incompleta no carga parcialmente el archivo", () => {
  const h = harness(), payload = fixture();
  payload.verification.complete = false;
  assert.throws(() => h.load(payload), /verificar todos los cuadros/);
  assert.deepEqual(h.events(), []);
  payload.verification.complete = true;
  payload.services[3].mainSections[0].items[0][0] = "cantidad ilegible";
  assert.throws(() => h.load(payload), /cantidad o descripción pendiente/);
  assert.deepEqual(h.events(), []);
  assert.equal(h.requests.length, 0);
});

test("el puente debe estar disponible antes de crear cualquier borrador", () => {
  const h = harness();
  h.evaluate("window.liveEquipmentPlanner = null");
  assert.throws(() => h.load(fixture()), /conexión con los borradores/);
  assert.deepEqual(h.events(), []);
  assert.deepEqual(h.switches, []);
});

test("la integración del importador usa únicamente el callback temporal", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "equipment.js"), "utf8");
  assert.match(source, /onUseOnce:\s*payload\s*=>\s*importEquipmentServicesForOnce\(payload\)/);
  const implementation = source.slice(source.indexOf("function importEquipmentServicesForOnce("), source.indexOf("async function cancelEquipmentSharedEvent("));
  assert.doesNotMatch(implementation, /fetch\(|persistEquipmentSharedEvent|saveEquipmentPersonalizedService|applyEquipmentCatalogOverrides|\.save\(/);
});
