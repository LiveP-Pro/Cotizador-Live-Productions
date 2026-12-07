"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");

const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
function event(id, day, quantities, extra = {}) {
  return { id, name: `Evento ${id}`, place: `Sede ${id}`, setupApplies: true,
    setupAt: at(day, 8), startAt: at(day, 10), endAt: at(day, 20), equipmentInAt: at(20, 23),
    sections: [{ id: `seccion-${id}`, title: "Equipo sintético actual", items: Object.entries(quantities)
      .map(([warehouseInventoryId, quantity]) => ({ id: `linea-${warehouseInventoryId}`, warehouseInventoryId, description: `Referencia ${warehouseInventoryId}`, quantity })) }], ...extra };
}
function inventory(quantities, consumables = []) {
  return { savedAt: "inventario-sintetico-actual", state: { items: Object.entries(quantities).map(([id, quantity]) => ({
    id, name: `Referencia ${id}`, quantity, itemType: consumables.includes(id) ? "consumible" : "equipo" })), movements: [] } };
}
function options(events) {
  return { now: Date.parse("2026-11-20T12:00:00Z"), routeEstimates: events.flatMap(from => events.filter(to => to.id !== from.id)
    .map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 }))) };
}
const analyze = (events, stock, extra = {}) => Draft.analyze(events, stock, { ...options(events), ...extra });
const recommendedIds = plan => plan.routeBundles.filter(bundle => bundle.recommended).flatMap(bundle => bundle.recommendedTransferIds);
const line = (plan, id) => plan.rows.find(row => row.warehouseInventoryId === id);

test("dos cuadros complementarios solapados aportan únicamente el saldo exacto y se aplican juntos con un clic", () => {
  const events = [event("A", 8, { consola: 2, luz: 1 }), event("B", 8, { consola: 1, luz: 2 }), event("C", 9, { consola: 2, luz: 2 })];
  const stock = inventory({ consola: 3, luz: 3 }), original = JSON.stringify({ events, stock });
  const base = analyze(events, stock), incoming = base.routePolicy.incomingAllocations.filter(allocation => allocation.toEventId === "C");
  for (const id of ["consola", "luz"]) {
    assert.equal(incoming.reduce((sum, allocation) => sum + (allocation.quantityByReference[id] || 0), 0), 2,
      "el diagnóstico global tampoco debe contar una misma necesidad dos veces");
  }
  const partial = base.candidates.find(candidate => candidate.fromEventId === "B" && candidate.warehouseInventoryId === "luz");
  assert.equal(partial.maxQuantity, 2); assert.equal(partial.defaultQuantity, 1); assert.equal(partial.requestedQuantity, 1);
  const chosen = analyze(events, stock, { selectedTransferIds: recommendedIds(base) });
  assert.deepEqual(chosen.invalidSelections, []);
  assert.equal(chosen.selectedTransfers.filter(route => route.toEventId === "C" && route.warehouseInventoryId === "luz")
    .reduce((sum, route) => sum + route.quantity, 0), 2);
  assert.equal(line(chosen, "consola").rental, 0); assert.equal(line(chosen, "luz").rental, 0);
  assert.equal(JSON.stringify({ events, stock }), original);
});

test("una edición expresa conserva su cantidad y nunca autoriza exceder la demanda del destino", () => {
  const events = [event("A", 8, { consola: 2, luz: 1 }), event("B", 8, { consola: 1, luz: 2 }), event("C", 9, { consola: 2, luz: 2 })];
  const stock = inventory({ consola: 3, luz: 3 }), base = analyze(events, stock);
  const partial = base.candidates.find(candidate => candidate.fromEventId === "B" && candidate.warehouseInventoryId === "luz");
  const onlyB = analyze(events, stock, { selectedTransferIds: [partial.id], transferEdits: [{ id: partial.id, quantity: 2 }] });
  assert.deepEqual(onlyB.invalidSelections, []); assert.equal(onlyB.selectedTransfers[0].quantity, 2);
  const excessive = analyze(events, stock, { selectedTransferIds: recommendedIds(base), transferEdits: [{ id: partial.id, quantity: 2 }] });
  assert.ok(excessive.invalidSelections.some(problem => problem.code === "physical_conflict"));
  assert.equal(excessive.selectedTransfers.filter(route => route.warehouseInventoryId === "luz").length, 0);
  assert.equal(line(excessive, "luz").rental, null, "la combinación inválida queda pendiente y no acredita una renta reducida");
  assert.equal(line(excessive, "luz").action, "PENDIENTE");
});

test("la custodia se propaga por toda la semana mediante días consecutivos y no por la suma de los eventos", () => {
  const events = [event("A", 8, { consola: 2, luz: 1 }), event("B", 8, { consola: 1, luz: 2 }),
    event("C", 9, { consola: 2, luz: 2 }), event("D", 10, { consola: 2, luz: 2 }), event("E", 11, { consola: 2, luz: 2 })];
  const stock = inventory({ consola: 3, luz: 3 }), base = analyze(events, stock);
  const chosen = analyze(events, stock, { selectedTransferIds: recommendedIds(base) });
  assert.deepEqual(chosen.invalidSelections, []);
  assert.equal(chosen.selectedTransfers.length, 7);
  assert.equal(line(chosen, "consola").demand, 9); assert.equal(line(chosen, "consola").required, 3);
  assert.equal(line(chosen, "consola").rental, 0); assert.equal(line(chosen, "luz").rental, 0);
  assert.ok(chosen.candidates.every(candidate => candidate.dayDifference === 1));
  assert.ok(!chosen.candidates.some(candidate => candidate.fromEventId === "A" && ["D", "E"].includes(candidate.toEventId)));
  const reversed = analyze([...events].reverse(), stock);
  assert.deepEqual(reversed.routePolicy.incomingAllocations, base.routePolicy.incomingAllocations, "la lectura en otro orden no cambia el saldo ni inventa una ruta");
});

test("el montaje del segundo día mantiene ocupado el equipo hasta el evento del tercero", () => {
  const events = [event("origen", 8, { consola: 1 }),
    event("montaje", 9, { consola: 1 }, { startAt: at(10, 10), endAt: at(10, 20) }),
    event("simultaneo", 10, { consola: 1 }), event("siguiente", 11, { consola: 1 })];
  const stock = inventory({ consola: 1 }), base = analyze(events, stock);
  const toSetup = base.candidates.find(route => route.fromEventId === "origen" && route.toEventId === "montaje");
  assert.ok(toSetup); assert.equal(toSetup.toDate, "2026-12-09");
  assert.ok(!base.candidates.some(route => route.fromEventId === "montaje" && route.toEventId === "simultaneo"));
  assert.ok(!base.candidates.some(route => route.fromEventId === "origen" && route.toEventId === "simultaneo"));
  const chosen = analyze(events, stock, { selectedTransferIds: [toSetup.id] });
  assert.deepEqual(chosen.invalidSelections, []); assert.equal(line(chosen, "consola").rental, 2);
  const owned = line(chosen, "consola").planning.allocations.filter(allocation => allocation.source === "warehouse");
  assert.ok(owned.some(allocation => allocation.eventIds.includes("origen") && allocation.eventIds.includes("montaje")));
  assert.ok(!owned.some(allocation => allocation.eventIds.includes("montaje") && allocation.eventIds.includes("simultaneo")));
});

test("un solo evento consulta bodega y los consumibles de toda la semana únicamente generan compra", () => {
  const stock = inventory({ consola: 1, cinta: 4, cero: 0 }, ["cinta"]);
  const solo = analyze([event("solo", 8, { consola: 2, cinta: 3, cero: 0 })], stock);
  assert.equal(solo.candidates.length, 0); assert.equal(line(solo, "consola").rental, 1);
  assert.equal(line(solo, "cinta").purchase, 0); assert.equal(line(solo, "cero").action, "SIN USO (0)");
  const events = [8, 9, 10].map((day, index) => event(`evento-${index}`, day, { consola: 1, cinta: 3, cero: 0 }));
  const base = analyze(events, stock), chosen = analyze(events, stock, { selectedTransferIds: recommendedIds(base) });
  assert.equal(line(chosen, "cinta").demand, 9); assert.equal(line(chosen, "cinta").purchase, 5);
  assert.equal(line(chosen, "cinta").rental, 0); assert.equal(line(chosen, "cinta").action, "COMPRA");
  assert.ok(!chosen.candidates.some(candidate => ["cinta", "cero"].includes(candidate.warehouseInventoryId)));
  assert.ok(chosen.routePolicy.pairs.every(pair => !Object.hasOwn(pair.sharedVector, "cinta")));
});
