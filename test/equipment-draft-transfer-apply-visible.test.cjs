"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { harness, fixtureEvents, fixtureInventory, deferred, response, flush, copy } = require("./helpers/equipment-draft-transfer-harness.cjs");
const Presentation = require("../equipment-transfer-presentation.js");
function unverified() {
  const events = fixtureEvents(); events.forEach((event, index) => { event.place = `Ubicación nueva ${index}`; });
  return harness({ events, estimates: [] });
}
async function verify(h) { await h.click("[data-draft-apply]"); await h.click("[data-draft-verify-accept]"); }

test("guardar y aplicar verifica la propuesta visible y sólo después de aceptar actualiza renta y encabezados", async () => {
  const h = unverified(), stock = copy(h.stock()); await h.api.show();
  assert.equal(h.get("[data-draft-apply]").textContent, "Guardar y aplicar trasiego");
  assert.match(h.get("[data-draft-routes]").textContent, /verificar traslado/i);
  assert.equal(h.calls.at(-1).body.selectedTransferIds.length, 0);
  await h.click("[data-draft-apply]");
  assert.ok(h.get("[data-draft-verify-accept]")); assert.equal(h.get('[data-draft-verify-travel="0"]').value, "60");
  assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  await h.click("[data-draft-verify-accept]");
  assert.ok(h.get("[data-draft-confirm-accept]")); assert.equal(h.calls.at(-1).body.selectedTransferIds.length, 2);
  assert.equal(h.api.selection().selectedTransferIds.length, 0, "la revisión todavía no guarda la elección");
  await h.click("[data-draft-confirm-accept]");
  assert.equal(h.updates.length, 1); assert.equal(h.api.isOpen(), false); assert.equal(h.api.selection().selectedTransferIds.length, 2);
  assert.equal(h.api.result().rows[0].rental, 0); assert.deepEqual(h.stock(), stock);
  const headers = Presentation.summaryHeaders(h.api.result(), h.events());
  assert.equal(headers[0].transfers[0].otherEventId, "event-1"); assert.match(headers[0].transfers[0].label, /Trasega a/);
  assert.equal(headers[1].transfers.length, 2); assert.equal(headers[2].transfers[0].otherEventId, "event-1");
  assert.ok(h.calls.every(call => call.body.mode === "plan"), "aplicar no escribe movimientos ni reservas");
});

test("cancelar o cerrar la revisión de minutos conserva el archivo y no confirma estimaciones", async () => {
  for (const action of ["[data-draft-confirm-cancel]", "[data-draft-confirm-close]"]) {
    const h = unverified(), before = copy(h.events()); await h.api.show(); const calls = h.calls.length;
    await h.click("[data-draft-apply]"); h.get('[data-draft-verify-travel="0"]').value = "5"; await h.click(action);
    assert.equal(h.calls.length, calls); assert.equal(h.updates.length, 0); assert.equal(h.api.selection().routeEstimates.length, 0);
    assert.equal(h.api.selection().selectedTransferIds.length, 0); assert.deepEqual(h.events(), before);
    await h.click("[data-draft-close]"); assert.equal(h.api.isOpen(), false);
  }
});

test("minutos vacíos, negativos o fraccionarios no se convierten en tiempos válidos", async () => {
  for (const value of ["", "-1", "0.5"]) {
    const h = unverified(); await h.api.show(); await h.click("[data-draft-apply]"); const calls = h.calls.length;
    h.get('[data-draft-verify-travel="0"]').value = value; await h.click("[data-draft-verify-accept]");
    assert.match(h.get("[data-draft-verify-status]").textContent, /minutos enteros/); assert.equal(h.calls.length, calls);
    assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  }
});

test("los minutos que no caben entre eventos dejan la propuesta sin aplicar", async () => {
  const h = unverified(); await h.api.show(); await h.click("[data-draft-apply]");
  h.get('[data-draft-verify-travel="0"]').value = "9999"; await h.click("[data-draft-verify-accept]");
  assert.equal(h.get("[data-draft-confirm-accept]"), null); assert.match(h.get("[data-draft-status]").textContent, /todavía no es viable/);
  assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
});

test("una fuente o permiso cambiado durante la verificación impide seleccionar y guardar", async () => {
  for (const change of [h => h.setStock(fixtureInventory(1)), h => h.setPermission(false)]) {
    const h = unverified(); await h.api.show(); await h.click("[data-draft-apply]"); const calls = h.calls.length; change(h);
    await h.click("[data-draft-verify-accept]"); assert.match(h.get("[data-draft-verify-status]").textContent, /cambiaron/);
    assert.equal(h.calls.length, calls); assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  }
});

test("cerrar durante el cálculo verificado no transfiere la selección a otro modal", async () => {
  const h = unverified(); await h.api.show(); await h.click("[data-draft-apply]");
  const gate = deferred(); h.responses.push(gate.promise); const accepting = h.get("[data-draft-verify-accept]").emit("click"); await flush();
  const call = h.calls.at(-1); h.api.close(); await h.api.show(); const newer = h.modal();
  gate.resolve(response(h.planFor(call))); await accepting; await flush();
  assert.equal(h.modal(), newer); assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  assert.equal(h.get("[data-draft-confirm-accept]"), null);
});

test("quitar todos después de aplicar elimina las marcas sin volver a elegir recomendaciones", async () => {
  const h = unverified(); await h.api.show(); await verify(h); await h.click("[data-draft-confirm-accept]");
  await h.api.show(); await h.openEditor(); await h.click("[data-draft-select-none]"); await h.click("[data-draft-apply]");
  assert.equal(h.get("[data-draft-verify-accept]"), null); assert.match(h.get(".equipment-draft-confirm").textContent, /Se quitarán los trasiegos/);
  await h.click("[data-draft-confirm-accept]"); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  assert.ok(Presentation.summaryHeaders(h.api.result(), h.events()).every(header => !header.transfers.length));
  assert.equal(h.api.result().rows[0].rental, 6);
});

test("verificar no salta del día uno al tres ni convierte consumibles en trasiego", async () => {
  const h = unverified(), events = h.events(), stock = h.stock();
  stock.state.items.push({ id: "current-supply", name: "Insumo sintético", itemType: "consumible", quantity: 1 });
  events.forEach(event => event.sections[0].items.push({ warehouseInventoryId: "current-supply", description: "Insumo sintético", quantity: 1 }));
  h.setEvents(events); h.setStock(stock); await h.api.show(); await verify(h); await h.click("[data-draft-confirm-accept]");
  const result = h.api.result(); assert.equal(result.selectedTransfers.length, 2);
  assert.ok(result.selectedTransfers.every(route => route.warehouseInventoryId === "synthetic-unit"));
  assert.ok(!result.selectedTransfers.some(route => route.fromEventId === "event-0" && route.toEventId === "event-2"));
  assert.equal(result.rows.find(row => row.warehouseInventoryId === "current-supply").purchase, 2);
});

test("guardar directamente conserva una cantidad reducida, su nota y los minutos editados antes de verificar", async () => {
  const h = unverified(); h.setEvents(h.events().slice(0, 2)); await h.api.show(); await h.openEditor();
  h.get('[data-draft-quantity="0"]').value = "1"; h.get('[data-draft-note="0"]').value = "Una unidad revisada";
  h.get('[data-draft-travel="0"]').value = "90"; h.get('[data-draft-handling="0"]').value = "40";
  await h.click("[data-draft-apply]");
  assert.equal(h.get('[data-draft-verify-travel="0"]').value, "90"); assert.equal(h.get('[data-draft-verify-handling="0"]').value, "40");
  await h.click("[data-draft-verify-accept]"); await h.click("[data-draft-confirm-accept]");
  assert.equal(h.api.result().selectedTransfers[0].quantity, 1); assert.equal(h.api.result().selectedTransfers[0].note, "Una unidad revisada");
  assert.equal(h.api.selection().transferEdits[0].quantity, 1); assert.equal(h.api.selection().routeEstimates[0].travelMinutes, 90);
});

test("un plan mixto permite aplicar la ruta lista y luego agregar expresamente la recomendación pendiente", async () => {
  const events = fixtureEvents().slice(0, 2); events.forEach((event, index) => { event.place = `Ubicación ${index}`; });
  const extra = copy(events); extra.forEach((event, index) => {
    event.id = `extra-${index}`; event.place = `Otro lugar ${index}`;
    event.sections[0].items = [{ warehouseInventoryId: "other-current", description: "Otro equipo sintético", quantity: 3 }];
  });
  const h = harness({ events: [...events, ...extra], estimates: [{ fromPlace: "Ubicación 0", toPlace: "Ubicación 1", travelMinutes: 30, handlingMinutes: 30 }] });
  const stock = h.stock(); stock.state.items.push({ id: "other-current", name: "Otro equipo sintético", itemType: "equipo", quantity: 3 }); h.setStock(stock);
  await h.api.show(); await h.apply(); assert.equal(h.api.selection().selectedTransferIds.length, 1);
  await h.api.show();
  const pending = h.modal().querySelectorAll("[data-draft-recommendation]").find(card => /verificar traslado/i.test(card.textContent));
  const action = pending.querySelector("[data-draft-review-recommendation]"); assert.ok(action);
  await action.emit("click"); assert.equal(h.modal().querySelectorAll("[data-draft-verify-travel]").length, 1);
  await h.click("[data-draft-verify-accept]");
  assert.equal(h.get("[data-draft-confirm-accept]"), null, "verificar un par sólo lo elige en borrador");
  assert.equal(h.api.selection().selectedTransferIds.length, 1);
  assert.equal(h.updates.length, 1);
  await h.click("[data-draft-apply]"); await h.click("[data-draft-confirm-accept]");
  assert.equal(h.api.selection().selectedTransferIds.length, 2); assert.equal(h.api.result().invalidSelections.length, 0);
  assert.ok(h.api.result().rows.every(row => row.rental === 0)); assert.equal(h.updates.length, 2);
});
