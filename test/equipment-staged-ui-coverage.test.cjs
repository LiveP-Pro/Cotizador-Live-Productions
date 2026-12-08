"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, copy, flush } = require("./helpers/equipment-draft-transfer-harness.cjs");
const Presentation = require("../equipment-transfer-presentation.js");
const Transfers = require("../equipment-draft-transfers.js");

function fixture({ r8Quantity = 1 } = {}) {
  const refs = Array.from({ length: 10 }, (_, index) => `r${index}`);
  const at = (day, time) => `2026-12-${day}T${time}`;
  function event(id, day, ids, extra = {}) {
    return { id, name: `Evento ${id}`, place: `Ubicación ${id}`, date: at(day, "12:00").slice(0, 10), setupApplies: true,
      setupAt: at(day, "08:00"), startAt: at(day, "12:00"), endAt: at(day, "20:00"), teardownAt: at(day, "21:00"), equipmentInAt: at("14", "12:00"),
      sourceCells: [{ sheet: id, ref: "A1", value: `Fuente literal ${id}` }, { sheet: id, ref: "A2", value: 0 }],
      sourceImport: { sourceName: "Archivo sintético actual", sourceBlockKey: id },
      sections: [{ id: `cuadro-${id}`, title: "Equipo", notes: [`Nota literal ${id}`], rows: [{ type: "note", description: `Nota ${id}` }],
        items: [...ids.map(id => ({ warehouseInventoryId: id, description: `Referencia ${id}`, quantity: id === "r8" ? r8Quantity : 1 })), { warehouseInventoryId: "cero", description: "Referencia cero", quantity: 0 }] }], ...extra };
  }
  const events = [event("A", "10", refs.slice(0, 8)), event("B", "11", refs.slice(8)),
    event("C", "12", refs, { setupAt: at("11", "08:00"), startAt: at("12", "16:00") }),
    event("D", "10", ["d"]), event("E", "11", ["e"]), event("F", "12", ["f"])];
  const estimates = events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  const stock = { savedAt: "Fuente actual sintética", state: { movements: [], items: [...refs, "cero", "d", "e", "f"].map(id => ({ id,
    name: id === "cero" ? "Referencia cero" : `Referencia ${id}`, quantity: id === "cero" ? 0 : id === "r8" ? r8Quantity : 1, itemType: "equipo" })) } };
  const h = harness({ events, estimates }); h.setStock(stock);
  return { h, events: copy(events), stock: copy(stock), refs };
}
function card(h, from, phase) {
  return h.modal().querySelectorAll("[data-draft-recommendation]").find(element => element.textContent.includes(`Evento ${from} ·`)
    && element.textContent.includes("Evento C ·") && (phase === "event" ? element.textContent.includes("Complemento antes del evento") : element.textContent.includes("Montaje ·")));
}
async function toggle(h, from = "B", phase = "event") {
  const element = card(h, from, phase); assert.ok(element, `${from}→C fase ${phase}`);
  const input = element.querySelector("[data-draft-pair]"); assert.ok(input); assert.equal(input.disabled, false);
  input.checked = !input.checked; await input.emit("change"); await flush();
}
function selectedPlan(h) { return h.calls.at(-1)?.body || {}; }
function contribution(element, from, percentage) {
  if(percentage.startsWith('Hasta '))return element.querySelectorAll('.equipment-draft-complement-selector').some(selector=>selector.querySelectorAll('li').some(line=>
    line.querySelector('.equipment-draft-complement-origin')?.textContent.includes(`Evento ${from}`)&&line.textContent.includes(`Aporta hasta ${percentage.slice(6)}`)));
  return element.querySelectorAll('.equipment-draft-header-contributions').some(host=>host.querySelectorAll('p').some(line=>
    line.textContent.includes(`desde Evento ${from}`)&&line.querySelector('strong')?.textContent===percentage));
}
async function acceptLate(h) {
  await toggle(h);
  assert.match(h.get("[data-draft-confirm-accept]").parentElement.parentElement.textContent, /Confirmar complemento posterior al montaje/);
  await h.click("[data-draft-confirm-accept]");
  if (h.get("[data-draft-verify-accept]")) await h.click("[data-draft-verify-accept]");
}

test("el montaje recibe 80% y la propuesta posterior al montaje explica el 20% restante sin duplicar eventos", async () => {
  const { h, events, stock } = fixture(); await h.api.show();
  const setup = card(h, "A", "setup"), late = card(h, "B", "event");
  assert.ok(setup); assert.ok(late);
  assert.match(setup.textContent, /Coincidencia del origen: 100%/);
  assert.ok(contribution(setup, "A", "80%")); assert.match(setup.textContent, /Cubierto: 80% · Pendiente: 20%/);
  assert.ok(contribution(setup, "B", "Hasta 20%"));
  assert.match(late.textContent, /después del montaje/); assert.match(late.textContent, /2026-12-12 16:00/);
  assert.equal(late.querySelector("[data-draft-pair]").checked, false);
  assert.match(h.get("[data-draft-totals]").textContent, /Tienes 6 eventos/);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});

for (const close of ["cancel", "close"]) test(`cancelar mediante ${close} no selecciona visualmente ni autoriza la entrega posterior al montaje`, async () => {
  const { h, events, stock } = fixture(); await h.api.show(); const before = copy(selectedPlan(h));
  await toggle(h); const confirmation = h.get("[data-draft-confirm-accept]"); assert.ok(confirmation);
  assert.match(confirmation.parentElement.parentElement.textContent, /1 × Referencia r8/);
  assert.match(confirmation.parentElement.parentElement.textContent, /1 × Referencia r9/);
  await h.click(`[data-draft-confirm-${close}]`);
  assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, false);
  assert.deepEqual(selectedPlan(h), before); assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});

test("aceptar el complemento completa el 100% y guardar aplica solo el plan de entrega sin modificar los cuadros fuente", async () => {
  const { h, events, stock } = fixture(); await h.api.show(); await acceptLate(h);
  assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, true);
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 100% · Pendiente: 0%/);
  assert.ok(contribution(card(h, "A", "setup"), "A", "80%")); assert.ok(contribution(card(h, "A", "setup"), "B", "20%"));
  assert.equal(h.updates.length, 0); assert.deepEqual(h.events(), events);
  const request = selectedPlan(h);
  assert.equal(request.deliveryAuthorizedTransferIds.length, 2);
  await h.click("[data-draft-apply]"); assert.ok(h.get("[data-draft-confirm-accept]"));
  await h.click("[data-draft-confirm-accept]");
  assert.equal(h.updates.length, 1);
  const after = h.events(), destination = after.find(event => event.id === "C");
  assert.equal(after.length, 6); assert.equal(new Set(after.map(event => event.id)).size, 6);
  assert.deepEqual(destination.equipmentDeliveryPlan.map(line => [line.warehouseInventoryId, line.quantity, line.phase]).sort(), [["r8", 1, "event"], ["r9", 1, "event"]]);
  assert.equal(destination.setupAt, "2026-12-11T08:00"); assert.equal(destination.startAt, "2026-12-12T16:00");
  for (const source of events) {
    const saved = after.find(event => event.id === source.id);
    assert.deepEqual(saved.sections, source.sections); assert.deepEqual(saved.sourceCells, source.sourceCells); assert.deepEqual(saved.sourceImport, source.sourceImport);
  }
  assert.deepEqual(h.stock(), stock);
  const view = Presentation.build(h.api.result(), after, { includeAlternatives: true });
  assert.equal(view.destinationCompletions.find(entry => entry.toEventId === "C").coveredPercentage, 100);
});

test("desmarcar y volver a elegir el complemento mantiene una sola llegada y no duplica el porcentaje", async () => {
  const { h } = fixture(); await h.api.show(); await acceptLate(h);
  await toggle(h);
  assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, false);
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 80% · Pendiente: 20%/);
  await toggle(h);
  if (h.get("[data-draft-confirm-accept]")) await h.click("[data-draft-confirm-accept]");
  assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, true);
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 100% · Pendiente: 0%/);
  const request = selectedPlan(h); assert.equal(new Set(request.selectedTransferIds).size, request.selectedTransferIds.length);
  assert.equal(request.deliveryAuthorizedTransferIds.length, 2);
  assert.equal(h.updates.length, 0);
});

test("cerrar el diálogo principal después de autorizar descarta selección y fases nuevas", async () => {
  const { h, events, stock } = fixture(); await h.api.show(); await acceptLate(h);
  await h.click("[data-draft-close]");
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0);
  await h.api.show(); assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, false);
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 80% · Pendiente: 20%/);
});

test("cancelar el complemento y aplicar el montaje no persiste permisos ni entregas posteriores", async () => {
  const { h, events } = fixture(); await h.api.show(); await toggle(h); await h.click("[data-draft-confirm-cancel]");
  await h.apply();
  assert.equal(h.updates.length, 1); assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0);
  assert.equal(h.api.result().selectedTransfers.some(route => route.fromEventId === "B"), false);
  assert.deepEqual(h.events().find(event => event.id === "C").equipmentDeliveryPlan || [], []);
  assert.deepEqual(h.events().find(event => event.id === "C").sections, events.find(event => event.id === "C").sections);
});

test("quitar una referencia editada del complemento conserva el saldo de 10% y solo entrega la referencia restante", async () => {
  const { h } = fixture(); await h.api.show(); await acceptLate(h);
  await card(h, "B", "event").querySelector("[data-draft-edit-pair]").emit("click"); await flush();
  const quantities = h.modal().querySelectorAll("[data-draft-quantity]"); assert.equal(quantities.length, 2);
  const index = quantities[0].dataset.draftQuantity; quantities[0].value = "0";
  await h.click(`[data-draft-save-edit="${index}"]`);
  assert.equal(h.get("[data-draft-confirm-accept]"), null, "reducir la entrega no añade una autorización mayor");
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 90% · Pendiente: 10%/);
  await h.apply();
  const destination = h.events().find(event => event.id === "C"); assert.equal(destination.equipmentDeliveryPlan.length, 1);
  assert.equal(destination.equipmentDeliveryPlan[0].quantity, 1);
  assert.equal(h.api.result().selectedTransfers.filter(route => route.fromEventId === "B").length, 1);
});

test("aplicar, reabrir y desmarcar elimina las entregas derivadas aprobadas al guardar", async () => {
  const { h, events, stock } = fixture(); await h.api.show(); await acceptLate(h); await h.apply();
  const saved = h.events().find(event => event.id === "C"); assert.ok(saved.equipmentDeliveryPlan.every(entry => entry.source === "approved-delivery"));
  await h.api.show(); assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, true);
  await toggle(h); assert.match(card(h, "A", "setup").textContent, /Cubierto: 80% · Pendiente: 20%/);
  assert.equal(selectedPlan(h).releasedDeliveryTransferIds.length, 2);
  await h.apply();
  assert.equal(h.events().find(event => event.id === "C").equipmentDeliveryPlan.length, 0);
  assert.equal(h.api.result().selectedTransfers.some(route => route.fromEventId === "B"), false);
  assert.deepEqual(h.events().find(event => event.id === "C").sections, events.find(event => event.id === "C").sections);
  assert.deepEqual(h.stock(), stock);
});

test("una sesión nueva conserva el horario parcial aprobado y puede quitarlo expresamente", async () => {
  const { h, stock } = fixture(); await h.api.show(); await acceptLate(h); await h.apply();
  const loadedEvents = h.events(), loadedDestination = copy(loadedEvents.find(event => event.id === "C"));
  const estimates = h.calls.at(-1).body.routeEstimates;
  const fresh = harness({ events: loadedEvents, estimates }); fresh.setStock(stock); await fresh.api.show();
  assert.deepEqual(fresh.events().find(event => event.id === "C"), loadedDestination);
  const newPlan = fresh.planFor(fresh.calls.at(-1));
  assert.equal(newPlan.eventDeliveryPlans.find(entry => entry.eventId === "C").equipmentDeliveryPlan.length, 2);
  assert.equal(newPlan.rows.find(row => row.warehouseInventoryId === "r8").rental, 0, "el montaje no debe reclamar antes de tiempo el complemento ya aprobado");
  await fresh.openEditor(); await fresh.click("[data-draft-select-none]"); await fresh.apply();
  assert.equal(fresh.events().find(event => event.id === "C").equipmentDeliveryPlan.length, 0);
});

test("aumentar una cantidad sobre lo confirmado pide la nueva cantidad exacta y cancelar conserva el aporte previo", async () => {
  const { h } = fixture({ r8Quantity: 2 }); await h.api.show();
  await card(h, "B", "event").querySelector("[data-draft-edit-pair]").emit("click"); await flush();
  let amount = h.modal().querySelectorAll("[data-draft-quantity]").find(input => input.attributes.max === "2"); assert.ok(amount);
  let index = amount.dataset.draftQuantity; amount.value = "1"; await h.click(`[data-draft-save-edit="${index}"]`);
  await acceptLate(h); assert.match(card(h, "A", "setup").textContent, /Cubierto: 95% · Pendiente: 5%/);
  amount = h.modal().querySelectorAll("[data-draft-quantity]").find(input => input.attributes.max === "2"); index = amount.dataset.draftQuantity;
  amount.value = "2"; const before = copy(selectedPlan(h)); await h.click(`[data-draft-save-edit="${index}"]`);
  const confirm = h.get("[data-draft-confirm-accept]"); assert.ok(confirm);
  assert.match(confirm.parentElement.parentElement.textContent, /2 × Referencia r8/);
  assert.doesNotMatch(confirm.parentElement.parentElement.textContent, /Referencia r9/);
  await h.click("[data-draft-confirm-cancel]");
  assert.deepEqual(selectedPlan(h), before); assert.match(card(h, "A", "setup").textContent, /Cubierto: 95% · Pendiente: 5%/);
  amount = h.modal().querySelectorAll("[data-draft-quantity]").find(input => input.attributes.max === "2"); index = amount.dataset.draftQuantity;
  amount.value = "2"; await h.click(`[data-draft-save-edit="${index}"]`); await h.click("[data-draft-confirm-accept]");
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 100% · Pendiente: 0%/);
  assert.equal(h.updates.length, 0);
});

test("la validación de entrega admite equipo actual identificado y conserva su aprobación sin alterar la fuente", () => {
  const { events, stock } = fixture(), event = events.find(event => event.id === "C");
  const raw = [{ warehouseInventoryId: "r8", quantity: 1, phase: "event", source: "approved-delivery", transferId: "draft-transfer-1234" }];
  const before = copy({ event, raw, stock }), result = Transfers.validateDeliveryPlan(event, raw, stock);
  assert.deepEqual(result, raw); assert.deepEqual({ event, raw, stock }, before);
  assert.deepEqual(Transfers.eventPatches([event], [{ eventId: event.id, equipmentDeliveryPlan: raw }])[0].equipmentDeliveryPlan, raw);
});

test("la validación rechaza cantidades excesivas, consumibles, desconocidos y fechas de entrega inventadas", () => {
  const { events, stock } = fixture(), event = events.find(event => event.id === "C");
  const valid = { warehouseInventoryId: "r8", quantity: 1, phase: "event" };
  for (const invalid of [{ ...valid, quantity: 0 }, { ...valid, quantity: -1 }, { ...valid, quantity: Infinity }, { ...valid, quantity: 2 },
    { ...valid, warehouseInventoryId: "desconocido" }, { ...valid, phase: "setup" }, { ...valid, deliveryNeededAt: "2026-12-12T20:00" }]) {
    assert.throws(() => Transfers.validateDeliveryPlan(event, [invalid], stock));
  }
  assert.throws(() => Transfers.validateDeliveryPlan(event, [valid, valid], stock), /supera/);
  const supplyStock = copy(stock); supplyStock.state.items.push({ id: "cinta", name: "Cinta", quantity: 10, itemType: "consumible" });
  const supplyEvent = copy(event); supplyEvent.sections[0].items.push({ warehouseInventoryId: "cinta", description: "Cinta", quantity: 1 });
  assert.throws(() => Transfers.validateDeliveryPlan(supplyEvent, [{ ...valid, warehouseInventoryId: "cinta" }], supplyStock), /identificado/);
});

test("el horario de liberación editado cambia los IDs y una sola confirmación autoriza las propuestas actuales", async () => {
  const { h, events, stock } = fixture(); await h.api.show();
  const before = h.planFor(h.calls.at(-1));
  const oldIds = before.candidates.filter(route => route.fromEventId === "B" && route.toEventId === "C").map(route => route.id);
  assert.equal(oldIds.length, 2);
  await card(h, "B", "event").querySelector("[data-draft-edit-pair]").emit("click"); await flush();
  const end = h.modal().querySelectorAll("[data-draft-event]").find(input => input.dataset.draftEvent === "1" && input.dataset.draftField === "endAt");
  assert.ok(end); end.value = "2026-12-11T22:00";
  h.modal().querySelectorAll("[data-draft-event]").find(input => input.dataset.draftEvent === "1" && input.dataset.draftField === "teardownAt").value = "2026-12-11T22:00";
  await toggle(h);
  const confirm = h.get("[data-draft-confirm-accept]"); assert.ok(confirm);
  const recalculated = h.planFor(h.calls.at(-1));
  const newIds = recalculated.candidates.filter(route => route.fromEventId === "B" && route.toEventId === "C").map(route => route.id);
  assert.equal(newIds.length, 2); assert.ok(newIds.every(id => !oldIds.includes(id)));
  assert.match(confirm.parentElement.parentElement.textContent, /1 × Referencia r8/);
  assert.match(confirm.parentElement.parentElement.textContent, /1 × Referencia r9/);
  await h.click("[data-draft-confirm-accept]");
  assert.equal(h.get("[data-draft-confirm-accept]"), null, "no debe pedir confirmar de nuevo los IDs anteriores a recalcular");
  assert.equal(h.get("[data-draft-verify-accept]"), null);
  assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, true);
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 100% · Pendiente: 0%/);
  assert.deepEqual(selectedPlan(h).deliveryAuthorizedTransferIds.sort(), newIds.sort());
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});

test("cancelar el nuevo destino posterior al montaje restaura el destino previo y sus liberaciones", async () => {
  const { h, stock } = fixture();
  const events = h.events(), destination = events.find(event => event.id === "D");
  Object.assign(destination, { date: "2026-12-12", setupAt: "2026-12-12T08:00", startAt: "2026-12-12T12:00", endAt: "2026-12-12T20:00", teardownAt: "2026-12-12T21:00" });
  destination.sections[0].items = ["r8", "r9"].map(id => ({ warehouseInventoryId: id, description: `Referencia ${id}`, quantity: 1 }));
  const plentiful = copy(stock); plentiful.state.items.filter(item => ["r8", "r9"].includes(item.id)).forEach(item => { item.quantity = 3; });
  h.setEvents(events); h.setStock(plentiful); await h.api.show();
  const oldCard = () => h.modal().querySelectorAll("[data-draft-recommendation]").find(element => {
    const label = element.querySelector("[data-draft-pair]")?.attributes["aria-label"] || "";
    return label.includes("Evento B") && label.includes("Evento D");
  });
  assert.ok(oldCard()); assert.equal(oldCard().querySelector("[data-draft-pair]").checked, true);
  const prior = copy(selectedPlan(h)); await toggle(h); assert.ok(h.get("[data-draft-confirm-accept]"));
  await h.click("[data-draft-confirm-cancel]");
  assert.equal(oldCard().querySelector("[data-draft-pair]").checked, true);
  assert.equal(card(h, "B", "event").querySelector("[data-draft-pair]").checked, false);
  assert.deepEqual(selectedPlan(h).selectedTransferIds.sort(), prior.selectedTransferIds.sort());
  assert.deepEqual(selectedPlan(h).releasedDeliveryTransferIds, prior.releasedDeliveryTransferIds);
  assert.equal(selectedPlan(h).deliveryAuthorizedTransferIds.length, 0);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), plentiful); assert.equal(h.updates.length, 0);
});

test("confirmar el complemento usa solo la cantidad que falta después de las llegadas ya elegidas", async () => {
  const { h, stock } = fixture({ r8Quantity: 2 }), events = h.events();
  events.find(event => event.id === "A").sections[0].items.push({ warehouseInventoryId: "r8", description: "Referencia r8", quantity: 1 });
  stock.state.items.find(item => item.id === "r8").quantity = 4;
  h.setEvents(events); h.setStock(stock); await h.api.show();
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 85% · Pendiente: 15%/);
  const preview = h.planFor(h.calls.at(-1));
  assert.equal(preview.candidates.find(route => route.fromEventId === "B" && route.warehouseInventoryId === "r8").maxQuantity, 2);
  await toggle(h);
  const confirmation = h.get("[data-draft-confirm-accept]"); assert.ok(confirmation);
  assert.match(confirmation.parentElement.parentElement.textContent, /1 × Referencia r8/);
  assert.doesNotMatch(confirmation.parentElement.parentElement.textContent, /2 × Referencia r8/);
  await h.click("[data-draft-confirm-accept]"); assert.equal(h.get("[data-draft-confirm-accept]"), null);
  assert.match(card(h, "A", "setup").textContent, /Cubierto: 100% · Pendiente: 0%/);
  const chosen = h.planFor(h.calls.at(-1)); assert.equal(chosen.invalidSelections.length, 0);
  assert.equal(chosen.selectedTransfers.find(route => route.fromEventId === "B" && route.warehouseInventoryId === "r8").quantity, 1);
  assert.equal(chosen.eventDeliveryPlans.find(entry => entry.eventId === "C").equipmentDeliveryPlan.find(entry => entry.warehouseInventoryId === "r8").quantity, 1);
  assert.equal(h.updates.length, 0); assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock);
});
