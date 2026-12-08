"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const Presentation = require("../equipment-transfer-presentation.js");
const Reporting = require("../equipment-reporting.cjs");
const { harness, response, deferred, copy } = require("./helpers/equipment-draft-transfer-harness.cjs");

// Synthetic batches only. No catalog, inventory file or past export is read.
function fixture() {
  const event = (id, day, reference, quantity = 2) => ({ id, name: `Evento ${id}`, place: `Sede ${id}`, date: `2026-11-${day}`,
    setupApplies: true, setupAt: `2026-11-${day}T08:00`, startAt: `2026-11-${day}T12:00`, endAt: `2026-11-${day}T20:00`, equipmentInAt: "2026-11-30T12:00",
    sourceCells: [{ ref: `${id}:A1`, value: quantity }, { ref: `${id}:B1`, value: `Unidad ${reference}`, note: "Nota original intacta" }],
    sections: [{ title: "Prueba", notes: ["  Nota literal de prueba  "], items: [{ warehouseInventoryId: reference, description: `Unidad ${reference}`, quantity }] }] });
  const events = [event("primero", 26, "audio"), event("segundo", 27, "audio"), event("nuevo-origen", 26, "luces"),
    event("nuevo-completo", 27, "luces"), event("nuevo-parcial", 27, "luces", 1), event("tercer-origen", 26, "bases"), event("tercer-destino", 27, "bases")];
  const inventory = { savedAt: "synthetic-current", state: { movements: [], items: ["audio", "luces", "bases"].map(id => ({ id, name: `Unidad ${id}`, itemType: "equipo", quantity: 2 })) } };
  const estimates = events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30, distanceKm: 10 })));
  return { events, inventory, estimates, now: Date.parse("2026-11-23T12:00:00Z") };
}
function setup(events, input) {
  const h = harness({ events, estimates: input.estimates });
  h.setStock(input.inventory);
  return h;
}
const cards = h => h.get("[data-draft-routes]").querySelectorAll("[data-draft-recommendation]");
const originCards = (h, origin) => cards(h).filter(card => card.textContent.includes(`Evento ${origin}`));
const assertOriginUnselected = (h, origin) => {
  const matches = originCards(h, origin);
  assert.ok(matches.length, `el origen ${origin} permanece visible para elegirlo`);
  assert.ok(matches.every(card => !card.querySelector('[data-draft-pair]').checked), `el origen ${origin} conserva el descarte explícito`);
};

test("otro lote conserva la elección anterior y muestra el nuevo destino con mayor coincidencia sin descontarlo todavía", async () => {
  const input = fixture(), h = setup(input.events.slice(0, 2), input), stockBefore = JSON.stringify(h.stock());
  await h.api.show(); await h.apply();
  const firstSelection = copy(h.api.selection());
  assert.equal(firstSelection.selectedTransferIds.length, 1);
  h.setEvents([...h.events(), ...input.events.slice(2, 5)]);
  const sourceBefore = h.events().map(event => copy({ id: event.id, sourceCells: event.sourceCells, sections: event.sections }));
  await h.api.show();
  assert.equal(h.get("[data-draft-totals]").textContent, "Tienes 5 eventos · 3 opciones de trasiego · 1 seleccionado");
  assert.equal(cards(h).length, 3);
  assert.ok(cards(h).some(card => /nuevo-origen/.test(card.textContent) && /nuevo-completo/.test(card.textContent) && /Coincidencia del origen: 100%/.test(card.textContent)));
  assert.ok(cards(h).some(card => /nuevo-parcial/.test(card.textContent) && !card.querySelector('[data-draft-pair]').checked), "la alternativa del 50% permanece disponible sin darle crédito de inventario");
  assert.deepEqual(copy(h.api.selection()), firstSelection, "mostrar otra propuesta no la compromete ni le da crédito de inventario");
  const proposal = h.planFor(h.calls.at(-1));
  assert.equal(proposal.rows.find(row => row.warehouseInventoryId === "luces").rental, 3);
  await h.openEditor();
  const index = proposal.routeBundles.findIndex(bundle => bundle.fromEventId === "nuevo-origen" && bundle.toEventId === "nuevo-completo");
  await h.click(`[data-draft-choose-bundle="${index}"]`);
  await h.apply();
  assert.equal(h.api.selection().selectedTransferIds.length, 2);
  assert.equal(h.api.result().invalidSelections.length, 0);
  assert.equal(h.api.result().rows.find(row => row.warehouseInventoryId === "audio").rental, 0);
  assert.equal(h.api.result().rows.find(row => row.warehouseInventoryId === "luces").rental, 1);
  const newBatch = h.events().filter(event => event.id.startsWith("nuevo-"));
  const selected = h.api.requestOptions(newBatch);
  assert.equal(selected.selectedTransferIds.length, 1, "el reporte del segundo archivo excluye el trasiego del primero");
  const report = Reporting.createEquipmentPlanningReportModel({ events: newBatch, ...selected }, h.stock(), { now: input.now });
  assert.equal(report.draftLogistics.invalidSelections.length, 0);
  assert.deepEqual(report.rental.map(row => [row.warehouseInventoryId, row.shortage]), [["luces", 1]]);
  assert.deepEqual(h.events().map(event => copy({ id: event.id, sourceCells: event.sourceCells, sections: event.sections })), sourceBefore);
  assert.equal(JSON.stringify(h.stock()), stockBefore);
});

test("un origen quitado sigue quitado al reabrir y otro origen nuevo puede mostrar su recomendación", async () => {
  const input = fixture(), h = setup(input.events.slice(0, 5), input);
  await h.api.show(); await h.openEditor();
  const proposal = h.planFor(h.calls.at(-1));
  const rejectedIndex = proposal.candidates.findIndex(route => route.fromEventId === "nuevo-origen" && route.toEventId === "nuevo-completo");
  await h.toggle(rejectedIndex, false); await h.apply();
  assert.equal(h.api.selection().selectedTransferIds.length, 1);
  await h.api.show();
  assert.equal(cards(h).length, 3);
  assertOriginUnselected(h, "nuevo-origen");
  h.api.close();
  h.setEvents([...h.events(), ...input.events.slice(5)]);
  await h.api.show();
  assert.equal(cards(h).length, 4);
  assert.ok(cards(h).some(card => /tercer-origen/.test(card.textContent) && /tercer-destino/.test(card.textContent)));
  assertOriginUnselected(h, "nuevo-origen");
  assert.equal(h.api.selection().selectedTransferIds.length, 1);
});

test("quitar todos no vuelve a insertar las mismas propuestas al aplicar ni al reabrir", async () => {
  const input = fixture(), h = setup(input.events.slice(0, 5), input);
  await h.api.show(); await h.openEditor(); await h.click("[data-draft-select-none]");
  assert.equal(cards(h).length, 3);
  assert.ok(cards(h).every(card => !card.querySelector('[data-draft-pair]').checked), "los cuadros siguen visibles pero ninguno está elegido");
  await h.apply(); await h.api.show();
  assert.equal(cards(h).length, 3);
  assert.ok(cards(h).every(card => !card.querySelector('[data-draft-pair]').checked), "los cuadros siguen visibles pero ninguno está elegido");
  assert.deepEqual(copy(h.api.selection().selectedTransferIds), []);
});

test("aplicar una ruta lista no considera rechazado otro origen cuyo traslado sigue pendiente", async () => {
  const input = fixture();
  input.estimates = input.estimates.filter(route => route.fromPlace !== "Sede nuevo-origen");
  const h = setup(input.events.slice(0, 5), input);
  await h.api.show();
  assert.equal(cards(h).length, 3);
  assert.ok(cards(h).some(card => /nuevo-origen/.test(card.textContent) && /verificar traslado/i.test(card.textContent)));
  await h.apply();
  assert.equal(h.api.selection().selectedTransferIds.length, 1);
  await h.api.show();
  assert.equal(cards(h).length, 3);
  assert.ok(cards(h).some(card => /nuevo-origen/.test(card.textContent) && /verificar traslado/i.test(card.textContent)), "no se oculta una propuesta que el usuario no descartó");
});

test("corregir horarios o equipo del mismo origen o destino reabre su comparación sin borrar rechazos ajenos", async () => {
  for (const change of ["horario-origen", "equipo-origen", "lugar-origen", "horario-destino"]) {
    const input = fixture(), h = setup(input.events.slice(0, 5), input);
    await h.api.show(); await h.openEditor();
    const plan = h.planFor(h.calls.at(-1));
    await h.toggle(plan.candidates.findIndex(route => route.fromEventId === "nuevo-origen" && route.toEventId === "nuevo-completo"), false);
    await h.apply(); await h.api.show();
    assert.equal(cards(h).length, 3);
    h.api.close();
    const revised = h.events();
    const origin = revised.find(event => event.id === "nuevo-origen"), destination = revised.find(event => event.id === "nuevo-completo");
    if (change === "horario-origen") origin.endAt = "2026-11-26T19:00";
    if (change === "equipo-origen") origin.sections[0].items[0].quantity = 3;
    if (change === "lugar-origen") origin.place = "Sede corregida del nuevo origen";
    if (change === "horario-destino") destination.setupAt = "2026-11-27T09:00";
    h.setEvents(revised);
    await h.api.show();
    assert.ok(cards(h).some(card => /nuevo-origen/.test(card.textContent)), `${change}: el cuadro corregido vuelve a compararse`);
    assert.equal(h.api.selection().selectedTransferIds.length, 1, "la nueva propuesta no cambia el trasiego comprometido del otro origen");
  }
});

test("una relectura con el horario recuperado muestra la nueva propuesta y conserva quitar todos para los cuadros sin cambios", async () => {
  const input = fixture(), incomplete = copy(input.events.slice(0, 5));
  incomplete.find(event => event.id === "nuevo-origen").endAt = "";
  const h = setup(incomplete, input);
  await h.api.show(); await h.openEditor(); await h.click("[data-draft-select-none]"); await h.apply();
  assert.deepEqual(copy(h.api.selection().selectedTransferIds), []);
  const recovered = h.events();
  recovered.find(event => event.id === "nuevo-origen").endAt = "2026-11-26T20:00";
  h.setEvents(recovered);
  await h.api.show();
  assert.ok(cards(h).some(card => /nuevo-origen/.test(card.textContent) && /nuevo-completo/.test(card.textContent)));
  assertOriginUnselected(h, "primero");
  assert.deepEqual(copy(h.api.selection().selectedTransferIds), []);
});

test("recuperar el montaje de un destino antes inelegible reabre la recomendación de mayor coincidencia", async () => {
  const input = fixture(), events = copy(input.events.slice(2, 5));
  const fullDestination = events.find(event => event.id === "nuevo-completo");
  fullDestination.setupAt = "";
  const h = setup(events, input);
  await h.api.show(); await h.openEditor();
  const initial = h.planFor(h.calls.at(-1));
  assert.ok(!initial.routeBundles.some(bundle => bundle.toEventId === "nuevo-completo"));
  await h.click("[data-draft-select-none]"); await h.apply();
  assert.ok(copy(h.api.requestOptions().reviewedOriginEventIds).includes("nuevo-origen"));
  const recovered = h.events();
  recovered.find(event => event.id === "nuevo-completo").setupAt = "2026-11-27T08:00";
  h.setEvents(recovered);
  assert.deepEqual(copy(h.api.requestOptions().reviewedOriginEventIds), [], "la decisión anterior no oculta el destino que acaba de recuperar su montaje");
  await h.api.show();
  assert.ok(cards(h).some(card => /nuevo-completo/.test(card.textContent) && /Coincidencia del origen: 100%/.test(card.textContent)));
  assert.ok(cards(h).some(card => /nuevo-parcial/.test(card.textContent) && !card.querySelector('[data-draft-pair]').checked));
  assert.deepEqual(copy(h.api.selection().selectedTransferIds), [], "reabrir la recomendación no la aplica ni acredita renta por sí solo");
});

test("el alcance de orígenes revisados se valida contra todo el plan y se filtra al archivo del reporte", async () => {
  const input = fixture(), h = setup(input.events.slice(0, 5), input);
  await h.api.show(); await h.openEditor();
  const plan = h.planFor(h.calls.at(-1));
  await h.toggle(plan.candidates.findIndex(route => route.fromEventId === "nuevo-origen" && route.toEventId === "nuevo-completo"), false);
  await h.apply();
  const origin = h.events().find(event => event.id === "nuevo-origen");
  assert.deepEqual(copy(h.api.requestOptions([origin]).reviewedOriginEventIds), [origin.id], "los destinos fuera del subconjunto siguen existiendo en el plan completo");
  assert.deepEqual(copy(h.api.requestOptions(h.events().slice(0, 2)).reviewedOriginEventIds), []);
  assert.deepEqual(copy(h.api.requestOptions([{ id: "otro-archivo" }]).reviewedOriginEventIds), []);
  const gate = deferred(); h.responses.push(() => gate.promise);
  const pending = h.api.refresh({ force: true }), call = h.calls.at(-1);
  assert.deepEqual(copy(h.api.requestOptions([origin]).reviewedOriginEventIds), [origin.id], "el descarte vigente no depende de una caché calculada");
  gate.resolve(response(h.planFor(call))); await pending;
  h.setEvents([...h.events(), ...input.events.slice(5)]);
  assert.deepEqual(copy(h.api.requestOptions([origin]).reviewedOriginEventIds), [origin.id], "agregar otro lote no borra el descarte de estos cuadros sin cambios");
  const revised = h.events();
  revised.find(event => event.id === "nuevo-completo").setupAt = "2026-11-27T09:00";
  h.setEvents(revised);
  assert.deepEqual(copy(h.api.requestOptions([origin]).reviewedOriginEventIds), [], "el cambio de un destino fuera del PDF también invalida el descarte anterior");
});

test("un destino nuevo con el mismo equipo vuelve a comparar el origen descartado, sin aplicar el trasiego", async () => {
  const input = fixture(), h = setup([input.events[2], input.events[4]], input);
  await h.api.show(); await h.openEditor(); await h.click("[data-draft-select-none]"); await h.apply();
  assert.deepEqual(copy(h.api.requestOptions().reviewedOriginEventIds), ["nuevo-origen"]);
  h.setEvents([...h.events(), input.events[3]]);
  assert.deepEqual(copy(h.api.requestOptions().reviewedOriginEventIds), [], "el origen debe reconsiderar el destino que no existía al descartarlo");
  await h.api.show();
  assert.ok(cards(h).some(card => /nuevo-completo/.test(card.textContent) && /Coincidencia del origen: 100%/.test(card.textContent)));
  assert.ok(cards(h).some(card => /nuevo-parcial/.test(card.textContent) && !card.querySelector('[data-draft-pair]').checked));
  assert.deepEqual(copy(h.api.selection().selectedTransferIds), []);
});

test("un refresco pendiente mantiene el filtro de IDs y notas por archivo y no cambia la selección comprometida", async () => {
  const h = harness(); await h.api.show(); await h.openEditor();
  h.get('[data-draft-quantity="0"]').value = "1";
  h.get('[data-draft-note="0"]').value = "Nota exclusiva de la primera ruta";
  await h.click('[data-draft-save-edit="0"]'); await h.apply();
  const events = h.events(), selectionBefore = copy(h.api.selection());
  const subset = events.slice(0, 2), before = copy(h.api.requestOptions(subset));
  assert.equal(before.selectedTransferIds.length, 1); assert.equal(before.transferEdits.length, 1);
  const gate = deferred(); h.responses.push(() => gate.promise);
  const pending = h.api.refresh({ force: true }), call = h.calls.at(-1);
  assert.equal(h.api.result(), null);
  assert.deepEqual(copy(h.api.requestOptions(subset)), before, "el filtro funciona incluso sin caché calculada");
  assert.deepEqual(copy(h.api.requestOptions([events[0]]).selectedTransferIds), []);
  assert.deepEqual(copy(h.api.requestOptions([events[0]]).transferEdits), []);
  assert.deepEqual(copy(h.api.requestOptions([{ id: "otro-archivo" }]).selectedTransferIds), []);
  assert.deepEqual(copy(h.api.selection()), selectionBefore);
  const model = Reporting.createEquipmentReportModel({ events: subset, ...copy(h.api.requestOptions(subset)) }, h.stock(), { now: Date.parse("2026-11-23T12:00:00Z") });
  assert.equal(model.draftLogistics.invalidSelections.length, 0);
  assert.equal(model.draftLogistics.selectedTransfers.length, 1);
  assert.equal(model.rows[0].selectedTransferReduction, 1);
  assert.equal(model.rows[0].rental, 2);
  gate.resolve(response(h.planFor(call))); await pending;
  assert.deepEqual(copy(h.api.requestOptions(subset)), before);
  assert.deepEqual(copy(h.api.selection()), selectionBefore);
});

test("la presentación conserva otro origen aunque exista una selección y respeta el alcance de decisiones explícitas", () => {
  const input = fixture(), events = input.events.slice(0, 5), options = { now: input.now, routeEstimates: input.estimates };
  const initial = Draft.analyze(events, input.inventory, options);
  const first = initial.candidates.find(route => route.fromEventId === "primero" && route.toEventId === "segundo");
  const partial = Draft.analyze(events, input.inventory, { ...options, selectedTransferIds: [first.id] });
  const original = JSON.stringify(partial), view = Presentation.build(partial);
  assert.equal(view.cards.length, 2);
  assert.ok(view.cards.some(card => card.fromEventId === "nuevo-origen" && card.toEventId === "nuevo-completo" && card.percentage === 100));
  assert.ok(!view.cards.some(card => card.toEventId === "nuevo-parcial"));
  assert.equal(JSON.stringify(partial), original);
  const decided = Presentation.build({ ...partial, reviewedOriginEventIds: ["nuevo-origen"] });
  assert.deepEqual(decided.cards.map(card => [card.fromEventId, card.toEventId]), [["primero", "segundo"]]);
});
