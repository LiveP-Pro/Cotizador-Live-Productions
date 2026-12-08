"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Engine = require("../equipment-event-store.cjs");
const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
const event = (id, day, quantities, extra = {}) => ({ id, name: id, place: `Sede ${id}`, setupApplies: true,
  setupAt: at(day, 8), startAt: at(day, 12), endAt: at(day, 20), equipmentInAt: at(12, 23),
  sections: [{ title: "Equipo de prueba actual", items: Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({
    id: `${id}-${warehouseInventoryId}`, warehouseInventoryId, description: warehouseInventoryId, quantity })) }], ...extra });
const inventory = q => ({ state: { items: Object.entries(q).map(([id, quantity]) => ({ id, name: id, quantity, itemType: "equipo" })), movements: [] } });
const options = events => ({ now: Date.parse("2026-12-01T12:00Z"), routeEstimates: events.flatMap(from => events.filter(to => from.id !== to.id).map(to => ({
  fromPlace: from.place, toPlace: to.place, travelMinutes: 20, handlingMinutes: 10 }))) });
function physical(result) {
  return { invalid: result.invalidTransfers, rows: result.rows.map(row => ({ id: row.id, required: row.required, capacity: row.capacity,
    missing: row.missing, pendingLogistics: row.pendingLogistics, physicalConflict: row.planning.physicalConflict,
    mandatoryShortage: row.planning.mandatoryShortage })).sort((a, b) => a.id.localeCompare(b.id)) };
}

test("el escenario interno conserva el cálculo real y la custodia del motor completo en 40 agendas actuales sintéticas", () => {
  let seed = 481516;
  const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  for (let sample = 0; sample < 40; sample += 1) {
    const events = Array.from({ length: 4 + random(4) }, (_, index) => event(`e${index}`, 5 + Math.floor(index / 2),
      { gear: random(4), light: random(4), cable: random(4) }, random(3) ? {} : { equipmentInAt: at(6 + Math.floor(index / 2), 1) }));
    const stock = inventory({ gear: 1 + random(6), light: 1 + random(6), cable: 1 + random(6) }), opts = options(events);
    const baseline = Engine.calculateEquipmentAvailability(events, stock, opts);
    const routes = baseline.rows.flatMap(row => row.planning.alternativeRoutes.slice(0, 2).map((route, index) => ({
      id: `fixed-${row.id}-${index}`, fromEventId: route.fromEventId, toEventId: route.toEventId, status: "confirmed", provisional: true,
      travelMinutes: route.travelMinutes, handlingMinutes: route.handlingMinutes,
      items: [{ warehouseInventoryId: row.warehouseInventoryId, quantity: Math.min(1, route.quantity) }] })));
    const transfers = routes.filter(() => random(2));
    const before = JSON.stringify({ events, stock, opts, transfers });
    const full = Engine.calculateEquipmentAvailability(events, stock, { ...opts, transfers });
    const fast = Engine.calculateEquipmentCustodyScenario(events, stock, { ...opts, transfers });
    assert.deepEqual(physical(fast), physical(full), `agenda ${sample}`);
    assert.equal(JSON.stringify({ events, stock, opts, transfers }), before);
  }
});

test("el escenario interno conserva entregas tardías autorizadas sin duplicar montaje y evento", () => {
  const events = [event("origin", 5, { gear: 2 }), event("destination", 5, { gear: 2 }, {
    startAt: at(6, 12), endAt: at(6, 20), equipmentDeliveryPlan: [{ warehouseInventoryId: "gear", quantity: 1, phase: "event" }] })];
  const stock = inventory({ gear: 2 }), opts = { ...options(events), transfers: [{ id: "accepted-late", fromEventId: "origin", toEventId: "destination",
    deliveryPhase: "event", deliveryNeededAt: at(6, 12), travelMinutes: 20, handlingMinutes: 10, status: "confirmed", provisional: true,
    items: [{ warehouseInventoryId: "gear", quantity: 1 }] }] };
  const full = Engine.calculateEquipmentAvailability(events, stock, opts), fast = Engine.calculateEquipmentCustodyScenario(events, stock, opts);
  assert.deepEqual(physical(fast), physical(full));
  assert.equal(fast.rows[0].quantity, 4);
});

test("el índice dirigido conserva cero, normalización y rechazo de rutas duplicadas en cualquier orden", () => {
  const events = [event("a", 5, { gear: 1 }), event("b", 6, { gear: 1 })];
  events[0].place = "  SÉDE   A "; events[1].place = "Sede B";
  const routes = [{ fromPlace: "sede a", toPlace: "SEDE B", travelMinutes: 0, handlingMinutes: 0 },
    { fromPlace: "sede b", toPlace: "sede a", travelMinutes: 77, handlingMinutes: 13 }];
  const plan = Engine.calculateEquipmentAvailability(events, inventory({ gear: 1 }), { now: Date.parse("2026-12-01T12:00Z"), routeEstimates: routes });
  const route = plan.rows[0].planning.alternativeRoutes[0];
  assert.equal(route.travelMinutes, 0); assert.equal(route.handlingMinutes, 0);
  for (const estimates of [[...routes, { ...routes[0], travelMinutes: 99 }], [{ ...routes[0], travelMinutes: 99 }, ...routes]]) {
    assert.throws(() => Engine.calculateEquipmentAvailability(events, inventory({ gear: 1 }), { routeEstimates: estimates }), /tiempos repetidos/);
  }
  assert.equal(Engine.logisticsRouteTiming(events[1], events[0], { routeEstimates: routes }).travelMinutes, 77);
});

test("ninguna clave JSON activa el cálculo interno ni oculta las comparaciones del API normal", () => {
  const events = [event("a", 5, { gear: 1 }), event("b", 6, { gear: 1 })];
  const plan = Engine.calculateEquipmentAvailability(events, inventory({ gear: 1 }), { ...options(events), fixedCustodyScenario: true, custodyOnly: true });
  assert.ok(plan.logistics.routePolicy.pairs.length > 0);
  assert.ok(plan.rows[0].planning.alternativeRoutes.length > 0);
});
