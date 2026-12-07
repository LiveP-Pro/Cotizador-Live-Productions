"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const Engine = require("../equipment-event-store.cjs");
const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
function event(id, day, quantities, extra = {}) {
  return { id, name: `Evento ${id}`, place: `Lugar ${id}`, setupApplies: true,
    setupAt: at(day, 8), startAt: at(day, 12), endAt: at(day, 20), equipmentInAt: at(20, 23),
    sections: [{ id: `s-${id}`, title: "Equipo sintético actual", notes: ["Origen sin cambios"], items: Object.entries(quantities)
      .map(([warehouseInventoryId, quantity]) => ({ id: `l-${warehouseInventoryId}`, warehouseInventoryId, description: `Referencia ${warehouseInventoryId}`, quantity })) }], ...extra };
}
function stock(quantities = { consola: 1, luces: 10, consumible: 1 }) {
  return { savedAt: "inventario-actual-sintetico", state: { items: Object.entries(quantities)
    .map(([id, quantity]) => ({ id, name: `Referencia ${id}`, quantity, itemType: id === "consumible" ? "consumible" : "equipo" })), movements: [] } };
}
function fixture() {
  return [event("jueves", 10, { consola: 1, luces: 8 }), event("viernes", 11, { luces: 2 }),
    event("celebracion", 12, { consola: 1, luces: 10 }, { setupAt: at(11, 9) })];
}
function options(events) {
  return { now: Date.parse("2026-12-01T12:00Z"), routeEstimates: events.flatMap(from => events.filter(to => from !== to)
    .map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 }))) };
}
const analyze = (events, inventory, extra = {}) => Draft.analyze(events, inventory, { ...options(events), ...extra });
const row = (plan, id) => plan.rows.find(entry => entry.warehouseInventoryId === id);
function chosen(events = fixture(), inventory = stock(), edits = {}) {
  const base = analyze(events, inventory), routes = base.candidates.filter(candidate => candidate.toEventId === "celebracion");
  const late = routes.filter(candidate => candidate.deliveryPhase === "event");
  const result = analyze(events, inventory, { selectedTransferIds: routes.map(candidate => candidate.id),
    deliveryAuthorizedTransferIds: late.map(candidate => candidate.id), ...edits });
  return { base, result, late, routes };
}
function applyPlans(events, plan, approved = false) {
  return events.map(event => ({ ...structuredClone(event), equipmentDeliveryPlan: plan.eventDeliveryPlans.find(entry => entry.eventId === event.id).equipmentDeliveryPlan
    .map(entry => ({ ...entry, ...(approved ? { source: "approved-delivery" } : {}) })) }));
}

test("se propone el complemento viernes a sábado sin autorizarlo ni liberar el montaje del viernes", () => {
  const events = fixture(), inventory = stock(), before = JSON.stringify({ events, inventory });
  const base = analyze(events, inventory), late = base.candidates.find(candidate => candidate.fromEventId === "viernes" && candidate.toEventId === "celebracion");
  assert.equal(late.deliveryPhase, "event"); assert.equal(late.deliveryNeededAt, at(12, 12));
  assert.equal(late.requiresDeliveryConfirmation, true); assert.equal(late.dayDifference, 1);
  assert.equal(late.recommended, false); assert.equal(base.selectedTransfers.length, 0);
  assert.equal(row(base, "luces").demand, 20); assert.equal(row(base, "luces").rental, 10);
  assert.equal(JSON.stringify({ events, inventory }), before);
});

test("una entrega posterior seleccionada sin confirmación no cambia las reservas", () => {
  const events = fixture(), inventory = stock(), base = analyze(events, inventory);
  const late = base.candidates.find(candidate => candidate.deliveryPhase === "event");
  const plan = analyze(events, inventory, { selectedTransferIds: [late.id] });
  assert.ok(plan.invalidSelections.some(entry => entry.code === "delivery_confirmation_required"));
  assert.equal(plan.selectedTransfers.length, 0);
  assert.equal(plan.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan.length, 0);
});

test("el principal y el complemento autorizado completan el destino sin sumar demanda ni rentar el mismo equipo", () => {
  const { result, late } = chosen();
  assert.deepEqual(result.invalidSelections, []); assert.equal(result.selectedTransfers.length, 3);
  assert.equal(row(result, "luces").demand, 20); assert.equal(row(result, "luces").required, 10); assert.equal(row(result, "luces").rental, 0);
  assert.equal(row(result, "consola").rental, 0);
  const arrivals = row(result, "luces").reservations.filter(entry => entry.eventId === "celebracion");
  assert.deepEqual(arrivals.map(entry => entry.quantity), [8, 2]);
  assert.equal(new Set(arrivals.map(entry => entry.reservationId)).size, 2);
  assert.equal(arrivals[0].setupAt, at(11, 9)); assert.equal(arrivals[1].setupAt, at(12, 12));
  const selected = result.selectedTransfers.find(entry => entry.id === late[0].id);
  assert.equal(selected.requiresDeliveryConfirmation, false); assert.equal(selected.deliveryConfirmed, true);
  assert.equal(selected.transfer.deliveryPhase, "event"); assert.equal(selected.transfer.deliveryNeededAt, at(12, 12));
  const bundle = result.routeBundles.find(entry => entry.deliveryPhase === "event");
  assert.equal(bundle.requiresDeliveryConfirmation, false); assert.equal(bundle.comparison.deliveryConfirmed, true);
});

test("una cantidad tardía parcial conserva en montaje todo el resto y calcula el faltante real", () => {
  const events = fixture(), inventory = stock(), base = analyze(events, inventory), late = base.candidates.find(entry => entry.deliveryPhase === "event");
  const { result } = chosen(events, inventory, { transferEdits: [{ id: late.id, quantity: 1 }] });
  assert.deepEqual(result.invalidSelections, []);
  assert.equal(row(result, "luces").rental, 1);
  assert.deepEqual(row(result, "luces").reservations.filter(entry => entry.eventId === "celebracion").map(entry => entry.quantity), [9, 1]);
  assert.equal(result.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan[0].quantity, 1);
});

test("desmarcar el borrador revierte únicamente sus entregas y conserva la fuente original", () => {
  const events = fixture(), inventory = stock(), { result } = chosen(events, inventory);
  const withDraft = applyPlans(events, result), before = JSON.stringify(withDraft);
  const cleared = analyze(withDraft, inventory, { selectedTransferIds: [] });
  assert.equal(cleared.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan.length, 0);
  assert.equal(row(cleared, "luces").demand, 20); assert.equal(row(cleared, "luces").rental, 10);
  assert.equal(JSON.stringify(withDraft), before);
});

test("una autorización guardada sobrevive a una nueva sesión y no se duplica al seleccionar de nuevo la ruta", () => {
  const events = fixture(), inventory = stock(), { result } = chosen(events, inventory);
  const saved = applyPlans(events, result, true), reopened = analyze(saved, inventory);
  const plan = reopened.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan;
  assert.equal(plan.length, 1); assert.equal(plan[0].source, "approved-delivery"); assert.equal(plan[0].quantity, 2);
  const late = reopened.candidates.find(entry => entry.deliveryPhase === "event");
  assert.ok(late); assert.equal(late.requiresDeliveryConfirmation, false);
  assert.equal(late.authorizedQuantity, 2, "la ruta ya aprobada conserva su límite explícito aunque no tenga una ampliación pendiente");
  const reselected = analyze(saved, inventory, { selectedTransferIds: [late.id] });
  assert.deepEqual(reselected.invalidSelections, []);
  assert.equal(reselected.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan.reduce((sum, entry) => sum + entry.quantity, 0), 2);
});

test("quitar expresamente una autorización guardada restaura su montaje", () => {
  const events = fixture(), inventory = stock(), { result, late } = chosen(events, inventory);
  const saved = applyPlans(events, result, true);
  const released = analyze(saved, inventory, { releasedDeliveryTransferIds: [late[0].id] });
  assert.equal(released.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan.length, 0);
  assert.equal(row(released, "luces").rental, 10);
});

test("el plan de entrega rechaza consumibles, identidades desconocidas y cantidades superiores al evento", () => {
  for (const [id, quantity, pattern] of [["consumible", 1, /no consumible/], ["desconocido", 1, /identificado/], ["luces", 11, /superan/]]) {
    const events = fixture(); events[2].equipmentDeliveryPlan = [{ warehouseInventoryId: id, quantity, phase: "event" }];
    assert.throws(() => analyze(events, stock()), pattern);
  }
  const events = fixture(); events[2].equipmentDeliveryPlan = [{ warehouseInventoryId: "luces", quantity: 1, phase: "event", neededAt: at(13, 8) }];
  assert.throws(() => analyze(events, stock()), /fecha independiente/);
});

test("el inicio del evento sigue siendo un límite físico estricto y no se permite saltar días", () => {
  const events = fixture(); events[1].endAt = at(12, 13);
  const base = analyze(events, stock());
  assert.ok(!base.candidates.some(entry => entry.fromEventId === "viernes" && entry.deliveryPhase === "event"));
  assert.ok(!base.candidates.some(entry => entry.fromEventId === "jueves" && entry.deliveryPhase === "event"));
});

test("dos fases de la misma referencia pueden continuar al día siguiente sin duplicar unidades físicas", () => {
  const events = fixture(); events.push(event("domingo", 13, { consola: 1, luces: 10 }));
  const inventory = stock(), base = analyze(events, inventory), late = base.candidates.filter(entry => entry.fromEventId === "viernes" && entry.toEventId === "celebracion" && entry.deliveryPhase === "event");
  const phaseOne = analyze(events, inventory, { selectedTransferIds: base.candidates.filter(entry => entry.toEventId === "celebracion").map(entry => entry.id), deliveryAuthorizedTransferIds: late.map(entry => entry.id) });
  const withPlan = applyPlans(events, phaseOne, true), next = analyze(withPlan, inventory);
  const routes = next.candidates.filter(entry => entry.toEventId === "celebracion" || entry.fromEventId === "celebracion" && entry.toEventId === "domingo");
  const result = analyze(withPlan, inventory, { selectedTransferIds: routes.map(entry => entry.id) });
  assert.deepEqual(result.invalidSelections, []); assert.equal(row(result, "luces").demand, 30);
  assert.equal(row(result, "luces").rental, 0); assert.equal(row(result, "luces").required, 10);
  assert.equal(result.selectedTransfers.filter(entry => entry.fromEventId === "celebracion" && entry.warehouseInventoryId === "luces").reduce((sum, entry) => sum + entry.quantity, 0), 10);
});

test("una entrega aprobada persiste con su fase y un trasiego tardío sin autorización no se puede guardar", t => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-phases-test-")); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const events = fixture(), inventory = stock(), { result, late } = chosen(events, inventory);
  const saved = applyPlans(events, result, true), store = Engine.createEquipmentEventStore({ directory, now: () => Date.parse("2026-12-01T00:00Z") });
  saved.forEach(entry => store.putEvent(entry.id, { event: entry }));
  const normalized = store.readEvents().events.find(entry => entry.id === "celebracion");
  assert.equal(normalized.equipmentDeliveryPlan[0].source, "approved-delivery");
  const transfer = result.selectedTransfers.find(entry => entry.id === late[0].id).transfer;
  store.putTransfer("entrega-tardia", { ...transfer, id: "entrega-tardia" }, "QA", inventory);
  assert.equal(store.readTransfers().transfers[0].deliveryPhase, "event");
  const other = Engine.createEquipmentEventStore({ directory: path.join(directory, "sin-plan"), now: () => Date.parse("2026-12-01T00:00Z") });
  events.forEach(entry => other.putEvent(entry.id, { event: entry }));
  assert.throws(() => other.putTransfer("sin-autorizacion", { ...transfer, id: "sin-autorizacion" }, "QA", inventory), /fase de entrega/);
});

test("la identidad de una entrega parcial permanece estable al guardar y liberar su autorización", () => {
  const events = fixture(); events[1].sections[0].items[0].quantity = 10;
  const inventory = stock({ consola: 1, luces: 18 }), base = analyze(events, inventory), late = base.candidates.find(entry => entry.deliveryPhase === "event");
  assert.equal(late.maxQuantity, 10);
  const result = analyze(events, inventory, { selectedTransferIds: base.candidates.filter(entry => entry.toEventId === "celebracion").map(entry => entry.id),
    deliveryAuthorizedTransferIds: [late.id], transferEdits: [{ id: late.id, quantity: 2 }] });
  assert.deepEqual(result.invalidSelections, []);
  const saved = applyPlans(events, result, true), reopened = analyze(saved, inventory);
  const after = reopened.candidates.find(entry => entry.deliveryPhase === "event");
  assert.equal(after.maxQuantity, 10); assert.equal(after.authorizedQuantity, 2); assert.equal(after.requiresDeliveryConfirmation, true);
  assert.equal(after.id, late.id);
  const released = analyze(saved, inventory, { releasedDeliveryTransferIds: [after.id] });
  assert.equal(released.eventDeliveryPlans.find(entry => entry.eventId === "celebracion").equipmentDeliveryPlan.length, 0);
});
