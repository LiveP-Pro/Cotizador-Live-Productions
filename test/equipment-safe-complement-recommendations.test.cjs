"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const at = (day, hour) => `2026-12-${day}T${hour}:00`;
const refs = Array.from({ length: 8 }, (_, index) => `actual-${index}`);
function event(id, day, quantities, extra = {}) {
  return { id, name: `Evento ${id}`, place: `Sede ${id}`, setupApplies: true, setupAt: at(day, "08"), startAt: at(day, "13"),
    endAt: at(day, "20"), equipmentInAt: at(23, "23"), sourceImport: { sourceName: "Fuente sintética actual", sourceBlockKey: id },
    sourceCells: [{ ref: "A1", value: 0 }, { ref: "A2", value: `Nota literal ${id}` }],
    sections: [{ id: `s-${id}`, title: "Equipo actual", items: Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId,
      description: warehouseInventoryId, quantity })) }], ...extra };
}
function fixture() {
  const events = [event("principal", 17, Object.fromEntries(refs.map(id => [id, 1]))), event("mayor-aporte", 18, { i: 1, j: 1, extra: 1 }),
    event("mayor-afinidad", 18, { j: 1 }), event("destino", 19, Object.fromEntries([...refs, "i", "j"].map(id => [id, 1])), { setupAt: at(18, "06") }),
    event("otro-destino", 19, { j: 1 }), event("sexto", 19, { z: 1 })];
  const inventory = { savedAt: "inventario-sintetico-actual", state: { items: [...refs, "i", "j", "extra", "z"].map(id => ({ id, name: id,
    quantity: id === "j" ? 2 : 1, itemType: "equipo" })), movements: [] } };
  return { events, inventory };
}
function options(events) { return { now: Date.parse("2026-12-01T12:00Z"), routeEstimates: events.flatMap(from => events.filter(to => from !== to)
  .map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 }))) }; }
const analyze = (data, extra = {}) => Draft.analyze(data.events, data.inventory, { ...options(data.events), ...extra });
function accepted(data, withApproved = false) {
  const base = analyze(data), routes = base.candidates.filter(route => route.fromEventId === "principal" && route.toEventId === "destino"
    || route.fromEventId === "mayor-afinidad" && route.toEventId === "otro-destino"
    || withApproved && route.fromEventId === "mayor-aporte" && route.toEventId === "destino" && route.warehouseInventoryId === "i");
  return analyze(data, { selectedTransferIds: routes.map(route => route.id) });
}
const recommendation = plan => plan.safeComplementRecommendations.find(entry => entry.toEventId === "destino");
function apply(data, current, rec) { return analyze(data, { selectedTransferIds: rec.selectedTransferIds, transferEdits: rec.transferEdits,
  deliveryAuthorizedTransferIds: rec.deliveryAuthorizedTransferIds, splitAuthorizedOrigins: rec.splitAuthorizedOrigins }); }

test("el mejor complemento cubre el saldo del destino, aunque otro origen tenga mayor afinidad", () => {
  const data = fixture(), before = JSON.stringify(data), plan = accepted(data), rec = recommendation(plan);
  assert.ok(rec); assert.equal(rec.fromEventId, "mayor-aporte"); assert.equal(rec.incrementalPercentage, 20);
  assert.equal(rec.coveredPercentageBefore, 80); assert.equal(rec.projectedCoveredPercentage, 100); assert.equal(rec.pendingPercentageAfter, 0);
  assert.deepEqual(rec.items.map(item => [item.warehouseInventoryId, item.quantity]).sort(), [["i", 1], ["j", 1]]);
  const alternatives = plan.routeBundles.filter(bundle => bundle.toEventId === "destino" && bundle.deliveryPhase === "event");
  assert.ok(alternatives.find(bundle => bundle.fromEventId === "mayor-afinidad").sourceCoverage > alternatives.find(bundle => bundle.fromEventId === "mayor-aporte").sourceCoverage);
  assert.equal(rec.baseSelectionSignature, plan.selectionSignature); assert.equal(rec.baselineSnapshotId, plan.snapshotId);
  assert.ok(plan.selectedTransferIds.every(id => rec.selectedTransferIds.includes(id)));
  assert.equal(JSON.stringify(data), before); assert.equal(plan.selectedTransfers.some(route => route.deliveryPhase === "event"), false);
  const applied = apply(data, plan, rec); assert.deepEqual(applied.invalidSelections, []);
  assert.equal(applied.selectedTransfers.filter(route => route.toEventId === "otro-destino")[0].quantity, 1);
  assert.equal(applied.rows.find(row => row.warehouseInventoryId === "j").rental, 0);
});

test("un plan parcial aprobado no oculta otras referencias pendientes de entrega posterior", () => {
  const data = fixture(); data.events[3].equipmentDeliveryPlan = [{ warehouseInventoryId: "i", quantity: 1, phase: "event", source: "approved-delivery" }];
  const plan = accepted(data, true), rec = recommendation(plan);
  assert.ok(plan.candidates.some(route => route.fromEventId === "mayor-aporte" && route.toEventId === "destino" && route.warehouseInventoryId === "j" && route.deliveryPhase === "event"));
  assert.ok(rec); assert.equal(rec.incrementalPercentage, 10); assert.equal(rec.coveredPercentageBefore, 90); assert.equal(rec.projectedCoveredPercentage, 100);
  assert.deepEqual(rec.items.map(item => item.warehouseInventoryId), ["j"]);
  const applied = apply(data, plan, rec); assert.deepEqual(applied.invalidSelections, []);
  assert.deepEqual(applied.eventDeliveryPlans.find(entry => entry.eventId === "destino").equipmentDeliveryPlan.map(entry => [entry.warehouseInventoryId, entry.quantity]).sort(), [["i", 1], ["j", 1]]);
});

test("el equipo ya enviado a otro destino no se promete de nuevo ni se fuerza un 100% inexistente", () => {
  const data = fixture(); data.events[1].sections[0].items = data.events[1].sections[0].items.filter(item => item.warehouseInventoryId !== "j");
  data.inventory.state.items.find(item => item.id === "j").quantity = 1;
  const plan = accepted(data), rec = recommendation(plan);
  assert.ok(rec); assert.equal(rec.fromEventId, "mayor-aporte"); assert.equal(rec.incrementalPercentage, 10);
  assert.equal(rec.projectedCoveredPercentage, 90); assert.equal(rec.pendingPercentageAfter, 10);
  assert.deepEqual(rec.items.map(item => item.warehouseInventoryId), ["i"]);
  const applied = apply(data, plan, rec); assert.deepEqual(applied.invalidSelections, []);
  assert.equal(applied.selectedTransfers.find(route => route.toEventId === "otro-destino").quantity, 1);
});

test("solo el saldo físico de un origen puede repartirse y exige autorización expresa de división", () => {
  const data = fixture(); data.events[1].sections[0].items = data.events[1].sections[0].items.filter(item => item.warehouseInventoryId === "i");
  data.events[2].sections[0].items[0].quantity = 2;
  data.events[3].equipmentDeliveryPlan = [{ warehouseInventoryId: "i", quantity: 1, phase: "event", source: "approved-delivery" }];
  const plan = accepted(data, true), rec = recommendation(plan);
  assert.ok(rec); assert.equal(rec.fromEventId, "mayor-afinidad"); assert.equal(rec.items[0].quantity, 1);
  assert.deepEqual(rec.requiredSplitAuthorizations, ["mayor-afinidad"]);
  const applied = apply(data, plan, rec); assert.deepEqual(applied.invalidSelections, []);
  assert.deepEqual(applied.selectedTransfers.filter(route => route.fromEventId === "mayor-afinidad").map(route => [route.toEventId, route.quantity]).sort(), [["destino", 1], ["otro-destino", 1]]);
  const withoutSplit = analyze(data, { selectedTransferIds: rec.selectedTransferIds, transferEdits: rec.transferEdits, deliveryAuthorizedTransferIds: rec.deliveryAuthorizedTransferIds });
  assert.ok(withoutSplit.invalidSelections.some(entry => entry.code === "split_confirmation_required"));
});

test("no se recomienda un complemento con tiempos sin verificar ni referencias bloqueadas", () => {
  const data = fixture(), opts = options(data.events), plan = accepted(data);
  const routeEstimates = opts.routeEstimates.filter(route => !["Sede mayor-aporte", "Sede mayor-afinidad"].includes(route.fromPlace) || route.toPlace !== "Sede destino");
  const unverified = analyze(data, { selectedTransferIds: plan.selectedTransferIds, routeEstimates });
  assert.equal(recommendation(unverified), undefined);
  const blocked = analyze(data, { selectedTransferIds: plan.selectedTransferIds, inventoryBlockReasons: [{ warehouseInventoryId: "i", reason: "Custodia pendiente de verificar" }] });
  const rec = recommendation(blocked); assert.ok(!rec || rec.items.every(item => item.warehouseInventoryId !== "i"));
});

test("cada edición previa y cada selección se conservan en la propuesta exacta y en su aplicación", () => {
  const data = fixture(), base = analyze(data), ids = base.candidates.filter(route => route.fromEventId === "principal" && route.toEventId === "destino"
    || route.fromEventId === "mayor-afinidad" && route.toEventId === "otro-destino").map(route => route.id);
  const old = base.candidates.find(route => route.fromEventId === "principal" && route.warehouseInventoryId === refs[0]);
  const plan = analyze(data, { selectedTransferIds: ids, transferEdits: [{ id: old.id, quantity: 1, note: "Conservar nota del camión principal" }] }), rec = recommendation(plan);
  assert.ok(rec); assert.equal(rec.transferEdits.find(edit => edit.id === old.id).note, "Conservar nota del camión principal");
  for (const route of plan.selectedTransfers) assert.equal(rec.transferEdits.find(edit => edit.id === route.id).quantity, route.quantity);
  const applied = apply(data, plan, rec); assert.deepEqual(applied.invalidSelections, []);
  for (const route of plan.selectedTransfers) {
    const retained = applied.selectedTransfers.find(entry => entry.id === route.id); assert.ok(retained); assert.equal(retained.quantity, route.quantity);
  }
});

test("una entrega ya seleccionada puede ampliarse solo por su saldo, manteniendo estable su ID", () => {
  const data = fixture();
  data.events[0].sections[0].items.push({ warehouseInventoryId: "i", description: "i", quantity: 1 });
  data.events[1].sections[0].items.find(item => item.warehouseInventoryId === "i").quantity = 3;
  data.events[3].sections[0].items.find(item => item.warehouseInventoryId === "i").quantity = 4;
  data.inventory.state.items.find(item => item.id === "i").quantity = 4;
  const base = analyze(data), late = base.candidates.find(route => route.fromEventId === "mayor-aporte" && route.toEventId === "destino" && route.warehouseInventoryId === "i");
  const ids = base.candidates.filter(route => route.fromEventId === "principal" && route.toEventId === "destino").map(route => route.id);
  const plan = analyze(data, { selectedTransferIds: [...ids, late.id], deliveryAuthorizedTransferIds: [late.id], transferEdits: [{ id: late.id, quantity: 1, note: "Entrega inicial" }] });
  assert.deepEqual(plan.invalidSelections, []);
  const rec = recommendation(plan), item = rec.items.find(item => item.warehouseInventoryId === "i");
  assert.equal(item.transferId, late.id); assert.equal(item.quantity, 2); assert.equal(item.totalQuantity, 3);
  assert.equal(rec.selectedTransferIds.filter(id => id === late.id).length, 1);
  assert.equal(rec.transferEdits.find(edit => edit.id === late.id).note, "Entrega inicial");
  const applied = apply(data, plan, rec); assert.deepEqual(applied.invalidSelections, []);
  assert.equal(applied.selectedTransfers.find(route => route.id === late.id).quantity, 3);
});

test("una salida física a otro evento impide prometer ese equipo como complemento propio", () => {
  const data = fixture();
  data.events[1].sections[0].items = data.events[1].sections[0].items.filter(item => item.warehouseInventoryId !== "j");
  data.inventory.state.items.find(item => item.id === "j").quantity = 1;
  data.events[5].sections[0].items.push({ warehouseInventoryId: "j", description: "j", quantity: 1 });
  data.events[5].equipmentOutAt = at(18, "06");
  data.inventory.state.movements.push({ id: "salida-fisica-actual", type: "salida", itemId: "j", quantity: 1, sourceEventId: "sexto", dateTime: at(18, "06") });
  const base = analyze(data), selectedTransferIds = base.candidates.filter(route => route.fromEventId === "principal" && route.toEventId === "destino").map(route => route.id);
  const plan = analyze(data, { selectedTransferIds }), rec = recommendation(plan);
  assert.ok(!rec || rec.items.every(item => item.warehouseInventoryId !== "j"));
  if (rec) { assert.equal(rec.projectedCoveredPercentage, 90); assert.equal(rec.pendingPercentageAfter, 10); }
});

function pendingTravel(data, optionsOverride = {}) {
  const base = analyze(data), selectedTransferIds = base.candidates.filter(route => route.fromEventId === "principal" && route.toEventId === "destino").map(route => route.id);
  const routeEstimates = options(data.events).routeEstimates.filter(route => route.fromPlace !== "Sede mayor-aporte" || route.toPlace !== "Sede destino");
  return analyze(data, { selectedTransferIds, routeEstimates, ...optionsOverride });
}
const conditional = plan => plan.conditionalComplementRecommendations.find(entry => entry.toEventId === "destino");

test("el mayor aporte pendiente de verificar se conserva separado del menor complemento ya verificado", () => {
  const data = fixture(), before = JSON.stringify(data), plan = pendingTravel(data);
  const pending = conditional(plan), ready = recommendation(plan);
  assert.ok(pending); assert.equal(pending.fromEventId, "mayor-aporte"); assert.equal(pending.incrementalPercentage, 20);
  assert.equal(pending.projectedCoveredPercentage, 100); assert.equal(pending.coveredPercentageBefore, 80);
  assert.equal(pending.validated, false); assert.equal(pending.inventoryValidated, true); assert.equal(pending.requiresTimeVerification, true);
  assert.equal(pending.status, "pending-travel"); assert.equal(pending.estimatedRoute.source, "estimate");
  assert.equal(pending.estimatedRoute.requiresConfirmation, true); assert.match(pending.limitationsReason, /pendiente de verificar/);
  assert.equal(ready.fromEventId, "mayor-afinidad"); assert.equal(ready.incrementalPercentage, 10);
  assert.equal(plan.selectedTransfers.length, 8); assert.ok(plan.selectedTransfers.every(route => route.fromEventId === "principal"));
  assert.ok(plan.eventDeliveryPlans.every(entry => entry.equipmentDeliveryPlan.length === 0));
  assert.equal(JSON.stringify(data), before);
});

test("confirmar tiempos convierte el complemento condicional en seguro sin aplicarlo automáticamente", () => {
  const data = fixture(), pending = pendingTravel(data), before = JSON.stringify(data);
  const verified = analyze(data, { selectedTransferIds: pending.selectedTransferIds });
  const ready = recommendation(verified);
  assert.ok(ready); assert.equal(ready.fromEventId, "mayor-aporte"); assert.equal(ready.incrementalPercentage, 20);
  assert.equal(ready.validated, true); assert.equal(ready.requiresTimeVerification, false);
  assert.equal(conditional(verified), undefined); assert.deepEqual(verified.selectedTransferIds, pending.selectedTransferIds);
  assert.equal(verified.selectedTransfers.some(route => route.deliveryPhase === "event"), false);
  assert.equal(JSON.stringify(data), before);
  assert.deepEqual(apply(data, verified, ready).invalidSelections, []);
});

test("un tiempo confirmado que no permite llegar elimina la propuesta anterior y no reduce renta", () => {
  const data = fixture(), pending = pendingTravel(data), proposal = conditional(pending);
  const routeEstimates = options(data.events).routeEstimates.map(route => route.fromPlace === "Sede mayor-aporte" && route.toPlace === "Sede destino"
    ? { ...route, travelMinutes: 2000 } : route);
  const impossible = analyze(data, { selectedTransferIds: pending.selectedTransferIds, routeEstimates });
  assert.equal(conditional(impossible), undefined);
  assert.ok(!impossible.safeComplementRecommendations.some(entry => entry.toEventId === "destino" && entry.fromEventId === "mayor-aporte"));
  assert.ok(!impossible.candidates.some(route => route.toEventId === "destino" && route.fromEventId === "mayor-aporte" && route.deliveryPhase === "event"));
  assert.deepEqual(impossible.selectedTransferIds, pending.selectedTransferIds);
  assert.ok(impossible.eventDeliveryPlans.every(entry => entry.equipmentDeliveryPlan.length === 0));
  const stale = analyze(data, { selectedTransferIds: proposal.selectedTransferIds, transferEdits: proposal.transferEdits,
    deliveryAuthorizedTransferIds: proposal.deliveryAuthorizedTransferIds, routeEstimates });
  assert.ok(stale.invalidSelections.some(entry => entry.code === "proposal_unavailable"));
  assert.equal(stale.selectedTransfers.some(route => route.deliveryPhase === "event"), false);
});

test("la recomendación condicional tampoco promete equipo que físicamente salió a otro evento", () => {
  const data = fixture();
  data.events[1].sections[0].items = data.events[1].sections[0].items.filter(item => item.warehouseInventoryId !== "j");
  data.inventory.state.items.find(item => item.id === "j").quantity = 1;
  data.events[5].sections[0].items.push({ warehouseInventoryId: "j", description: "j", quantity: 1 });
  data.events[5].equipmentOutAt = at(18, "06");
  data.inventory.state.movements.push({ id: "salida-actual-pendiente-viaje", type: "salida", itemId: "j", quantity: 1, sourceEventId: "sexto", dateTime: at(18, "06") });
  const plan = pendingTravel(data), pending = conditional(plan);
  assert.ok(!pending || pending.items.every(item => item.warehouseInventoryId !== "j"));
  if (pending) { assert.equal(pending.projectedCoveredPercentage, 90); assert.equal(pending.pendingPercentageAfter, 10); }
  assert.equal(plan.selectedTransfers.some(route => route.deliveryPhase === "event"), false);
});

test("una referencia ocupada no oculta el aporte útil del mismo origen y su saldo sigue pendiente", () => {
  const data = fixture();
  data.inventory.state.items.find(item => item.id === "j").quantity = 1;
  data.events[5].sections[0].items.push({ warehouseInventoryId: "j", description: "j", quantity: 1 });
  data.events[5].equipmentOutAt = at(18, "06");
  data.inventory.state.movements.push({ id: "salida-actual-referencia-bloqueada", type: "salida", itemId: "j", quantity: 1, sourceEventId: "sexto", dateTime: at(18, "06") });
  const before = JSON.stringify(data), plan = pendingTravel(data), pending = conditional(plan);
  assert.ok(pending); assert.equal(pending.fromEventId, "mayor-aporte");
  assert.deepEqual(pending.items.map(item => [item.warehouseInventoryId, item.quantity]), [["i", 1]]);
  assert.equal(pending.incrementalPercentage, 10); assert.equal(pending.projectedCoveredPercentage, 90); assert.equal(pending.pendingPercentageAfter, 10);
  assert.equal(pending.inventoryValidated, true); assert.equal(pending.validated, false);
  assert.equal(pending.requiresTimeVerification, true); assert.equal(plan.selectedTransfers.length, 8);
  assert.ok(plan.selectedTransfers.every(route => route.fromEventId === "principal"));
  assert.ok(plan.selectedTransferIds.every(id => pending.selectedTransferIds.includes(id)));
  assert.ok(plan.eventDeliveryPlans.every(entry => entry.equipmentDeliveryPlan.length === 0));
  assert.equal(JSON.stringify(data), before);
});

test("el selector conserva todos los orígenes viables aunque no sean el mejor complemento automático", () => {
  const data = fixture(), main = pendingTravel(data), before = JSON.stringify(data);
  const plan = analyze(data, { selectedTransferIds: main.selectedTransferIds });
  const choices = plan.safeComplementOptions.filter(entry => entry.toEventId === "destino");
  assert.deepEqual(choices.map(entry => [entry.fromEventId, entry.incrementalPercentage]).sort(), [["mayor-afinidad", 10], ["mayor-aporte", 20]]);
  assert.equal(recommendation(plan).fromEventId, "mayor-aporte");
  assert.equal(plan.conditionalComplementOptions.length, 0);
  assert.equal(new Set(choices.map(entry => JSON.stringify([entry.fromEventId, entry.toEventId, entry.deliveryPhase]))).size, choices.length);
  for (const choice of choices) {
    assert.equal(choice.validated, true); assert.equal(choice.inventoryValidated, true);
    assert.equal(choice.baseSelectionSignature, plan.selectionSignature); assert.equal(choice.baselineSnapshotId, plan.snapshotId);
    assert.ok(plan.selectedTransferIds.every(id => choice.selectedTransferIds.includes(id)));
    assert.equal(choice.deliveryPhase, "event"); assert.equal(choice.deliveryNeededAt, data.events[3].startAt);
  }
  assert.equal(plan.selectedTransfers.length, 8); assert.equal(JSON.stringify(data), before);
});

test("los orígenes pendientes de traslado también se exponen por separado sin aplicarlos", () => {
  const data = fixture(), main = pendingTravel(data);
  const routeEstimates = options(data.events).routeEstimates.filter(route => !["Sede mayor-aporte", "Sede mayor-afinidad"].includes(route.fromPlace) || route.toPlace !== "Sede destino");
  const plan = analyze(data, { selectedTransferIds: main.selectedTransferIds, routeEstimates });
  const pending = plan.conditionalComplementOptions.filter(entry => entry.toEventId === "destino");
  const ready = plan.safeComplementOptions.filter(entry => entry.toEventId === "destino");
  assert.deepEqual(pending.map(entry => [entry.fromEventId, entry.incrementalPercentage]).sort(), [["mayor-afinidad", 10], ["mayor-aporte", 20]]);
  assert.equal(ready.length, 0); assert.equal(conditional(plan).fromEventId, "mayor-aporte");
  for (const choice of pending) {
    assert.equal(choice.validated, false); assert.equal(choice.inventoryValidated, true); assert.equal(choice.requiresTimeVerification, true);
    assert.equal(choice.baseSelectionSignature, plan.selectionSignature); assert.equal(choice.baselineSnapshotId, plan.snapshotId);
    assert.ok(plan.selectedTransferIds.every(id => choice.selectedTransferIds.includes(id)));
  }
  assert.equal(plan.selectedTransfers.length, 8); assert.ok(plan.eventDeliveryPlans.every(entry => entry.equipmentDeliveryPlan.length === 0));
});

test("al elegir primero una alternativa los demás orígenes solo ofrecen el saldo pendiente real", () => {
  const data = fixture(), main = pendingTravel(data), initial = analyze(data, { selectedTransferIds: main.selectedTransferIds });
  const alternative = initial.safeComplementOptions.find(entry => entry.toEventId === "destino" && entry.fromEventId === "mayor-afinidad");
  const afterAlternative = apply(data, initial, alternative);
  assert.deepEqual(afterAlternative.invalidSelections, []);
  const remainder = afterAlternative.safeComplementOptions.find(entry => entry.toEventId === "destino" && entry.fromEventId === "mayor-aporte");
  assert.ok(remainder); assert.equal(remainder.coveredPercentageBefore, 90); assert.equal(remainder.incrementalPercentage, 10);
  assert.deepEqual(remainder.items.map(item => [item.warehouseInventoryId, item.quantity]), [["i", 1]]);
  assert.equal(remainder.projectedCoveredPercentage, 100); assert.equal(remainder.pendingPercentageAfter, 0);
  assert.ok(afterAlternative.selectedTransferIds.every(id => remainder.selectedTransferIds.includes(id)));
  const completed = apply(data, afterAlternative, remainder);
  assert.deepEqual(completed.invalidSelections, []);
  assert.equal(completed.selectedTransfers.filter(route => route.toEventId === "destino" && route.warehouseInventoryId === "j").reduce((sum, route) => sum + route.quantity, 0), 1);
  assert.equal(completed.safeComplementOptions.filter(entry => entry.toEventId === "destino").length, 0);
  assert.equal(completed.conditionalComplementOptions.filter(entry => entry.toEventId === "destino").length, 0);
});

test("sin unidades propias disponibles no aparece un origen elegible ni se fuerza cobertura completa", () => {
  const data = fixture();
  for (const item of data.inventory.state.items) if (["i", "j"].includes(item.id)) item.quantity = 0;
  const plan = pendingTravel(data);
  assert.equal(plan.safeComplementOptions.filter(entry => entry.toEventId === "destino").length, 0);
  assert.equal(plan.conditionalComplementOptions.filter(entry => entry.toEventId === "destino").length, 0);
  assert.equal(plan.safeComplementRecommendations.filter(entry => entry.toEventId === "destino").length, 0);
  assert.equal(plan.conditionalComplementRecommendations.filter(entry => entry.toEventId === "destino").length, 0);
  assert.equal(plan.selectedTransfers.length, 8); assert.ok(plan.selectedTransfers.every(route => route.fromEventId === "principal"));
  assert.ok(plan.eventDeliveryPlans.every(entry => entry.equipmentDeliveryPlan.length === 0));
});
