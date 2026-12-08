"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const Priority = require("../equipment-transfer-priority.cjs");
const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
function event(id, day, quantities, extra = {}) {
  return { id, name: `Evento ${id}`, place: `Lugar ${id}`, setupApplies: true, setupAt: at(day, 8), startAt: at(day, 12),
    endAt: at(day, 20), equipmentInAt: at(12, 23),
    sourceCells: [{ sheet: id, ref: "A1", value: 0 }, { sheet: id, ref: "A2", value: "Nota literal actual" }],
    sections: [{ title: "Equipo sintético actual", items: Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({
      id: `${id}-${warehouseInventoryId}`, description: warehouseInventoryId, warehouseInventoryId, quantity })) }], ...extra };
}
const inventory = quantities => ({ savedAt: "prueba-actual-sintetica", state: { items: Object.entries(quantities).map(([id, quantity]) => ({
  id, name: id, quantity, itemType: id === "supply" ? "consumible" : "equipo" })), movements: [] } });
const options = events => ({ now: Date.parse("2026-12-01T12:00Z"), routeEstimates: events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({
  fromPlace: from.place, toPlace: to.place, travelMinutes: 20, handlingMinutes: 10 })) ) });
const analyze = (events, stock, extra = {}) => Draft.analyze(events, stock, { ...options(events), ...extra });
const recommended = plan => plan.routeBundles.filter(bundle => bundle.recommended);
const recommendationOptions = plan => ({ selectedTransferIds: recommended(plan).flatMap(bundle => bundle.recommendedTransferIds),
  transferEdits: recommended(plan).flatMap(bundle => bundle.recommendedTransferIds.map(id => ({ id,
    quantity: plan.candidates.find(route => route.id === id).recommendedQuantity }))) });

test("la renta real evitada vence a una afinidad mayor que solo ahorra una unidad de la misma referencia", () => {
  const events = [event("origin", 5, { a: 10, b: 1, c: 1, d: 1, zero: 0, supply: 2 }),
    event("high-affinity", 6, { a: 1, b: 1, c: 1, d: 1, supply: 1 }),
    event("rent-reduction", 6, { a: 10, supply: 3 })];
  const stock = inventory({ a: 10, b: 2, c: 2, d: 2, zero: 0, supply: 2 });
  const before = JSON.stringify({ events, stock }), plan = analyze(events, stock);
  assert.equal(plan.routePolicy.primaryDestinations[0].toEventId, "high-affinity", "la afinidad anterior se conserva como comparación, no manda la nueva selección");
  assert.deepEqual(recommended(plan).map(bundle => bundle.toEventId), ["rent-reduction"]);
  const target = recommended(plan)[0];
  assert.equal(target.sourceCoverage, .25);
  assert.deepEqual(target.rentalBenefitByReference, [{ warehouseInventoryId: "a", before: 11, after: 1, reduction: 10 }]);
  assert.equal(target.recommendationBasis.incrementalCoverage, 1);
  assert.equal(plan.recommendationPolicy.optimal, false);
  assert.equal(plan.selectedTransfers.length, 0, "recomendar no acredita ni ejecuta la ruta");
  const selected = analyze(events, stock, recommendationOptions(plan));
  assert.equal(selected.rows.find(row => row.warehouseInventoryId === "a").rental, 1);
  assert.equal(selected.rows.find(row => row.warehouseInventoryId === "supply").purchase, 4);
  assert.equal(selected.rows.find(row => row.warehouseInventoryId === "zero").demand, 0);
  assert.equal(JSON.stringify({ events, stock }), before, "no cambia fuente, ceros, notas, inventario ni movimientos");
});

test("una elección explícita conserva su destino y sus cantidades aunque otra alternativa evite más renta", () => {
  const events = [event("origin", 5, { a: 10, b: 1, c: 1 }), event("chosen", 6, { a: 1, b: 1, c: 1 }), event("more-saving", 6, { a: 10 })];
  const stock = inventory({ a: 10, b: 2, c: 2 }), base = analyze(events, stock);
  const route = base.candidates.find(route => route.fromEventId === "origin" && route.toEventId === "chosen" && route.warehouseInventoryId === "a");
  const selected = analyze(events, stock, { selectedTransferIds: [route.id], transferEdits: [{ id: route.id, quantity: 1 }] });
  assert.deepEqual(selected.selectedTransfers.map(entry => [entry.id, entry.toEventId, entry.quantity]), [[route.id, "chosen", 1]]);
  assert.equal(selected.invalidSelections.length, 0);
  assert.equal(selected.recommendationPolicy.primaryDestinations.filter(entry => entry.fromEventId === "origin").length, 0);
  assert.ok(selected.routeBundles.filter(bundle => bundle.fromEventId === "origin").every(bundle => !bundle.recommended));
});

test("las recomendaciones simultáneas se revalidan juntas y no asignan dos veces la misma unidad propia", () => {
  const events = [event("origin-a", 5, { gear: 1 }), event("origin-b", 5, { gear: 1 }), event("destination", 6, { gear: 2 })];
  const stock = inventory({ gear: 1 }), base = analyze(events, stock), choices = recommendationOptions(base);
  assert.equal(choices.selectedTransferIds.length, 1);
  const result = analyze(events, stock, choices);
  assert.equal(result.invalidSelections.length, 0);
  assert.equal(result.selectedTransfers.reduce((sum, route) => sum + route.quantity, 0), 1);
  assert.ok(result.rows.every(row => !row.planning.physicalConflict));
});

test("una recomendación con traslado pendiente nunca se marca lista ni se aplica automáticamente", () => {
  const events = [event("origin", 5, { gear: 1 }), event("destination", 6, { gear: 1 })];
  const result = analyze(events, inventory({ gear: 1 }), { routeEstimates: [] });
  assert.equal(result.selectedTransfers.length, 0);
  assert.equal(recommended(result).length, 0);
  const proposal = result.recommendationPolicy.primaryDestinations[0];
  assert.equal(proposal.requiresTimeVerification, true);
  assert.equal(result.rows[0].rental, 1);
});

test("el montaje del día dos es destino único del evento del día tres y los saltos no compiten por ahorro", () => {
  const events = [event("thursday", 5, { gear: 2 }), event("saturday-setup-friday", 6, { gear: 2 }, {
    startAt: at(7, 12), endAt: at(7, 20) }), event("saturday-direct", 7, { gear: 2 })];
  const plan = analyze(events, inventory({ gear: 2 }));
  assert.deepEqual(recommended(plan).filter(bundle => bundle.fromEventId === "thursday").map(bundle => bundle.toEventId), ["saturday-setup-friday"]);
  assert.equal(plan.events.length, 3);
  assert.equal(plan.rows[0].demand, 6);
  assert.ok(!plan.recommendationPolicy.primaryDestinations.some(entry => entry.fromEventId === "thursday" && entry.toEventId === "saturday-direct"));
});

test("la comparación acotada no presenta como elegido un origen cuyas alternativas quedaron pendientes", () => {
  const row = { id: "gear", warehouseInventoryId: "gear", itemType: "equipo", required: 201, capacity: 1,
    eventQuantities: Object.fromEntries(["origin", ...Array.from({ length: 300 }, (_, index) => `d${index}`)].map(id => [id, 1])) };
  const candidates = Array.from({ length: 300 }, (_, index) => ({ id: `c${index}`, fromEventId: "origin", toEventId: `d${index}`,
    warehouseInventoryId: "gear", quantity: 1, maxQuantity: 1 }));
  const bundles = candidates.map(route => ({ ...route, id: `b${route.id}`, status: "ready", timing: { requiredMinutes: 30 }, commonItems: [] }));
  let calls = 0;
  const result = Priority.evaluate({ events: [], rows: [row], candidates, bundles, selected: [], actualTransfers: [], scenario: { rows: [row] },
    calculate: () => { calls += 1; return { rows: [{ ...row, required: 200 }], invalidTransfers: [] }; } });
  assert.equal(calls, result.simulationBudget);
  assert.equal(result.complete, false);
  assert.deepEqual(result.deferredOrigins, ["origin"]);
  assert.equal(result.primaryDestinations.length, 0);
  assert.ok(bundles.every(bundle => !bundle.recommended));
});

test("las capas de renta evitan un ciclo de prioridades al comparar tres alternativas con referencias diferentes", () => {
  for (const names of [["a", "b", "c"], ["z", "a", "m"], ["n", "z", "a"]]) {
    const [strong, weak, complementary] = names;
    const rows = [{ id: "gear", warehouseInventoryId: "gear", itemType: "equipo", required: 200, capacity: 100,
      eventQuantities: { origin: 10, [strong]: 10, [weak]: 1 } },
    { id: "light", warehouseInventoryId: "light", itemType: "equipo", required: 200, capacity: 100,
      eventQuantities: { origin: 1, [complementary]: 2 } }];
    const candidates = [[strong, "gear", 2], [weak, "gear", 1], [complementary, "light", 1]].map(([toEventId, warehouseInventoryId, quantity]) => ({
      id: `candidate-${toEventId}`, fromEventId: "origin", toEventId, warehouseInventoryId, quantity, maxQuantity: quantity }));
    const bundles = candidates.map(route => ({ ...route, id: `bundle-${route.toEventId}`, status: "ready", timing: { requiredMinutes: 30 }, commonItems: [] }));
    const result = Priority.evaluate({ events: [], rows, candidates, bundles, selected: [], actualTransfers: [], scenario: { rows },
      calculate: selected => ({ invalidTransfers: [], rows: rows.map(row => ({ ...row,
        required: row.required - selected.filter(route => route.warehouseInventoryId === row.warehouseInventoryId).reduce((sum, route) => sum + route.quantity, 0) })) }) });
    assert.equal(result.primaryDestinations[0].toEventId, complementary,
      "la opción débil dominada no debe ganar por crear un ciclo cobertura/dominancia ni por su nombre");
    assert.equal(bundles.find(bundle => bundle.toEventId === weak).recommendationBasis.rank, 3);
  }
});
