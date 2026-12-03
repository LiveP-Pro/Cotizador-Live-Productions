"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const Planner = require("../equipment-planner.js"), Draft = require("../equipment-draft-logistics.js"), Presentation = require("../equipment-transfer-presentation.js");
const copy = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const item = { id: "summary-current-unit", name: "Equipo actual sintético", category: "Prueba", itemType: "equipo", quantity: 3 };
  const inventory = { savedAt: "current-summary-test", state: { items: [item], movements: [] } };
  const event = (id, day, extra = {}) => ({ id, name: `Nombre ${id}`, place: `Ubicación <${id}>`, date: `2026-12-0${day}`, setupApplies: true,
    setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`, endAt: `2026-12-0${day}T18:00`, equipmentInAt: "2026-12-08T22:00",
    sections: [{ title: "Prueba", items: [{ description: item.name, warehouseInventoryId: item.id, quantity: 3, sourceCells: [{ address: "A1", value: 3 }] },
      { description: item.name, warehouseInventoryId: item.id, quantity: 0, sourceCells: [{ address: "A2", value: 0 }] }] }], ...extra });
  const events = [event("origen", 4), event("destino", 6, { setupAt: "2026-12-05T08:00" })];
  const routeEstimates = [{ fromPlace: events[0].place, toPlace: events[1].place, travelMinutes: 30, handlingMinutes: 30 }];
  const plan = selectedTransferIds => Draft.analyze(events, inventory, { now: Date.parse("2026-12-03T12:00:00Z"), routeEstimates, selectedTransferIds });
  return { events, inventory, records: [{ id: item.id, item, available: 3 }], plan };
}
function browser(input) {
  let currentPlan = null;
  const nodes = new Map(["#equipmentPlannerOverview", "#equipmentPlannerPending", "#equipmentPlannerSummary", "#equipmentPlannerStatus"].map(selector =>
    [selector, { innerHTML: "", textContent: "", querySelectorAll() { return []; }, addEventListener() {} }]));
  const context = vm.createContext({ console, document: { querySelector: selector => nodes.get(selector) || null, querySelectorAll: () => [] },
    EquipmentIdentity: require("../equipment-identity.js"), EquipmentDocumentAudit: require("../equipment-document-audit.js"), EquipmentTransferPresentation: Presentation,
    EquipmentDraftTransfers: { create: () => ({ result: () => currentPlan, refresh: async () => currentPlan, error: () => "" }) } });
  context.window = context;
  vm.runInContext(fs.readFileSync(require.resolve("../equipment-planner.js"), "utf8"), context);
  const planner = context.EquipmentPlanner.create({ events: () => input.events, inventory: () => input.records }).init();
  return { planner, nodes, setPlan(value) { currentPlan = value; planner.render(); }, html: () => nodes.get("#equipmentPlannerSummary").innerHTML };
}

test("el resumen espera al plan de horarios y no muestra renta por sumar días", () => {
  const input = fixture(), before = JSON.stringify(input.events), ui = browser(input);
  assert.equal(ui.planner.model().rows[0].quantity, 6);
  assert.equal(ui.planner.model().rows[0].missing, null); assert.equal(ui.planner.model().rows[0].action, "PENDIENTE");
  assert.equal(ui.planner.model().rent.length, 0); assert.match(ui.html(), /Por calcular/);
  assert.doesNotMatch(ui.html(), /<td>RENTA<\/td>/); assert.equal(JSON.stringify(input.events), before);
});

test("los encabezados muestran montaje anterior sin atribuirle un trasiego recomendado", () => {
  const input = fixture(), ui = browser(input), unselected = input.plan([]); ui.setPlan(unselected);
  assert.match(ui.html(), /data-summary-setup-alert/); assert.match(ui.html(), /05\/12\/2026/); assert.match(ui.html(), /06\/12\/2026/);
  assert.match(ui.html(), /necesita el equipo desde/); assert.doesNotMatch(ui.html(), /data-summary-transfer=/);
  assert.equal(ui.planner.model().events.length, 2); assert.equal(ui.planner.model().zeroCount, 2);
});

test("solo el plan aplicado agrega origen y destino y un cálculo obsoleto retira ambas marcas", () => {
  const input = fixture(), ui = browser(input), initial = input.plan([]), candidate = initial.candidates.find(route => route.fromEventId === "origen" && route.toEventId === "destino");
  assert.ok(candidate); const applied = input.plan([candidate.id]); ui.setPlan(applied);
  assert.match(ui.html(), /data-summary-transfer="outgoing"/); assert.match(ui.html(), /data-summary-transfer="incoming"/);
  assert.match(ui.html(), /Trasega a Montaje/); assert.match(ui.html(), /Recibe trasiego de/);
  assert.match(ui.html(), /Ubicación &lt;destino&gt;/); assert.doesNotMatch(ui.html(), /Ubicación <destino>/);
  assert.equal(ui.planner.model().rows[0].quantity, 6); assert.equal(ui.planner.model().rows[0].required, 3); assert.equal(ui.planner.model().rows[0].missing, 0);
  ui.setPlan(null); assert.doesNotMatch(ui.html(), /data-summary-transfer=/); assert.equal(ui.planner.model().rent.length, 0);
  ui.setPlan(initial); assert.doesNotMatch(ui.html(), /data-summary-transfer=/);
});

test("los consumibles del inventario prevalecen sobre una elección antigua de renta sin modificarla", () => {
  const input = fixture(); input.records[0].item.itemType = "consumible";
  input.events.forEach(event => event.sections[0].items.forEach(line => { line.procurementChoice = "rent"; }));
  const before = copy(input.events), result = Planner.analyze(input.events, input.records);
  assert.equal(result.rows[0].available, 3); assert.equal(result.rows[0].missing, 3);
  assert.equal(result.rows[0].action, "COMPRA"); assert.equal(result.rent.length, 0); assert.equal(result.purchase.length, 1);
  assert.deepEqual(input.events, before);
});

test("una ruta con consumibles o rechazada no agrega marcas al resumen", () => {
  const input = fixture(), initial = input.plan([]), candidate = initial.candidates[0], applied = input.plan([candidate.id]);
  assert.ok(Presentation.summaryHeaders(applied, input.events).some(header => header.transfers.length));
  const consumable = copy(applied); consumable.rows[0].itemType = "consumible";
  assert.ok(Presentation.summaryHeaders(consumable, input.events).every(header => !header.transfers.length));
  const rejected = copy(applied); rejected.invalidSelections = [{ id: candidate.id, reason: "Selección inválida sintética" }];
  assert.ok(Presentation.summaryHeaders(rejected, input.events).every(header => !header.transfers.length));
});

test("las etiquetas visibles son breves y conservan el aviso y la relación completos para consulta", () => {
  const input=fixture(),initial=input.plan([]),applied=input.plan([initial.candidates[0].id]);
  const metadata=Presentation.summaryHeaders(applied,input.events),source=metadata.find(header=>header.eventId==='origen'),destination=metadata.find(header=>header.eventId==='destino');
  assert.equal(source.transfers[0].displayLabel,'Trasega a Montaje · Ubicación <destino> · 05/12/2026');
  assert.equal(destination.transfers[0].displayLabel,'Recibe trasiego de Ubicación <origen> · 04/12/2026');
  assert.equal(destination.setupSummary,'Equipo desde montaje 05/12/2026 · Evento 06/12/2026');
  assert.match(destination.setupNotice,/necesita el equipo desde/);assert.match(source.transfers[0].label,/Nombre destino/);
  const ui=browser(input);ui.setPlan(applied);
  assert.match(ui.html(),/title="Este evento se celebra/);assert.match(ui.html(),/aria-label="Este evento se celebra/);
  assert.match(ui.html(),/>Equipo desde montaje 05\/12\/2026 · Evento 06\/12\/2026<\/small>/);
});
