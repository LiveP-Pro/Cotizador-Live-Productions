"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Draft = require("../equipment-draft-logistics.js");
const Presentation = require("../equipment-transfer-presentation.js");
const { harness } = require("./helpers/equipment-draft-transfer-harness.cjs");

// This complete agenda and warehouse are created here from synthetic values.
// No saved source workbook, catalogue or prior inventory is used by this suite.
const clone = value => JSON.parse(JSON.stringify(value));
const stamp = (day, time) => `2026-12-${String(day).padStart(2, "0")}T${time}`;
const references = Array.from({ length: 20 }, (_, index) => `qa-reference-${index}`);
function fixture() {
  const names = Object.fromEntries([...references, "qa-unused", "qa-zero", "qa-supply", "qa-other"].map(id => [id, `Referencia sintética ${id}`]));
  const inventory = { savedAt: "current-synthetic-target-first", state: { items: Object.entries(names).map(([id, name]) => ({
    id, name, category: "QA actual", itemType: id === "qa-supply" ? "consumible" : "equipo", quantity: id === "qa-zero" ? 0 : id === "qa-supply" ? 2 : 1
  })), movements: [] } };
  const quantities = ids => Object.fromEntries(ids.map(id => [id, 1]));
  const event = (id, day, requested, extra = {}) => ({
    id, name: `Evento sintético ${id}`, place: `Sede sintética ${id}`, date: stamp(day, "12:00").slice(0, 10), setupApplies: true,
    setupAt: stamp(day, "08:00"), startAt: stamp(day, "12:00"), endAt: stamp(day, "20:00"), teardownAt: stamp(day, "20:00"), equipmentInAt: stamp(15, "10:00"),
    sections: [{ id: `section-${id}`, title: "Cuadro sintético actual", rows: [{ type: "note", description: "  Nota literal de prueba  " }],
      items: [...Object.entries(requested).map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, description: names[warehouseInventoryId], quantity })),
        { warehouseInventoryId: "qa-zero", description: names["qa-zero"], quantity: 0 }] }], ...extra
  });
  const events = [
    event("thursday-origin", 10, { ...quantities(references.slice(0, 16)), "qa-unused": 1, "qa-supply": 2 }),
    event("friday-donor", 11, quantities(references.slice(16, 19))),
    event("saturday-target", 12, { ...quantities(references), "qa-supply": 4 }, { setupAt: stamp(11, "08:00"), startAt: stamp(12, "16:00") }),
    event("saturday-other-target", 12, quantities([references[16]])),
    event("friday-other-origin", 11, { "qa-other": 1 }),
    event("sunday-target", 13, quantities(references.slice(0, 2)))
  ];
  const options = { now: Date.parse("2026-12-07T12:00:00Z"), routeEstimates: events.flatMap(from => events.filter(to => from.id !== to.id).map(to => ({
    fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30, distanceKm: 10
  }))) };
  return { events, inventory, options };
}
const analyze = (input, patch = {}) => Draft.analyze(input.events, input.inventory, { ...input.options, ...patch });
function selectMain(input) {
  const preview = analyze(input);
  const selectedTransferIds = preview.candidates.filter(route => route.fromEventId === "thursday-origin" && route.toEventId === "saturday-target" && route.deliveryPhase !== "event").map(route => route.id);
  assert.equal(selectedTransferIds.length, 16);
  return { selectedTransferIds, plan: analyze(input, { selectedTransferIds }) };
}
const targetCompletion = (plan, events) => Presentation.build(plan, events, { includeAlternatives: true }).destinationCompletions.find(entry => entry.toEventId === "saturday-target");

test("la cobertura del destino muestra aportes 80 + 15 y pendiente 5, conserva los ceros y separa compra", () => {
  const input = fixture(), target = input.events.find(event => event.id === "saturday-target"), before = clone(input);
  const requirements = target.sections.flatMap(section => section.items).map(item => ({ ...item, itemType: item.warehouseInventoryId === "qa-supply" ? "consumible" : "equipo" }));
  const supply = (fromEventId, ids, extra = {}) => ({ id: `route-${fromEventId}`, fromEventId, toEventId: target.id, fromLabel: fromEventId, status: "selected", selected: true,
    items: ids.map(warehouseInventoryId => ({ warehouseInventoryId, quantity: 1 })), ...extra });
  const completion = Presentation.destinationCompletion(requirements, [supply("thursday-origin", references.slice(0, 16)),
    supply("friday-donor", references.slice(16, 19), { deliveryPhase: "event", deliveryNeededAt: target.startAt })], { toEventId: target.id });
  assert.equal(completion.referenceCount, 20);
  assert.deepEqual(completion.contributions.map(entry => [entry.fromEventId, entry.percentage]), [["thursday-origin", 80], ["friday-donor", 15]]);
  assert.equal(completion.coveredPercentage, 95); assert.equal(completion.pendingPercentage, 5);
  assert.equal(completion.contributions.reduce((sum, entry) => sum + entry.percentage, completion.pendingPercentage), 100);
  assert.deepEqual(completion.items.filter(item => item.quantity > 0).map(item => [item.warehouseInventoryId, item.quantity]), [[references[19], 1]]);
  assert.deepEqual(input, before);
});

test("seis eventos comparan jueves contra montaje viernes y mantienen ocupado el equipo hasta el sábado", () => {
  const input = fixture(), before = clone(input), { plan } = selectMain(input);
  assert.equal(plan.events.length, 6); assert.deepEqual(plan.invalidSelections, []);
  const selected = plan.selectedTransfers.filter(route => route.fromEventId === "thursday-origin" && route.toEventId === "saturday-target");
  assert.equal(selected.length, 16);
  assert.ok(selected.every(route => route.toDate === "2026-12-11"));
  assert.ok(!plan.candidates.some(route => route.fromEventId === "thursday-origin" && route.toEventId === "saturday-other-target"), "el salto jueves→sábado no se fabrica como un día consecutivo");
  const completion = targetCompletion(plan, input.events);
  assert.equal(completion.coveredPercentage, 80); assert.equal(completion.pendingPercentage, 20);
  const reference = plan.rows.find(row => row.warehouseInventoryId === references[0]);
  assert.ok(reference.planning.allocations.some(allocation => allocation.source === "warehouse" && allocation.eventIds.includes("thursday-origin") && allocation.eventIds.includes("saturday-target")));
  assert.deepEqual(input, before);
});

test("el donante del viernes sólo completa antes del evento del sábado con aprobación expresa", () => {
  const input = fixture(), before = clone(input), main = selectMain(input);
  const completion = targetCompletion(main.plan, input.events);
  const donor = completion.complementOptions.find(option => option.fromEventId === "friday-donor");
  assert.ok(donor); assert.equal(donor.deliveryPhase, "event"); assert.equal(donor.deliveryNeededAt, stamp(12, "16:00"));
  assert.equal(donor.incrementalPercentage, 15); assert.equal(donor.projectedCoveredPercentage, 95);
  for (const selectedId of main.selectedTransferIds) assert.ok(donor.selectedTransferIds.includes(selectedId));
  const approved = analyze(input, { selectedTransferIds: donor.selectedTransferIds, transferEdits: donor.transferEdits,
    splitAuthorizedOrigins: donor.splitAuthorizedOrigins, deliveryAuthorizedTransferIds: donor.deliveryAuthorizedTransferIds });
  assert.deepEqual(approved.invalidSelections, []);
  const completed = targetCompletion(approved, input.events);
  assert.equal(completed.coveredPercentage, 95); assert.equal(completed.pendingPercentage, 5);
  assert.deepEqual(completed.contributions.map(entry => [entry.fromEventId, entry.percentage]), [["thursday-origin", 80], ["friday-donor", 15]]);
  assert.ok(approved.selectedTransfers.filter(route => route.fromEventId === "friday-donor" && route.toEventId === "saturday-target").every(route => route.deliveryPhase === "event" && route.requiresDeliveryConfirmation === false));
  const unapproved = analyze(input, { selectedTransferIds: donor.selectedTransferIds, transferEdits: donor.transferEdits, splitAuthorizedOrigins: donor.splitAuthorizedOrigins });
  assert.ok(unapproved.invalidSelections.length > 0);
  assert.equal(targetCompletion(unapproved, input.events).coveredPercentage, 80);
  assert.deepEqual(input, before);
});

test("el equipo reservado a otro destino no se ofrece dos veces y los consumibles generan compra", () => {
  const input = fixture(), main = selectMain(input), preview = analyze(input);
  const elsewhere = preview.candidates.find(route => route.fromEventId === "friday-donor" && route.toEventId === "saturday-other-target" && route.warehouseInventoryId === references[16]);
  assert.ok(elsewhere);
  const plan = analyze(input, { selectedTransferIds: [...main.selectedTransferIds, elsewhere.id] });
  assert.deepEqual(plan.invalidSelections, []);
  const donor = targetCompletion(plan, input.events).complementOptions.find(option => option.fromEventId === "friday-donor");
  if (donor) {
    assert.ok(!donor.items.some(item => item.warehouseInventoryId === references[16] && item.quantity > 0));
    assert.ok(donor.selectedTransferIds.includes(elsewhere.id));
    assert.ok(donor.incrementalPercentage <= 10);
  }
  const consumable = plan.rows.find(row => row.warehouseInventoryId === "qa-supply");
  assert.equal(consumable.purchase, 4); assert.equal(consumable.rental, 0); assert.equal(consumable.action, "COMPRA");
  assert.ok(!plan.candidates.some(route => ["qa-supply", "qa-zero"].includes(route.warehouseInventoryId)));
  assert.equal(plan.selectedTransfers.filter(route => route.fromEventId === "friday-donor" && route.warehouseInventoryId === references[16]).reduce((sum, route) => sum + route.quantity, 0), 1);
});

test("la custodia semanal encadena jueves, montaje viernes/evento sábado y domingo con la misma unidad propia", () => {
  const input = fixture(), before = clone(input), main = selectMain(input);
  const nextIds = main.plan.candidates.filter(route => route.fromEventId === "saturday-target" && route.toEventId === "sunday-target").map(route => route.id);
  assert.equal(nextIds.length, 2);
  const plan = analyze(input, { selectedTransferIds: [...main.selectedTransferIds, ...nextIds] });
  assert.deepEqual(plan.invalidSelections, []);
  for (const id of references.slice(0, 2)) {
    const row = plan.rows.find(entry => entry.warehouseInventoryId === id);
    assert.equal(row.demand, 3); assert.equal(row.required, 1); assert.equal(row.rental, 0);
    const allocation = row.planning.allocations.find(entry => entry.source === "warehouse" && entry.eventIds.includes("thursday-origin") && entry.eventIds.includes("saturday-target") && entry.eventIds.includes("sunday-target"));
    assert.ok(allocation); assert.equal(allocation.quantity, 1);
  }
  assert.ok(!plan.candidates.some(route => route.fromEventId === "thursday-origin" && route.toEventId === "sunday-target"));
  assert.deepEqual(input, before);
});

test("la tarjeta pone selección y cobertura del destino arriba, donantes debajo y exactamente tres PDF separados", async () => {
  const input = fixture(), before = clone(input), h = harness({ events: input.events, estimates: input.options.routeEstimates });
  h.setStock(input.inventory); await h.api.show();
  const card = h.modal().querySelectorAll("[data-draft-recommendation]").find(entry => entry.className.split(/\s+/).includes("is-selected") && entry.querySelector('[data-draft-header-completion="saturday-target"]'));
  assert.ok(card);
  const heading = card.querySelector(".equipment-draft-recommendation-heading"), coverage = card.querySelector('[data-draft-header-completion="saturday-target"]');
  const donors = card.querySelector('[data-draft-complement-selector="saturday-target"]'), equipment = card.querySelector(".equipment-draft-pair-equipment");
  assert.ok(heading.querySelector("[data-draft-pair]")); assert.ok(coverage); assert.ok(donors); assert.ok(equipment);
  assert.ok(card.children.indexOf(heading) < card.children.indexOf(coverage));
  assert.ok(card.children.indexOf(coverage) < card.children.indexOf(donors));
  assert.ok(card.children.indexOf(donors) < card.children.indexOf(equipment));
  assert.match(coverage.textContent, /Cubierto: 80%.*Pendiente: 20%/);
  assert.match(donors.textContent, /otro origen/);
  const reports = card.querySelectorAll("[data-draft-download]");
  assert.deepEqual(reports.map(button => button.dataset.draftDownload), ["transfer", "unused", "completion"]);
  assert.equal(reports.length, 3); assert.ok(reports.every(button => button.dataset.draftReportPair !== undefined));
  assert.equal(Object.hasOwn(equipment.attributes, "open"), false, "el equipo detallado inicia plegado para priorizar el destino");
  const criteria = card.querySelector(".equipment-draft-criteria");
  assert.match(criteria.textContent, /Coincidencia del origen/); assert.equal(Object.hasOwn(criteria.attributes, "open"), false);
  assert.ok(card.querySelector(".equipment-draft-consumables"));
  assert.equal(h.updates.length, 0); assert.deepEqual(h.events(), input.events); assert.deepEqual(h.stock(), input.inventory); assert.deepEqual(input, before);
});
