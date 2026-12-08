"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { harness, copy, flush } = require("./helpers/equipment-draft-transfer-harness.cjs");

function fixture(pendingTravel = false) {
  const event = (id, day, a, b) => ({ id, name: `Ensayo ${id}`, place: `Sede ${id}`, setupApplies: true,
    setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`, endAt: `2026-12-0${day}T20:00`, equipmentInAt: "2026-12-09T12:00",
    sourceCells: [{ ref: "A1", value: id }, { ref: "A2", value: 0 }], sections: [{ title: "Equipo actual sintético", notes: ["Nota conservada"],
      items: [["a", a], ["b", b]].map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, description: `Equipo ${warehouseInventoryId}`, quantity })) }] });
  // The validated primary B → C uses a:4, b:2. The older unconstrained
  // allocation defaults to b:1 for the same candidate, so omitting an exact
  // quantity from the request silently changes the visible shipment.
  const events = [event("A", 5, 0, 3), event("B", 5, 4, 3), event("C", 6, 4, 2), event("D", 6, 2, 3)];
  const stock = { savedAt: "QA-current", state: { items: [["a", 5], ["b", 4]].map(([id, quantity]) => ({ id, name: `Equipo ${id}`, itemType: "equipo", quantity })), movements: [] } };
  const estimates = pendingTravel ? [] : events.flatMap(from => events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 10, handlingMinutes: 10 })));
  const h = harness({ events, estimates }); h.setStock(stock); return { h, events: copy(events), stock: copy(stock) };
}
function card(h) {
  return h.modal().querySelectorAll("[data-draft-recommendation]").find(element => {
    const label = element.querySelector("[data-draft-pair]")?.attributes["aria-label"] || "";
    return label.includes("Ensayo B · Sede B") && label.includes("Ensayo C · Sede C");
  });
}
function plan(h) { return h.planFor(h.calls.at(-1)); }
function assertExactChosen(h) {
  const selected = plan(h).selectedTransfers.filter(route => route.fromEventId === "B" && route.toEventId === "C");
  assert.deepEqual(selected.map(route => [route.warehouseInventoryId, route.quantity]).sort(), [["a", 4], ["b", 2]]);
  const body = h.calls.at(-1).body;
  for (const route of selected) assert.equal(body.transferEdits.find(edit => edit.id === route.id)?.quantity, route.quantity,
    "el pedido fija la cantidad visible aunque coincida con el máximo del candidato");
  assert.equal(plan(h).invalidSelections.length, 0);
}

test("abrir el trasiego fija las cantidades recomendadas aunque otro reparto previo use un default menor", async () => {
  const { h, events, stock } = fixture(); await h.api.show();
  assertExactChosen(h);
  const selectedRequest = h.calls.at(-1), withoutExplicitQuantities = h.planFor({ ...selectedRequest, body: { ...selectedRequest.body, transferEdits: [] } });
  assert.equal(withoutExplicitQuantities.selectedTransfers.find(route => route.fromEventId === "B" && route.toEventId === "C" && route.warehouseInventoryId === "b").quantity, 1,
    "la fuente sintética reproduce el default anterior distinto sin exigir equipo comprometido en otro evento");
  assert.equal(card(h).querySelector("[data-draft-pair]").checked, true);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});

test("quitar y volver a seleccionar el par conserva las dos unidades visibles en vez de bajar a una", async () => {
  const { h, events, stock } = fixture(); await h.api.show(); assertExactChosen(h);
  let input = card(h).querySelector("[data-draft-pair]"); input.checked = false; await input.emit("change"); await flush();
  assert.equal(plan(h).selectedTransfers.some(route => route.fromEventId === "B" && route.toEventId === "C"), false);
  input = card(h).querySelector("[data-draft-pair]"); input.checked = true; await input.emit("change"); await flush();
  assertExactChosen(h);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});

test("verificar el traslado y seleccionar fija la carga exacta sin sustituirla por un default previo", async () => {
  const { h, events, stock } = fixture(true); await h.api.show();
  assert.equal(plan(h).selectedTransfers.length, 0);
  const input = card(h).querySelector("[data-draft-pair]"); input.checked = true; await input.emit("change"); await flush();
  assert.ok(h.get('[data-draft-verify-travel="0"]'));
  h.get('[data-draft-verify-travel="0"]').value = "10"; h.get('[data-draft-verify-handling="0"]').value = "10";
  await h.click("[data-draft-verify-accept]");
  assertExactChosen(h);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});
