"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, copy, flush, deferred, response } = require("./helpers/equipment-draft-transfer-harness.cjs");

// Fresh synthetic agenda: a Thursday shipment supplies the Friday setup of a
// Saturday event; two Friday donors can supply only approved late complements.
function fixture() {
  const at = (day, clock) => `2026-12-${String(day).padStart(2, "0")}T${clock}`;
  const event = (id, day, requested, extra = {}) => ({ id, name: `Evento ${id}`, place: `Sede sintética ${id}`, date: at(day, "12:00").slice(0, 10), setupApplies: true,
    setupAt: at(day, "08:00"), startAt: at(day, "10:00"), endAt: at(day, "18:00"), teardownAt: at(day, "18:00"), equipmentInAt: at(14, "10:00"),
    sections: [{ title: "Cuadro sintético actual", notes: ["  Conservar nota literal  "], items: [...Object.entries(requested).map(([warehouseInventoryId, quantity]) => ({
      warehouseInventoryId, description: `Equipo sintético ${warehouseInventoryId}`, quantity
    })), { warehouseInventoryId: "zero", description: "Equipo sintético zero", quantity: 0 }] }], ...extra });
  const events = [event("A", 10, { a: 1, b: 1, unused: 1 }), event("B", 11, { c: 1 }), event("C", 11, { d: 1 }),
    event("DESTINO", 12, { a: 1, b: 1, c: 1, d: 1, supply: 3 }, { setupAt: at(11, "08:00"), startAt: at(12, "16:00") }),
    event("OTRO1", 11, { e: 1 }), event("OTRO2", 12, { f: 1 })];
  const inventory = { savedAt: "current-synthetic-reactive-cards", state: { items: ["a", "b", "c", "d", "unused", "supply", "zero", "e", "f"].map(id => ({
    id, name: `Equipo sintético ${id}`, category: "QA actual", itemType: id === "supply" ? "consumible" : "equipo", quantity: id === "zero" ? 0 : 1
  })), movements: [] } };
  const estimates = events.flatMap(from => events.filter(to => from.id !== to.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  return { events, inventory, estimates };
}
async function setup() {
  const input = fixture(), h = harness({ events: input.events, estimates: input.estimates });
  h.setStock(input.inventory); await h.api.show();
  await h.openEditor(); await h.click("[data-draft-select-none]"); await h.click("[data-draft-toggle-editor]");
  return h;
}
function targetCards(h) {
  return h.modal().querySelectorAll("[data-draft-recommendation]").filter(card => card.querySelector('[data-draft-header-completion="DESTINO"]'));
}
function cardFor(h, origin) {
  // A card body also names other accepted origins. Match only its own heading.
  const card = targetCards(h).find(entry => entry.querySelector(".equipment-draft-pair-choice")?.textContent.includes(`Evento ${origin} ·`));
  assert.ok(card, `Tarjeta propia ${origin} → DESTINO`); return card;
}
async function pair(h, origin, checked) {
  const input = cardFor(h, origin).querySelector("[data-draft-pair]");
  assert.notEqual(input.checked, checked); input.checked = checked; await input.emit("change"); await flush();
}
function coverage(h, expected, pending) {
  const cards = targetCards(h); assert.equal(cards.length, 3);
  for (const card of cards) {
    const header = card.querySelector('[data-draft-header-completion="DESTINO"]');
    assert.match(header.textContent, new RegExp(`Cubierto: ${expected}%.*Pendiente: ${pending}%`));
    assert.equal(Number(card.querySelector("progress").attributes.value), expected);
  }
}
function remaining(h, origin) {
  const card = cardFor(h, origin), inline = card.querySelector('[data-draft-remaining-inline="DESTINO"]');
  assert.ok(inline, `Faltante visible en ${origin}`);
  assert.equal(inline.parentElement, card, "el saldo se ve fuera del detalle plegado");
  assert.equal(inline.attributes.hidden, undefined); return inline;
}
async function complement(h, viaOrigin, donor) {
  const source = cardFor(h, viaOrigin).querySelector(`[data-draft-complete-destination="DESTINO"][data-draft-complement-source="${donor}"]`);
  assert.ok(source, `Donante ${donor} desde la tarjeta ${viaOrigin}`);
  await source.emit("click"); await flush();
  assert.ok(h.get("[data-draft-confirm-accept]"), "el complemento posterior al montaje exige aprobación");
  await h.click("[data-draft-confirm-accept]");
}

test("marcar principal y complemento actualiza todas las barras y mantiene el faltante accesible en cada tarjeta elegida", async () => {
  const h = await setup(), originalEvents = copy(h.events()), originalStock = copy(h.stock());
  coverage(h, 0, 100);
  await pair(h, "A", true); coverage(h, 50, 50);
  assert.match(remaining(h, "A").textContent, /Equipo sintético c/); assert.match(remaining(h, "A").textContent, /Equipo sintético d/);
  await complement(h, "A", "B"); coverage(h, 75, 25);
  for (const origin of ["A", "B"]) {
    const card = cardFor(h, origin); assert.equal(card.querySelector("[data-draft-pair]").checked, true);
    assert.ok(card.querySelector('[data-draft-complement-selector="DESTINO"]'));
    const pending = remaining(h, origin); assert.equal(pending.querySelectorAll("li").length, 1);
    assert.match(pending.textContent, /1\s*×.*Equipo sintético d/); assert.doesNotMatch(pending.textContent, /Equipo sintético (?:c|supply|zero)/);
  }
  assert.deepEqual(h.events(), originalEvents); assert.deepEqual(h.stock(), originalStock); assert.equal(h.updates.length, 0);
});

test("quitar un origen y editar a cero una línea recalcula barras y cantidades pendientes sin borrar el cuadro", async () => {
  const h = await setup(), originalEvents = copy(h.events()), originalStock = copy(h.stock());
  await pair(h, "A", true); await complement(h, "A", "B"); coverage(h, 75, 25);
  await pair(h, "B", false); coverage(h, 50, 50);
  assert.match(remaining(h, "A").textContent, /Equipo sintético c/); assert.match(remaining(h, "A").textContent, /Equipo sintético d/);
  if (h.get("[data-draft-editor]").hidden) await h.click("[data-draft-toggle-editor]");
  assert.equal(h.get("[data-draft-editor]").hidden, false);
  const plan = h.planFor(h.calls.at(-1));
  const index = plan.candidates.findIndex(route => route.fromEventId === "A" && route.toEventId === "DESTINO" && route.warehouseInventoryId === "a");
  assert.ok(index >= 0); h.get(`[data-draft-quantity="${index}"]`).value = "0";
  await h.click(`[data-draft-save-edit="${index}"]`); coverage(h, 25, 75);
  const pending = remaining(h, "A"); assert.equal(pending.querySelectorAll("li").length, 3);
  for (const id of ["a", "c", "d"]) assert.match(pending.textContent, new RegExp(`Equipo sintético ${id}`));
  await h.click("[data-draft-toggle-editor]"); await pair(h, "A", false); coverage(h, 0, 100);
  assert.equal(remaining(h, "A").querySelectorAll("li").length, 4);
  assert.deepEqual(h.events(), originalEvents); assert.deepEqual(h.stock(), originalStock); assert.equal(h.updates.length, 0);
});

test("completar desde la segunda tarjeta lleva a cien y vacía sólo el equipo pendiente en todas las tarjetas", async () => {
  const h = await setup(), originalEvents = copy(h.events()), originalStock = copy(h.stock());
  await pair(h, "A", true); await complement(h, "A", "B"); await complement(h, "B", "C"); coverage(h, 100, 0);
  for (const origin of ["A", "B", "C"]) {
    const card = cardFor(h, origin), pending = remaining(h, origin);
    assert.equal(card.querySelector("[data-draft-pair]").checked, true); assert.match(pending.textContent, /No falta equipo/i);
    assert.equal(pending.querySelectorAll("li").length, 0);
    assert.equal(card.querySelector('[data-draft-additional-items="DESTINO"]').querySelectorAll("li").length, 0);
    assert.equal(card.querySelector('[data-draft-complement-selector="DESTINO"]'), null);
    assert.ok(card.querySelector(".equipment-draft-consumables"), "la compra de insumos sigue aparte");
  }
  assert.deepEqual(h.events(), originalEvents); assert.deepEqual(h.stock(), originalStock); assert.equal(h.updates.length, 0);
});

test("durante el recálculo no presenta la barra anterior como cobertura actual y al resolver muestra el resultado validado", async () => {
  const h = await setup(); coverage(h, 0, 100);
  const gate = deferred(); let captured;
  h.responses.push(call => { captured = call; return gate.promise; });
  const input = cardFor(h, "A").querySelector("[data-draft-pair]"); input.checked = true;
  const waiting = input.emit("change"); await flush();
  assert.ok(captured);
  for (const card of targetCards(h)) {
    const header = card.querySelector('[data-draft-header-completion="DESTINO"]');
    assert.ok(header.querySelector("[data-draft-coverage-pending]"));
    assert.match(header.querySelector("[data-draft-coverage-pending]").textContent, /Recalculando/i);
    assert.equal(card.querySelector("progress").attributes.value, undefined);
    assert.doesNotMatch(header.textContent, /Cubierto: 0%/);
  }
  gate.resolve(response(h.planFor(captured))); await waiting; await flush(); coverage(h, 50, 50);
  for (const card of targetCards(h)) assert.equal(card.querySelector("[data-draft-coverage-pending]"), null);
  assert.equal(h.updates.length, 0);
});
