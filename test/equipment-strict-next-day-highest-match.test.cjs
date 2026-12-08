"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const Presentation = require("../equipment-transfer-presentation.js");
const Reporting = require("../equipment-reporting.cjs");
const Engine = require("../equipment-event-store.cjs");
const Policy = require("../equipment-route-policy.cjs");
const copy = value => JSON.parse(JSON.stringify(value));
const now = Date.parse("2026-12-03T12:00Z");
const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
function event(id, day, quantities, extra = {}) {
  return { id, name: `Evento ${id}`, place: `Lugar ${id}`, date: at(day, 12).slice(0, 10), setupApplies: true,
    setupAt: at(day, 8), startAt: at(day, 12), endAt: at(day, 20), equipmentInAt: at(15, 12),
    sourceCells: [{ sheet: id, ref: "A1", value: 0 }, { sheet: id, ref: "B1", value: "Nota original nueva" }],
    sections: [{ title: "Equipo de prueba nuevo", items: Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({
      id: `${id}-${warehouseInventoryId}`, warehouseInventoryId, description: `Referencia ${warehouseInventoryId}`, quantity })) }], ...extra };
}
function inventory(quantities) {
  return { savedAt: "fuente-sintetica-20261203", state: { movements: [], items: Object.entries(quantities).map(([id, quantity]) => ({
    id, name: `Referencia ${id}`, quantity, itemType: id === "supply" ? "consumible" : "equipo" })) } };
}
function options(events) {
  return { now, routeEstimates: events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({
    fromPlace: from.place, toPlace: to.place, travelMinutes: to.id === "minimo10" ? 10 : 30,
    handlingMinutes: 10, distanceKm: 5 }))) };
}
const analyze = (events, stock, extra = {}) => Draft.analyze(events, stock, { ...options(events), ...extra });

test("una afinidad teórica mayor no desplaza la cobertura útil cuando el stock limita ambos trasiegos al mismo equipo propio", () => {
  const events = [event("origen", 5, { a: 10, b: 10 }), event("completo100", 6, { a: 10, b: 10 }), event("minimo10", 6, { a: 1, b: 1 })];
  const stock = inventory({ a: 1, b: 1 }), before = copy({ events, stock }), plan = analyze(events, stock);
  const pairs = plan.routePolicy.pairs.filter(pair => pair.fromEventId === "origen");
  assert.deepEqual(pairs.map(pair => pair.sourceCoverage).sort(), [.1, 1]);
  assert.deepEqual(pairs[0].transferableVector, pairs[1].transferableVector, "la prioridad no depende del tope físico empatado");
  assert.deepEqual(plan.routePolicy.primaryDestinations.map(pair => [pair.fromEventId, pair.toEventId]), [["origen", "completo100"]]);
  assert.deepEqual(plan.recommendationPolicy.primaryDestinations.map(pair => [pair.fromEventId, pair.toEventId]), [["origen", "minimo10"]]);
  assert.deepEqual(Presentation.build(plan).cards.map(card => [card.fromEventId, card.toEventId, card.percentage]), [["origen", "minimo10", 10]]);
  assert.equal(plan.selectedTransfers.length, 0, "una recomendación no aplica trasiegos ni reduce renta");
  assert.equal(plan.rows.every(row => row.reusedUnits === 0), true);
  const report = Reporting.createEquipmentPlanningReportModel({ events, routeEstimates: options(events).routeEstimates }, stock, { now });
  const html = Reporting.renderEquipmentPlanningReportHtml(report, "transfer");
  assert.equal((html.match(/class="transfer-card"/g) || []).length, 1);
  assert.match(html, /Coincidencia del origen: <strong>10%/); assert.doesNotMatch(html, /Evento completo100/);
  assert.match(html, /cobertura 100%; pendiente 0%/, "la cobertura del destino se mide contra sus cantidades, sin presentar la afinidad como renta evitada");
  assert.deepEqual({ events, stock }, before);
});

test("una vista anterior nunca repite la propuesta menor junto a la coincidencia máxima", () => {
  const events = [event("origen", 5, { a: 10, b: 10 }), event("completo100", 6, { a: 10, b: 10 }), event("minimo10", 6, { a: 1, b: 1 })];
  const plan = analyze(events, inventory({ a: 1, b: 1 }));
  delete plan.recommendationPolicy; // Simulate an older response without the new server-validated ranking.
  for (const bundle of plan.routeBundles) if (bundle.fromEventId === "origen") {
    bundle.recommended = bundle.toEventId === "minimo10";
    if (bundle.toEventId === "minimo10") bundle.commonItems.forEach(item => { item.ownTransferQuantity = 1; });
  }
  const before = copy(plan), view = Presentation.build(plan);
  assert.deepEqual(view.cards.map(card => [card.toEventId, card.percentage, card.status]), [["completo100", 100, "verify"]]);
  assert.deepEqual(plan, before, "la vista no reescribe el cálculo ni aplica crédito");
});

test("montaje del día dos para evento del día tres recibe del día uno sin duplicar el evento", () => {
  const events = [event("jueves", 10, { a: 1, b: 2, c: 1, d: 1, e: 1 }),
    event("montaje-viernes", 11, { a: 1, b: 2, c: 1, d: 1 }, { startAt: at(12, 12), endAt: at(12, 20) }),
    event("alternativa-viernes", 11, { a: 1 }), event("domingo", 13, { a: 1, b: 2, c: 1, d: 1 })];
  const stock = inventory({ a: 3, b: 6, c: 2, d: 2, e: 1 }), plan = analyze(events, stock);
  const card = Presentation.build(plan).cards.find(card => card.fromEventId === "jueves");
  assert.equal(card.toEventId, "montaje-viernes"); assert.equal(card.percentage, 80);
  assert.equal(card.fromDate, "2026-12-10"); assert.equal(card.toDate, "2026-12-11"); assert.match(card.toLabel, /^Montaje/);
  const next = plan.routePolicy.pairs.find(pair => pair.fromEventId === "montaje-viernes" && pair.toEventId === "domingo");
  assert.equal(next.dayDifference, 1, "el equipo instalado se libera tras la celebración, no el día del montaje");
  assert.equal(next.fromDate, "2026-12-12"); assert.equal(plan.events.length, 4);
  assert.equal(plan.rows.find(row => row.warehouseInventoryId === "b").demand, 6);
});

test("solo se propone cadena día uno a dos y dos a tres; mismo día y salto uno a tres quedan fuera", () => {
  const events = [event("uno", 5, { a: 1, zero: 0, supply: 2 }), event("dos", 6, { a: 1, zero: 0, supply: 3 }),
    event("tres", 7, { a: 1, zero: 0, supply: 4 }), event("mismo-dia", 5, { a: 1 }, { setupAt: at(5, 23), startAt: at(5, 23), endAt: at(6, 1) })];
  const stock = inventory({ a: 2, zero: 0, supply: 1 }), before = copy({ events, stock }), plan = analyze(events.slice(0, 3), stock);
  assert.deepEqual(Presentation.build(plan).cards.map(card => [card.fromEventId, card.toEventId]), [["uno", "dos"], ["dos", "tres"]]);
  const ids = plan.routeBundles.filter(bundle => bundle.recommended).flatMap(bundle => bundle.recommendedTransferIds);
  const chosen = analyze(events.slice(0, 3), stock, { selectedTransferIds: ids });
  assert.equal(chosen.selectedTransfers.length, 2); assert.equal(chosen.rows.find(row => row.warehouseInventoryId === "a").rental, 0);
  assert.equal(chosen.rows.find(row => row.warehouseInventoryId === "supply").purchase, 8);
  assert.equal(chosen.rows.find(row => row.warehouseInventoryId === "zero").demand, 0);
  for (const [from, to, difference] of [[events[0], events[3], 0], [events[0], events[2], 2]]) {
    const pair = Policy.calendarPair(from, to, Engine.localTime);
    assert.equal(pair.allowed, false); assert.equal(pair.dayDifference, difference);
    const excluded = analyze([from, to], stock);
    assert.equal(excluded.candidates.length, 0); assert.equal(excluded.routeBundles.length, 0);
    assert.equal(Presentation.build(excluded).cards.length, 0);
  }
  assert.deepEqual({ events, stock }, before);
});

test("selecciones anteriores del mismo día o del día uno a tres no descuentan renta", () => {
  const origin = event("uno", 5, { a: 1, supply: 2 }), destination = event("destino", 6, { a: 1, supply: 3 });
  const stock = inventory({ a: 1, supply: 1 }), previous = analyze([origin, destination], stock);
  const ids = previous.candidates.map(candidate => candidate.id); assert.equal(ids.length, 1);
  for (const day of [5, 7]) {
    const changed = { ...destination, setupAt: at(day, 23), startAt: at(day, 23), endAt: at(day + 1, 1) };
    const plan = analyze([origin, changed], stock, { selectedTransferIds: ids });
    assert.equal(plan.selectedTransfers.length, 0); assert.equal(plan.invalidSelections.length, 1);
    const gear = plan.rows.find(row => row.warehouseInventoryId === "a");
    assert.equal(gear.reusedUnits, null); assert.equal(gear.rental, null, "una selección obsoleta se advierte pendiente, nunca se presenta como cubierto");
    assert.equal(gear.hardBlocked, true); assert.equal(plan.rows.find(row => row.warehouseInventoryId === "supply").purchase, 4);
  }
});

test("empates máximos sin un desempate técnico no inventan dos destinos ni crédito de renta", () => {
  const events = [event("origen", 5, { a: 1, b: 1 }), event("empate-a", 6, { a: 1 }), event("empate-b", 6, { b: 1 })];
  const plan = analyze(events, inventory({ a: 1, b: 1 }));
  assert.equal(plan.routePolicy.primaryDestinations.length, 0); assert.equal(plan.routePolicy.ambiguousOrigins.length, 1);
  assert.equal(Presentation.build(plan).cards.length, 0); assert.equal(plan.selectedTransfers.length, 0);
  assert.ok(plan.rows.every(row => row.reusedUnits === 0));
});

test("historia confirmada se conserva como excepción, sin aparecer como recomendación diaria válida", () => {
  for (const day of [5, 7]) {
    const events = [event("origen", 5, { a: 1 }, { setupAt: at(5, 6), startAt: at(5, 8), endAt: at(5, 10) }), event("destino", day, { a: 1 }, { setupAt: at(day, 14), startAt: at(day, 16), endAt: at(day, 20) })];
    const transfer = { id: `historia-${day}`, status: "confirmed", fromEventId: "origen", toEventId: "destino",
      travelMinutes: 30, handlingMinutes: 10, items: [{ warehouseInventoryId: "a", quantity: 1 }] };
    const before = copy({ events, transfer }), plan = analyze(events, inventory({ a: 1 }), { transfers: [transfer] });
    assert.equal(plan.actualTransfers.length, 1); assert.equal(plan.actualTransfers[0].id, transfer.id);
    assert.equal(plan.routePolicy.exceptions[0].code, "confirmed_policy_exception"); assert.equal(plan.routePolicy.exceptions[0].preserved, true);
    assert.equal(Presentation.build(plan).cards.length, 0); assert.deepEqual({ events, transfer }, before);
  }
});

test("confirmar una ruta nueva por la API del almacén exige exactamente el siguiente día operativo", t => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  for (const day of [5, 7]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strict-next-day-store-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const store = Engine.createEquipmentEventStore({ directory, now: () => now });
    const events = [event("origen", 5, { a: 1 }, { setupAt: at(5, 6), startAt: at(5, 8), endAt: at(5, 10) }),
      event("destino", day, { a: 1 }, { setupAt: at(day, 14), startAt: at(day, 16), endAt: at(day, 20) })];
    for (const value of events) store.putEvent(value.id, { event: value }, "Prueba actual");
    const file = path.join(directory, ".equipment-private", "eventos-y-extras.json"), before = fs.readFileSync(file, "utf8");
    assert.throws(() => store.putTransfer(`ruta-nueva-${day}`, { fromEventId: "origen", toEventId: "destino",
      travelMinutes: 30, handlingMinutes: 10, items: [{ warehouseInventoryId: "a", quantity: 1 }] }, "Prueba actual", inventory({ a: 1 })),
    error => error.statusCode === 409 && /día operativo siguiente|saltar días/.test(error.message));
    assert.equal(store.readTransfers().transfers.length, 0);
    assert.equal(fs.readFileSync(file, "utf8"), before, "rechazar la ruta no escribe movimientos, reservas ni historial nuevo");
  }
});
