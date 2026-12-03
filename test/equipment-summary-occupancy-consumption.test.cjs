"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const Engine = require("../equipment-event-store.cjs");

// Current, synthetic source only: these tests never open a saved catalog,
// inventory, event export or production account.
const now = Date.parse("2026-12-03T12:00:00Z");
function stock(itemType = "equipo", quantity = 3, movements = []) {
  return { savedAt: "synthetic-summary-current", state: { items: [
    { id: "current-reference", name: "Referencia sintética de prueba", category: "Pruebas", itemType, quantity }
  ], movements } };
}
function event(id, day, quantity = 3, overrides = {}) {
  return { id, name: `Evento sintético ${id}`, place: `Sede ${id}`, date: `2026-12-0${day}`,
    setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`, endAt: `2026-12-0${day}T18:00`, equipmentInAt: `2026-12-0${day}T22:00`,
    warehouseDispatchId: `dispatch-${id}`,
    sourceCells: [{ ref: `${id}!A1`, value: "Nota literal" }, { ref: `${id}!B1`, value: 0 }],
    sections: [{ title: "Pruebas", items: [{ id: `line-${id}`, quantity, description: "Referencia sintética de prueba", warehouseInventoryId: "current-reference" },
      { id: `zero-${id}`, quantity: 0, description: "Fila cero sin identidad", sourceCells: [{ ref: `${id}!C2`, value: 0 }] }],
    rows: [{ type: "note", description: "No alterar esta nota" }] }], ...overrides };
}
const analyze = (events, inventory, options = {}) => Draft.analyze(events, inventory, { now, ...options });
const reference = plan => plan.rows.find(row => row.warehouseInventoryId === "current-reference");

test("día 1 y día 3 reutilizan tres unidades tras el regreso, sin trasiego directo ni renta por la suma seis", () => {
  const events = [event("day-one", 4), event("day-three", 6)], inventory = stock();
  const before = JSON.stringify({ events, inventory });
  const plan = analyze(events, inventory), row = reference(plan);
  assert.equal(row.demand, 6); assert.equal(row.baselineRequired, 3); assert.equal(row.required, 3);
  assert.equal(row.rental, 0); assert.equal(row.purchase, 0); assert.equal(row.warehouseReuseReduction, 3);
  assert.equal(row.calculationBasis, "occupied_intervals");
  assert.deepEqual(plan.candidates, []); assert.deepEqual(plan.selectedTransferIds, []);
  assert.equal(plan.routePolicy.pairs.some(pair => pair.fromEventId === "day-one" && pair.toEventId === "day-three" && pair.allowed), false);
  assert.equal(JSON.stringify({ events, inventory }), before);
  assert.equal(plan.events[0].sourceCells[1].value, 0);
  assert.ok(plan.events[0].sections[0].items.some(line => line.quantity === 0));
});

test("montaje del día 2 para evento del día 3 cuenta ocupación el día 2 y requiere cinco unidades si aún hay dos ocupadas", () => {
  const events = [event("day-one", 4, 2, { equipmentInAt: "2026-12-05T12:00" }),
    event("day-three", 6, 3, { setupAt: "2026-12-05T08:00" })];
  const inventory = stock();
  const routeEstimates = [{ fromPlace: "Sede day-one", toPlace: "Sede day-three", travelMinutes: 60, handlingMinutes: 120 }];
  const plan = analyze(events, inventory, { routeEstimates }), row = reference(plan);
  assert.equal(row.demand, 5); assert.equal(row.required, 5); assert.equal(row.capacity, 3); assert.equal(row.rental, 2);
  assert.equal(plan.selectedTransfers.length, 0);
  const candidate = plan.candidates.find(route => route.fromEventId === "day-one" && route.toEventId === "day-three");
  assert.ok(candidate); assert.equal(candidate.fromDate, "2026-12-04"); assert.equal(candidate.toDate, "2026-12-05");
  assert.equal(candidate.quantity, 2);
  const applied = analyze(events, inventory, { routeEstimates, selectedTransferIds: [candidate.id], expectedSnapshotId: plan.snapshotId });
  assert.equal(reference(applied).required, 3); assert.equal(reference(applied).rental, 0);
  assert.equal(applied.selectedTransfers.length, 1); assert.deepEqual(applied.invalidSelections, []);
});

test("el montaje temprano no genera renta si el equipo regresó y cumplió su preparación antes de necesitarse", () => {
  const plan = analyze([event("day-one", 4), event("day-three", 6, 3, { setupAt: "2026-12-05T08:00" })], stock());
  assert.equal(reference(plan).demand, 6); assert.equal(reference(plan).required, 3); assert.equal(reference(plan).rental, 0);
});

test("el regreso previsto vencido nunca libera una salida sin retorno físico registrado", () => {
  const first = event("day-one", 4);
  const inventory = stock("equipo", 3, [{ id: "physical-out", itemId: "current-reference", type: "salida", quantity: 3,
    sourceEventId: first.id, sourceDocumentId: first.warehouseDispatchId, dateTime: "2026-12-04T07:00" }]);
  const plan = analyze([first, event("day-three", 6)], inventory, { now: Date.parse("2026-12-05T18:00:00Z") });
  const row = reference(plan);
  assert.equal(row.required, 6); assert.equal(row.capacity, 3); assert.equal(row.rental, 3);
  assert.equal(plan.candidates.length, 0); assert.ok(row.planning.warnings.some(message => /regreso físico/.test(message)));
});

test("consumibles se acumulan entre días separados y compran el faltante después de consumo registrado y stock actual", () => {
  const first = event("day-one", 4), second = event("day-three", 6);
  const inventory = stock("consumible", 4, [{ itemId: "current-reference", type: "consumo", quantity: 1,
    sourceEventId: first.id, sourceDocumentId: first.warehouseDispatchId }]);
  const plan = analyze([first, second], inventory), row = reference(plan);
  assert.equal(row.demand, 6); assert.equal(row.alreadyConsumed, 1); assert.equal(row.remainingConsumption, 5);
  assert.equal(row.required, 5); assert.equal(row.available, 3); assert.equal(row.purchase, 2); assert.equal(row.rental, 0);
  assert.equal(row.calculationBasis, "cumulative_consumption"); assert.deepEqual(plan.candidates, []); assert.deepEqual(plan.rental, []);
});

for (const choice of ["rent", "purchase"]) test(`consumible vigente marcado ${choice} conserva el stock de Contabilidad y sólo compra el faltante`, () => {
  const events = [event("day-one", 4), event("day-three", 6)], inventory = stock("consumible", 4);
  for (const item of events.flatMap(event => event.sections[0].items).filter(item => item.id.startsWith("line-"))) item.procurementChoice = choice;
  const before = JSON.stringify({ events, inventory });
  const plan = analyze(events, inventory), row = reference(plan);
  assert.ok(row); assert.equal(row.itemType, "consumible"); assert.equal(row.required, 6); assert.equal(row.capacity, 4);
  assert.equal(row.purchase, 2); assert.equal(row.rental, 0); assert.equal(row.pending, false);
  assert.equal(row.procurementAdjustments.length, 2); assert.equal(row.procurementAdjustments[0].originalChoice, choice);
  assert.deepEqual(plan.candidates, []); assert.equal(JSON.stringify({ events, inventory }), before);
});

test("consumible externo explícito marcado rent se compra sin inventar existencia propia", () => {
  const input = event("external", 4);
  Object.assign(input.sections[0].items[0], { description: "Insumo externo declarado", warehouseInventoryId: "", itemType: "consumible", procurementChoice: "rent" });
  const plan = analyze([input], stock()), row = plan.rows.find(row => row.description === "Insumo externo declarado");
  assert.equal(row.procurementChoice, "purchase"); assert.equal(row.warehouseInventoryId, "");
  assert.equal(row.purchase, 3); assert.equal(row.rental, 0); assert.equal(row.capacity, 0); assert.deepEqual(plan.candidates, []);
});

test("clasificación sospechosa sigue pendiente aunque una línea consumible solicite renta", () => {
  const inventory = stock("consumible", 4); inventory.state.items[0].name = "Consola sintética de prueba";
  const input = event("review", 4); Object.assign(input.sections[0].items[0], { description: inventory.state.items[0].name, procurementChoice: "rent" });
  const plan = analyze([input], inventory), row = reference(plan);
  assert.equal(row.pendingClassification, true); assert.equal(row.pending, true); assert.equal(row.rental, null); assert.equal(row.purchase, null);
  assert.equal(plan.rental.length, 0); assert.equal(plan.purchase.length, 0); assert.equal(plan.candidates.length, 0);
});

test("identidad ambigua sin decisión no toma stock ni emite compra por una semejanza", () => {
  const inventory = stock("consumible", 4); inventory.state.items.push({ ...inventory.state.items[0], id: "different-physical-reference" });
  const input = event("ambiguous", 4); delete input.sections[0].items[0].warehouseInventoryId;
  const plan = analyze([input], inventory), row = plan.rows.find(row => row.description === "Referencia sintética de prueba");
  assert.equal(row.pendingIdentification, true); assert.equal(row.required, null); assert.equal(row.rental, null); assert.equal(row.purchase, null);
});

test("una decisión explícita de renta de equipo reutilizable permanece vigente", () => {
  const inventory = stock(), line = event("reusable", 4).sections[0].items[0];
  for (const choice of ["rent", "purchase"]) assert.equal(Engine.effectiveEquipmentProcurementChoice({ ...line, procurementChoice: choice }, inventory), choice);
});
