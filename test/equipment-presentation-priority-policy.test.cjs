"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const Presentation = require("../equipment-transfer-presentation.js");

function fixture() {
  const events = ["A", "B", "C"].map((id, index) => ({ id, name: `Evento ${id}`, place: `Sede ${id}`, setupApplies: true,
    setupAt: `2026-12-${index ? "11" : "10"}T08:00`, startAt: `2026-12-${index ? "11" : "10"}T12:00` }));
  const pairs = ["B", "C"].map(toEventId => ({ fromEventId: "A", toEventId, deliveryPhase: "setup", allowed: true,
    sourceCoverage: toEventId === "B" ? 1 : 0.5, sourceVector: { consola: 1 }, transferableVector: { consola: 1 }, timing: { feasible: true } }));
  const plan = { rows: [{ id: "consola", warehouseInventoryId: "consola", description: "Consola", itemType: "equipo", eventQuantities: { A: 1, B: 1, C: 1 } }],
    routePolicy: { pairs }, selectedTransfers: [], actualTransfers: [],
    candidates: pairs.map(pair => ({ ...pair, id: `route-A-${pair.toEventId}`, warehouseInventoryId: "consola", quantity: 1, maxQuantity: 1, recommendedQuantity: 1 })),
    routeBundles: pairs.map(pair => ({ ...pair, id: `bundle-A-${pair.toEventId}`, comparison: pair, timing: { feasible: true }, status: "ready",
      recommended: true, commonItems: [{ warehouseInventoryId: "consola", description: "Consola", quantity: 1, ownTransferQuantity: 1 }] })),
    recommendationPolicy: { version: "rental-impact-v1", evaluated: true, primaryDestinations: [{ fromEventId: "A", toEventId: "C", deliveryPhase: "setup",
      requiresTimeVerification: false, incrementalCoverage: 1, transferIds: ["route-A-C"], rentalReductionByReference: [{ warehouseInventoryId: "consola", before: 1, after: 0, reduction: 1 }] }] } };
  return { events, plan };
}

test("la presentación respeta la reducción de renta validada aunque otro destino tenga más afinidad", () => {
  const { events, plan } = fixture(), before = JSON.stringify(plan);
  const result = Presentation.build(plan, events, { includeAlternatives: true });
  const prioritized = result.cards.find(card => card.toEventId === "C"), other = result.cards.find(card => card.toEventId === "B");
  assert.equal(prioritized.status, "recommended"); assert.equal(prioritized.recommended, true);
  assert.equal(prioritized.percentageLabel, "50%", "la afinidad se conserva como dato separado");
  assert.equal(prioritized.recommendationBasis.version, "rental-impact-v1"); assert.equal(prioritized.recommendationBasis.primary, true);
  assert.deepEqual(prioritized.rentalReductionByReference, [{ warehouseInventoryId: "consola", before: 1, after: 0, reduction: 1 }]);
  assert.match(prioritized.recommendation, /reducir los faltantes de renta/);
  assert.equal(other.status, "alternative"); assert.equal(other.recommended, false);
  assert.equal(prioritized.destinationCompletion.coveredPercentage, 0, "la prioridad no equivale a una selección ni a una llegada aceptada");
  assert.equal(JSON.stringify(plan), before);
});

test("una política evaluada sin decisión no inventa una recomendación por afinidad", () => {
  for (const decisions of [[], [{ fromEventId: "A", toEventId: "inexistente", deliveryPhase: "setup" }], [{ fromEventId: "A", toEventId: "B", deliveryPhase: "event" }]]) {
    const { events, plan } = fixture(); plan.recommendationPolicy.primaryDestinations = decisions;
    const all = Presentation.build(plan, events, { includeAlternatives: true });
    assert.equal(all.cards.length, 2); assert.ok(all.cards.every(card => card.status === "alternative" && card.recommended === false));
    assert.deepEqual(Presentation.build(plan, events).cards, []);
  }
});

test("sin política evaluada se conserva la compatibilidad de afinidad anterior", () => {
  const { events, plan } = fixture(); delete plan.recommendationPolicy;
  const result = Presentation.build(plan, events, { includeAlternatives: true });
  assert.equal(result.cards.find(card => card.toEventId === "B").recommended, true);
  assert.equal(result.cards.find(card => card.toEventId === "C").recommended, false);
});

test("la selección aceptada se conserva aunque la recomendación primaria sea otro destino", () => {
  const { events, plan } = fixture(); plan.selectedTransfers = [{ ...plan.candidates.find(candidate => candidate.toEventId === "B"), quantity: 1 }];
  const result = Presentation.build(plan, events, { includeAlternatives: true }), accepted = result.cards.find(card => card.toEventId === "B");
  assert.equal(accepted.status, "selected"); assert.equal(accepted.selected, true);
  assert.equal(accepted.destinationCompletion.isComplete, true);
  assert.deepEqual(plan.selectedTransfers.map(route => route.toEventId), ["B"]);
});

test("una prioridad sin reducción medida habla de cobertura, sin prometer ahorro de renta", () => {
  const { events, plan } = fixture(); plan.recommendationPolicy.primaryDestinations[0].rentalReductionByReference = [];
  const card = Presentation.build(plan, events, { includeAlternatives: true }).cards.find(card => card.toEventId === "C");
  assert.match(card.recommendation, /cubrir equipo pendiente del destino/); assert.doesNotMatch(card.recommendation, /reducir los faltantes de renta/);
});

test("una prioridad pendiente de tiempo permanece propuesta y exige verificar traslado", () => {
  const { events, plan } = fixture(), destination = plan.routeBundles.find(bundle => bundle.toEventId === "C");
  destination.recommended = false; destination.status = "review"; destination.timing.requiresTimeConfirmation = true;
  plan.recommendationPolicy.primaryDestinations[0].requiresTimeVerification = true;
  const view = Presentation.build(plan, events), card = view.cards.find(card => card.toEventId === "C");
  assert.ok(card); assert.equal(card.status, "verify"); assert.equal(card.selected, false); assert.equal(card.needsVerification, true);
  assert.equal(card.destinationCompletion.coveredPercentage, 0); assert.match(card.recommendation, /Verifique el traslado/);
  assert.deepEqual(plan.selectedTransfers, []);
});

test("una comparación diferida no hereda ahorros ni se presenta como evaluación terminada", () => {
  const { events, plan } = fixture(); plan.recommendationPolicy.primaryDestinations = [];
  plan.recommendationPolicy.complete = false; plan.recommendationPolicy.deferredOrigins = ["A"];
  for (const bundle of plan.routeBundles) {
    bundle.recommendationBasis = { version: "rental-impact-v1", evaluated: false, primary: false, reason: "Comparación pendiente de completar." };
    bundle.rentalBenefitByReference = [{ warehouseInventoryId: "consola", before: 10, after: 0, reduction: 10 }];
  }
  const cards = Presentation.build(plan, events, { includeAlternatives: true }).cards;
  assert.ok(cards.every(card => card.recommended === false && card.recommendationBasis.evaluated === false));
  assert.ok(cards.every(card => card.rentalReductionByReference.length === 0));
  assert.ok(cards.every(card => !/reducir los faltantes de renta/.test(card.recommendation)));
});

test("la tarjeta recomendada usa la cantidad validada y conserva el máximo únicamente para editar", () => {
  const { events, plan } = fixture(), candidate = plan.candidates.find(route => route.id === "route-A-C");
  candidate.quantity = 3; candidate.maxQuantity = 3; candidate.requestedQuantity = 3; candidate.recommendedQuantity = 1;
  const before = JSON.stringify(plan), view = Presentation.build(plan, events, { includeAlternatives: true });
  const card = view.cards.find(card => card.toEventId === "C");
  assert.equal(card.status, "recommended"); assert.equal(card.usedItems[0].quantity, 1);
  assert.equal(card.usedItems[0].transferId, candidate.id); assert.equal(candidate.maxQuantity, 3);
  assert.equal(JSON.stringify(plan), before);
});

test("una referencia comprometida en otro evento no reaparece en la carga recomendada de un segundo origen", () => {
  const Draft = require("../equipment-draft-logistics.js");
  const event = (id, day, quantities, extra = {}) => ({ id, name: id, place: id, setupApplies: true,
    setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`, endAt: `2026-12-0${day}T20:00`, equipmentInAt: "2026-12-09T12:00",
    sections: [{ title: "Fuente sintética", items: Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, description: warehouseInventoryId, quantity })) }], ...extra });
  const events = [event("A", 5, { gear: 1 }), event("B", 6, { gear: 1, light: 1 }),
    event("C", 6, { gear: 1 }, { startAt: "2026-12-07T12:00", endAt: "2026-12-07T20:00" }), event("D", 7, { gear: 1, light: 1 })];
  const stock = { savedAt: "QA-current", state: { items: ["gear", "light"].map(id => ({ id, name: id, itemType: "equipo", quantity: 1 })), movements: [] } };
  const options = { now: Date.parse("2026-12-01T12:00Z"), routeEstimates: events.flatMap(from => events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 10, handlingMinutes: 10 }))) };
  const preview = Draft.analyze(events, stock, options), prior = preview.candidates.find(route => route.fromEventId === "A" && route.toEventId === "C");
  const plan = Draft.analyze(events, stock, { ...options, selectedTransferIds: [prior.id], transferEdits: [{ id: prior.id, quantity: 1 }] });
  const before = JSON.stringify({ events, stock, plan }), primary = plan.recommendationPolicy.primaryDestinations.find(route => route.fromEventId === "B" && route.toEventId === "D");
  assert.equal(primary.transferIds.length, 1);
  const card = Presentation.build(plan, events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "B" && card.toEventId === "D");
  assert.equal(card.recommended, true); assert.deepEqual(card.usedItems.map(item => [item.warehouseInventoryId, item.quantity]), [["light", 1]]);
  assert.deepEqual(card.usedItems.map(item => item.transferId), primary.transferIds);
  assert.equal(card.projectedDestinationCompletion.coveredPercentageLabel, "50%");
  assert.deepEqual(card.additionalEquipmentItems.map(item => [item.warehouseInventoryId, item.quantity]), [["gear", 1]]);
  assert.equal(JSON.stringify({ events, stock, plan }), before);
});

test("una decisión sin cantidades exactas vigentes queda como alternativa sin inventar una carga recomendada", () => {
  for (const stale of ["missing", "duplicate", "wrong-phase", "excessive"]) {
    const { events, plan } = fixture(), primary = plan.recommendationPolicy.primaryDestinations[0], candidate = plan.candidates.find(route => route.id === "route-A-C");
    if (stale === "missing") primary.transferIds = [];
    if (stale === "duplicate") primary.transferIds.push(primary.transferIds[0]);
    if (stale === "wrong-phase") candidate.deliveryPhase = "event";
    if (stale === "excessive") candidate.recommendedQuantity = 2;
    const view = Presentation.build(plan, events, { includeAlternatives: true });
    assert.equal(view.cards.find(card => card.toEventId === "C").recommended, false, stale);
    assert.deepEqual(Presentation.build(plan, events).cards, [], stale);
  }
});
