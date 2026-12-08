"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const View = require("../equipment-transfer-presentation.js");
const copy = value => JSON.parse(JSON.stringify(value));
const now = Date.parse("2026-11-25T12:00Z");
function fixture() {
  const items = [
    { id: "a", name: "Unidad física A", quantity: 10, itemType: "equipo" },
    { id: "b", name: "Unidad física B", quantity: 10, itemType: "equipo" },
    { id: "c", name: "Unidad física C", quantity: 10, itemType: "equipo" },
    { id: "supply", name: "Insumo de un uso", quantity: 10, itemType: "consumible" }
  ];
  const event = (id, day, quantities, extra = {}) => ({ id, name: `Evento sintético ${id}`, place: `Sede sintética ${id}`, date: `2026-11-${day}`,
    setupAt: `2026-11-${day}T08:00`, startAt: `2026-11-${day}T12:00`, endAt: `2026-11-${day}T20:00`, equipmentInAt: "2026-11-30T10:00",
    sourceCells: [{ sheet: id, ref: "A1", value: 0 }, { sheet: id, ref: "B1", value: "Nota literal actual" }],
    sections: [{ title: "Equipo actual", items: Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, quantity,
      description: items.find(item => item.id === warehouseInventoryId).name })) }], ...extra });
  const events = [event("A", 26, { a: 2, b: 1, supply: 1 }), event("B", 26, { a: 1, c: 2 }),
    event("C", 27, { a: 2, b: 1, supply: 1 }), event("D", 27, { a: 1, c: 2 }),
    event("E", 28, { a: 2, b: 1, c: 2 }), event("F", 28, { a: 1, c: 1 }, { setupAt: "2026-11-27T08:00" })];
  const routeEstimates = events.flatMap(from => events.filter(to => to.id !== from.id)
    .map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  return { events, inventory: { savedAt: "fuente-sintética-vigente", state: { items, movements: [] } }, routeEstimates };
}
const analyze = (input, options = {}) => Draft.analyze(input.events, input.inventory, { now, routeEstimates: input.routeEstimates, ...options });
const editor = plan => View.build(plan, undefined, { includeAlternatives: true });
const key = card => `${card.fromEventId}->${card.toEventId}`;
const quantities = rows => Object.fromEntries(rows.map(row => [row.warehouseInventoryId, row.quantity]));

test("seis eventos comparan todos los pares del día siguiente, incluyendo montaje previo y sin saltar días", () => {
  const input = fixture(), original = copy(input), plan = analyze(input), before = copy(plan), view = editor(plan);
  assert.equal(view.eventCount, 6);
  assert.deepEqual(view.cards.map(key).sort(), ["A->C", "A->D", "A->F", "B->C", "B->D", "B->F", "C->E", "C->F", "D->E", "D->F"]);
  const late = plan.candidates.filter(candidate => candidate.deliveryPhase === "event");
  assert.deepEqual([...new Set(late.map(key))].sort(), ["C->F", "D->F"]);
  assert.ok(late.every(candidate => candidate.requiresDeliveryConfirmation && candidate.dayDifference === 1 && candidate.deliveryNeededAt === "2026-11-28T12:00"));
  assert.ok(!plan.rows.flatMap(row => row.planning.routes).some(route => route.deliveryPhase === "event"), "la entrega sin autorización no da crédito de inventario ni reduce renta");
  assert.ok(view.cards.find(card => key(card) === "A->C").recommended);
  assert.ok(view.cards.find(card => key(card) === "B->D").recommended);
  assert.equal(view.cards.find(card => key(card) === "A->D").status, "alternative");
  assert.match(view.cards.find(card => key(card) === "A->F").toLabel, /^Montaje/);
  assert.ok(view.cards.every(card => !card.selected && card.selectable && card.availableTransferIds.length > 0));
  assert.ok(view.cards.every(card => card.usedItems.every(item => item.warehouseInventoryId !== "supply")));
  assert.equal(plan.selectedTransfers.length, 0);
  assert.deepEqual(copy(plan), before); assert.deepEqual(input, original);
});

test("propuestas no elegidas conservan su saldo individual y nunca completan juntas el destino", () => {
  const plan = analyze(fixture()), cards = editor(plan).cards;
  const c = cards.find(card => key(card) === "C->E"), d = cards.find(card => key(card) === "D->E");
  assert.deepEqual(quantities(c.additionalItems), { c: 2 });
  assert.deepEqual(quantities(d.usedItems), { c: 2 }, "el primario usa solo el saldo validado al combinar los trasiegos recomendados, no todo su máximo editable");
  assert.deepEqual(quantities(d.additionalItems), { a: 2, b: 1 }, "la llegada todavía no elegida desde C no se acredita al evaluar esta propuesta por separado");
  assert.equal(c.destinationCompletion.coveredPercentage, 0); assert.equal(d.destinationCompletion.coveredPercentage, 0);
  assert.ok(c.additionalIsProvisional && d.additionalIsProvisional && c.showAdditionalItems && d.showAdditionalItems);
  assert.equal(plan.selectedTransfers.length, 0);
});

test("elecciones simultáneas y cadena diaria conservan todas las otras opciones visibles sin duplicar demanda", () => {
  const input = fixture(), preview = analyze(input);
  const selectedTransferIds = preview.candidates.filter(route => ["A->C", "B->D", "C->E"].includes(key(route))).map(route => route.id);
  const plan = analyze(input, { selectedTransferIds }), original = copy(plan), view = editor(plan);
  assert.equal(plan.invalidSelections.length, 0);
  assert.equal(view.cards.length, 10);
  assert.deepEqual(view.cards.filter(card => card.selected).map(key).sort(), ["A->C", "B->D", "C->E"]);
  assert.ok(view.cards.find(card => key(card) === "A->D"), "la elección no oculta otros destinos del mismo origen");
  assert.deepEqual(quantities(view.cards.find(card => key(card) === "C->E").additionalItems), { c: 2 }, "otra alternativa no seleccionada no reduce el pendiente");
  assert.deepEqual(quantities(view.cards.find(card => key(card) === "D->E").additionalItems), {}, "hipótesis D más C ya elegido completa E");
  assert.equal(plan.rows.find(row => row.warehouseInventoryId === "supply").demand, 2);
  assert.equal(View.summaryHeaders(plan).filter(header => header.transfers.length).length, 5);
  assert.deepEqual(copy(plan), original);
});

test("empates permanecen como alternativas seleccionables sin inventar un ganador ni modificar renta", () => {
  const input = fixture(); input.events = [input.events[0], input.events[2], { ...copy(input.events[2]), id: "otra", name: "Otro nombre", place: "Otra sede", sourceCells: [] }];
  input.routeEstimates.push({ fromPlace: input.events[0].place, toPlace: "Otra sede", travelMinutes: 30, handlingMinutes: 30 });
  const plan = analyze(input), original = copy(plan), view = editor(plan);
  assert.equal(view.cards.length, 2);
  assert.ok(view.cards.every(card => !card.recommended && card.status === "alternative" && card.selectable));
  assert.equal(plan.selectedTransfers.length, 0); assert.deepEqual(copy(plan), original);
});

test("sin viaje confirmado se ven todas las propuestas y requieren revisión antes de seleccionarse", () => {
  const input = fixture(), plan = analyze(input, { routeEstimates: [] }), before = copy(plan), view = editor(plan);
  assert.equal(view.cards.length, 10);
  assert.ok(view.cards.every(card => card.status === "verify" && card.needsVerification));
  assert.ok(view.cards.find(card => key(card) === "A->C").recommended);
  assert.equal(plan.selectedTransfers.length, 0); assert.deepEqual(copy(plan), before);
});

test("ruta inviable, salto de día y consumibles nunca aparecen como candidatos elegibles", () => {
  const input = fixture(); input.events[0].endAt = "2026-11-27T09:00";
  const view = editor(analyze(input));
  assert.ok(view.cards.every(card => card.fromEventId !== "A"));
  assert.ok(view.cards.every(card => card.usedItems.every(item => item.warehouseInventoryId !== "supply")));
  assert.ok(view.cards.every(card => Number(new Date(`${card.toDate}T00:00Z`)) - Number(new Date(`${card.fromDate}T00:00Z`)) === 86400000));
});

test("sobrantes descuentan edición parcial exacta y agrupan salidas del mismo origen sin sumar alternativas", () => {
  const input = fixture(), preview = analyze(input);
  const a = preview.candidates.find(route => key(route) === "A->C" && route.warehouseInventoryId === "a");
  const b = preview.candidates.find(route => key(route) === "A->C" && route.warehouseInventoryId === "b");
  const plan = analyze(input, { selectedTransferIds: [a.id, b.id], transferEdits: [{ id: a.id, quantity: 1 }] });
  const cards = editor(plan).cards, chosen = cards.find(card => key(card) === "A->C"), alternative = cards.find(card => key(card) === "A->D");
  assert.deepEqual(quantities(chosen.unusedItems), { a: 1 });
  assert.equal(chosen.unusedIsProvisional, false);
  assert.deepEqual(quantities(alternative.unusedItems), { a: 1, b: 1 });
  assert.equal(alternative.unusedIsProvisional, true);
  assert.deepEqual(View.remainingSourceItems([{ warehouseInventoryId: "x", description: "X", quantity: 2 }], [{ warehouseInventoryId: "x", quantity: 3 }]), []);
});

test("división autorizada imprime el sobrante del origen una sola vez descontando ambas cantidades", () => {
  const input = fixture(), preview = analyze(input);
  const routes = preview.candidates.filter(route => ["A->C", "A->D"].includes(key(route)) && route.warehouseInventoryId === "a");
  const plan = analyze(input, { selectedTransferIds: routes.map(route => route.id),
    transferEdits: routes.map(route => ({ id: route.id, quantity: 1 })), splitAuthorizedOrigins: ["A"] });
  assert.equal(plan.invalidSelections.length, 0);
  const cards = editor(plan).cards.filter(card => card.selected);
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map(card => quantities(card.unusedItems)), [{ b: 1 }, { b: 1 }]);
  assert.deepEqual(cards.map(card => card.showUnusedItems), [true, false]);
  assert.ok(cards.every(card => card.unusedDestinations.length === 2 && card.unusedIsProvisional === false));
});

test("una alternativa sin marcar respeta cantidad y nota editadas, incluido cero que permite volver a editar", () => {
  const input = fixture(), preview = analyze(input), route = preview.candidates.find(candidate => key(candidate) === "A->D");
  for (const quantity of [0.5, 0]) {
    const plan = analyze(input, { selectedTransferIds: [], transferEdits: [{ id: route.id, quantity, note: "Instrucción literal del borrador" }] }), before = copy(plan);
    const card = editor(plan).cards.find(card => key(card) === "A->D");
    assert.ok(card, "cantidad cero conserva el cuadro y su botón de edición");
    assert.equal(card.selected, false); assert.equal(card.additionalIsProvisional, true);
    assert.deepEqual(quantities(card.usedItems), quantity ? { a: quantity } : {});
    assert.deepEqual(quantities(card.unusedItems), { a: 2 - quantity, b: 1 });
    if (quantity) assert.equal(card.usedItems[0].note, "Instrucción literal del borrador");
    assert.deepEqual(quantities(card.additionalItems), { a: 1 - quantity, c: 2 });
    assert.equal(plan.selectedTransfers.length, 0); assert.deepEqual(copy(plan), before);
  }
});
