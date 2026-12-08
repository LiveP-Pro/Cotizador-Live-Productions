"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Presentation = require("../equipment-transfer-presentation.js");
const Draft = require("../equipment-draft-logistics.js");
const copy = value => JSON.parse(JSON.stringify(value));
const requirements = (quantities, extra = []) => Object.entries(quantities).map(([id, quantity]) => ({ warehouseInventoryId: id,
  description: `Referencia ${id}`, quantity, itemType: "equipo" })).concat(extra);
const route = (id, from, quantities, extra = {}) => ({ id, fromEventId: from, toEventId: "destino", fromLabel: `Evento ${from}`,
  selected: true, status: "selected", usedItems: Object.entries(quantities).map(([id, quantity]) => ({ transferId: `${from}-${id}`,
    warehouseInventoryId: id, description: `Referencia ${id}`, quantity })), ...extra });
const sumPercentages = result => result.pendingPercentage + result.contributions.reduce((sum, origin) => sum + origin.percentage, 0);

test("los porcentajes usan la demanda del destino y las cantidades exactas elegidas, no la afinidad del origen", () => {
  const demand = requirements({ consola: 2, luz: 8 });
  const routes = [route("principal", "A", { consola: 1, luz: 8 })];
  const before = copy({ demand, routes }), result = Presentation.destinationCompletion(demand, routes, { toEventId: "destino" });
  assert.equal(result.referenceCount, 2);
  assert.equal(result.coveredPercentage, 75); assert.equal(result.pendingPercentage, 25);
  assert.deepEqual(result.contributions.map(origin => [origin.fromEventId, origin.percentage]), [["A", 75]]);
  assert.deepEqual(result.items.map(item => [item.warehouseInventoryId, item.quantity]), [["consola", 1], ["luz", 0]]);
  assert.equal(sumPercentages(result), 100); assert.deepEqual({ demand, routes }, before);
});

test("dos orígenes complementarios aportan solamente el saldo por referencia hasta el 100%", () => {
  const result = Presentation.destinationCompletion(requirements({ consola: 3, luz: 4 }),
    [route("principal", "A", { consola: 2, luz: 4 }), route("complemento", "B", { consola: 1, luz: 4 })]);
  assert.deepEqual(result.contributions.map(origin => [origin.fromEventId, origin.percentage, origin.quantityByReference]),
    [["A", 83.3, { consola: 2, luz: 4 }], ["B", 16.7, { consola: 1 }]]);
  assert.equal(result.coveredPercentage, 100); assert.equal(result.pendingPercentage, 0); assert.equal(sumPercentages(result), 100);
  assert.ok(result.items.every(item => item.quantity === 0));
});

test("editar o retirar cantidades recalcula el aporte y conserva el faltante sin usar alternativas", () => {
  const result = Presentation.destinationCompletion(requirements({ consola: 2, luz: 4 }),
    [route("principal", "A", { consola: 1, luz: 0 }), route("alternativa", "B", { consola: 1, luz: 4 }, { selected: false, status: "alternative" })]);
  assert.equal(result.coveredPercentage, 25); assert.equal(result.pendingPercentage, 75);
  assert.deepEqual(result.contributions.map(origin => origin.fromEventId), ["A"]);
});

test("la misma llegada duplicada se cuenta una vez y los destinos ajenos no aportan", () => {
  const first = route("principal", "A", { consola: 1 });
  const result = Presentation.destinationCompletion(requirements({ consola: 3 }),
    [first, copy(first), route("otro", "B", { consola: 2 }, { toEventId: "otro-destino" })], { toEventId: "destino" });
  assert.equal(result.contributions.length, 1); assert.deepEqual(result.contributions[0].quantityByReference, { consola: 1 });
  assert.equal(result.coveredPercentage, 33.3); assert.equal(result.pendingPercentage, 66.7); assert.equal(sumPercentages(result), 100);
});

test("cero y consumibles no inflan cobertura; las referencias sin identificar siguen pendientes", () => {
  const demand = requirements({ consola: 1, cero: 0 }, [
    { warehouseInventoryId: "cinta", description: "Cinta", quantity: 1000, itemType: "consumible" },
    { id: "desconocido", description: "Equipo por identificar", quantity: 1, pendingIdentification: true },
    { warehouseInventoryId: "incierto", description: "Tipo pendiente", quantity: 2, pendingClassification: true }
  ]);
  const result = Presentation.destinationCompletion(demand, [route("principal", "A", { consola: 1, cero: 10, cinta: 1000, incierto: 2 })]);
  assert.equal(result.referenceCount, 3); assert.equal(result.coveredPercentage, 33.3); assert.equal(result.pendingPercentage, 66.7);
  assert.deepEqual(result.contributions[0].quantityByReference, { consola: 1 });
  assert.equal(result.items.find(item => item.rowId === "desconocido").quantity, 1);
  assert.ok(!result.items.some(item => item.warehouseInventoryId === "cinta")); assert.equal(sumPercentages(result), 100);
});

test("un destino de solo consumibles no presenta una cobertura de trasiego ficticia", () => {
  const result = Presentation.destinationCompletion([{ warehouseInventoryId: "cinta", quantity: 2, itemType: "consumible" }], [route("A", "A", { cinta: 2 })]);
  assert.equal(result.applicable, false); assert.equal(result.referenceCount, 0);
  assert.equal(result.coveredPercentage, null); assert.equal(result.pendingPercentage, null); assert.equal(result.coveredPercentageLabel, "No aplica");
});

test("las propuestas tienen un cálculo separado y nunca se convierten en cobertura elegida", () => {
  const proposed = route("propuesta", "B", { luz: 2 }, { selected: false, status: "verify", deliveryPhase: "event", deliveryNeededAt: "2026-12-12T16:00" });
  const demand = requirements({ consola: 1, luz: 2 }), chosen = route("principal", "A", { consola: 1 });
  const actual = Presentation.destinationCompletion(demand, [chosen, proposed]);
  const hypothetical = Presentation.destinationCompletion(demand, [chosen, proposed], { provisional: true });
  assert.equal(actual.coveredPercentage, 50); assert.equal(actual.pendingPercentage, 50);
  assert.equal(hypothetical.coveredPercentage, 100); assert.equal(hypothetical.pendingPercentage, 0);
  assert.equal(hypothetical.provisional, true); assert.equal(hypothetical.contributions[1].selected, false);
  assert.equal(hypothetical.contributions[1].deliveryPhase, "event");
  const unauthorized = { ...proposed, selected: true, status: "selected", requiresDeliveryConfirmation: true };
  assert.equal(Presentation.destinationCompletion(demand, [chosen, unauthorized]).coveredPercentage, 50,
    "marcar un candidato posterior al montaje no sustituye la confirmación de entrega parcial");
});

test("el redondeo de varios aportes y el pendiente suman exactamente cien décimas", () => {
  const complete = Presentation.destinationCompletion(requirements({ referencia: 3 }),
    [route("a", "A", { referencia: 1 }), route("b", "B", { referencia: 1 }), route("c", "C", { referencia: 1 })]);
  assert.deepEqual(complete.contributions.map(origin => origin.percentage), [33.4, 33.3, 33.3]);
  assert.equal(Math.round(sumPercentages(complete) * 10), 1000); assert.equal(complete.pendingPercentage, 0);
  const partial = Presentation.destinationCompletion(requirements({ referencia: 7 }), [route("a", "A", { referencia: 1 }), route("b", "B", { referencia: 1 })]);
  assert.equal(Math.round(sumPercentages(partial) * 10), 1000); assert.equal(partial.coveredPercentage + partial.pendingPercentage, 100);
});

test("cantidades inválidas y rutas canceladas no aportan equipo ni porcentajes", () => {
  const result = Presentation.destinationCompletion(requirements({ consola: 2, luz: 2, cero: NaN, negativo: -1, infinito: Infinity }),
    [route("cancelada", "A", { consola: 2, luz: 2 }, { status: "cancelled" }), route("invalidada", "B", { consola: 2 }, { valid: false }), route("c", "C", { consola: Infinity, luz: -1 })]);
  assert.equal(result.referenceCount, 2); assert.equal(result.coveredPercentage, 0); assert.equal(result.pendingPercentage, 100); assert.deepEqual(result.contributions, []);
});

function fixture() {
  const at = (day, time) => `2026-12-${day}T${time}`;
  const event = (id, day, items) => ({ id, name: `Evento ${id}`, place: `Sede ${id}`, setupApplies: true, setupAt: at(day, "08:00"),
    startAt: at(day, "12:00"), endAt: at(day, "20:00"), equipmentInAt: at("14", "10:00"),
    sections: [{ title: "Equipo", items: Object.entries(items).map(([id, quantity]) => ({ warehouseInventoryId: id, description: `Referencia ${id}`, quantity })) }] });
  const events = [event("A", "10", { consola: 2, luz: 4 }), event("B", "10", { consola: 1 }), event("destino", "11", { consola: 3, luz: 4 })];
  const inventory = { savedAt: "actual-sintetico", state: { movements: [], items: requirements({ consola: 3, luz: 4 }).map(row => ({ id: row.warehouseInventoryId, name: row.description, itemType: "equipo", quantity: row.quantity })) } };
  const options = { now: Date.parse("2026-12-01T12:00Z"), routeEstimates: events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 }))) };
  return { events, inventory, options };
}

test("la vista muestra los aportes de ambos orígenes para la misma demanda y recalcula una edición", () => {
  const input = fixture(), preview = Draft.analyze(input.events, input.inventory, input.options);
  const ids = preview.routeBundles.filter(bundle => bundle.recommended).flatMap(bundle => bundle.recommendedTransferIds);
  const plan = Draft.analyze(input.events, input.inventory, { ...input.options, selectedTransferIds: ids });
  const before = copy(plan), view = Presentation.build(plan, input.events, { includeAlternatives: true });
  const card = view.cards.find(card => card.fromEventId === "A" && card.toEventId === "destino");
  assert.ok(card); assert.equal(card.percentage, 100, "la afinidad del origen sigue separada de la cobertura");
  assert.equal(card.destinationCompletion.coveredPercentage, 100);
  assert.deepEqual(card.destinationCompletion.contributions.map(origin => [origin.fromEventId, origin.percentage]), [["A", 83.3], ["B", 16.7]]);
  assert.equal(view.destinationCompletions.length, 1); assert.deepEqual(copy(plan), before);
  const edited = copy(plan); edited.selectedTransfers = edited.selectedTransfers.filter(route => route.fromEventId !== "B");
  const reduced = Presentation.build(edited, input.events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A");
  assert.equal(reduced.destinationCompletion.coveredPercentage, 83.3); assert.equal(reduced.destinationCompletion.pendingPercentage, 16.7);
  assert.ok(reduced.destinationCompletion.potentialContributions.some(origin => origin.fromEventId === "B" && origin.percentage === 16.7));
  assert.equal(edited.selectedTransfers.some(route => route.fromEventId === "B"), false);
});

test("la vista distingue el complemento del sábado de su montaje del viernes sin duplicar el evento", () => {
  const events = [{ id: "origen", name: "Evento viernes", startAt: "2026-12-11T12:00", endAt: "2026-12-11T20:00" },
    { id: "destino", name: "Evento sábado", setupApplies: true, setupAt: "2026-12-11T08:00", startAt: "2026-12-12T16:00", endAt: "2026-12-12T23:00" }];
  const pair = { fromEventId: "origen", toEventId: "destino", allowed: true, sourceCoverage: 1, deliveryPhase: "event", deliveryNeededAt: "2026-12-12T16:00",
    sourceVector: { consola: 1 }, transferableVector: { consola: 1 }, destinationVector: { consola: 1 }, timing: { feasible: true } };
  const selected = route("complemento", "origen", { consola: 1 }, { deliveryPhase: "event", deliveryNeededAt: "2026-12-12T16:00" });
  selected.items = selected.usedItems;
  const plan = { events, rows: requirements({ consola: 1 }).map(row => ({ ...row, eventQuantities: { destino: 1 } })), selectedTransfers: [selected],
    routePolicy: { pairs: [pair] }, routeBundles: [{ ...pair, id: "complemento", comparison: pair, commonItems: [], status: "ready" }] };
  const view = Presentation.build(plan, events, { includeAlternatives: true });
  assert.equal(view.eventCount, 2); assert.equal(view.cards.length, 1);
  assert.equal(view.cards[0].toDate, "2026-12-12"); assert.match(view.cards[0].toLabel, /^Complemento antes del evento/);
  assert.equal(view.cards[0].destinationCompletion.coveredPercentage, 100);
  assert.equal(view.cards[0].destinationCompletion.contributions[0].deliveryPhase, "event");
  const header = Presentation.summaryHeaders(plan, events).find(entry => entry.eventId === "origen");
  assert.match(header.transfers[0].displayLabel, /Complemento antes del evento/);
  assert.doesNotMatch(header.transfers[0].displayLabel, /Montaje/);
});

function safeFixture() {
  const input = fixture(), preview = Draft.analyze(input.events, input.inventory, input.options);
  const selectedTransferIds = preview.candidates.filter(candidate => candidate.fromEventId === "A" && candidate.toEventId === "destino").map(candidate => candidate.id);
  const plan = Draft.analyze(input.events, input.inventory, { ...input.options, selectedTransferIds });
  return { ...input, plan };
}
function completion(plan, events) {
  return Presentation.build(plan, events || plan.events, { includeAlternatives: true }).destinationCompletions.find(entry => entry.toEventId === "destino");
}

test("el mejor complemento validado identifica su origen y saldo útil conservando las selecciones y la cobertura actual", () => {
  const input = safeFixture(), before = copy(input.plan), actual = completion(input.plan), recommendation = actual.safeComplementRecommendation;
  assert.ok(recommendation); assert.equal(recommendation.validated, true); assert.equal(recommendation.applied, false);
  assert.equal(recommendation.fromEventId, "B"); assert.match(recommendation.fromLabel, /Evento B/);
  assert.equal(actual.coveredPercentage, 83.3); assert.equal(actual.pendingPercentage, 16.7);
  assert.equal(recommendation.incrementalPercentageLabel, "16.7%"); assert.equal(recommendation.projectedCoveredPercentageLabel, "100%");
  assert.equal(recommendation.pendingPercentageAfterLabel, "0%");
  assert.deepEqual(recommendation.items.map(item => [item.warehouseInventoryId, item.quantity, item.totalQuantity]), [["consola", 1, 1]]);
  for (const selected of input.plan.selectedTransfers) assert.ok(recommendation.selectedTransferIds.includes(selected.id));
  assert.deepEqual(input.plan, before); assert.equal(input.plan.selectedTransfers.some(route => route.fromEventId === "B"), false);
});

test("un complemento con identidad de cálculo vencida no se presenta como validado", () => {
  for (const field of ["baselineSnapshotId", "baseSelectionSignature"]) {
    const { plan } = safeFixture(); assert.ok(plan.safeComplementRecommendations.length);
    plan.safeComplementRecommendations[0][field] = "version-anterior";
    assert.equal(completion(plan).safeComplementRecommendation, null);
  }
});

test("la presentación rechaza complementar quitando una ruta anterior o reduciendo su cantidad", () => {
  const missing = safeFixture().plan, priorId = missing.selectedTransfers[0].id;
  missing.safeComplementRecommendations[0].selectedTransferIds = missing.safeComplementRecommendations[0].selectedTransferIds.filter(id => id !== priorId);
  assert.equal(completion(missing).safeComplementRecommendation, null);
  const reduced = safeFixture().plan, prior = reduced.selectedTransfers[0];
  reduced.safeComplementRecommendations[0].transferEdits.push({ id: prior.id, quantity: 0, note: "" });
  assert.equal(completion(reduced).safeComplementRecommendation, null);
});

test("la presentación limita el complemento validado al saldo exacto y a candidatos vigentes", () => {
  const excessive = safeFixture().plan; excessive.safeComplementRecommendations[0].items[0].quantity = 2;
  excessive.safeComplementRecommendations[0].items[0].totalQuantity = 2;
  assert.equal(completion(excessive).safeComplementRecommendation, null);
  const absent = safeFixture().plan, sourceId = absent.safeComplementRecommendations[0].items[0].transferId;
  absent.candidates = absent.candidates.filter(candidate => candidate.id !== sourceId);
  assert.equal(completion(absent).safeComplementRecommendation, null);
});

test("una referencia bloqueada sin candidato no figura como equipo a trasegar ni promete completar el cien por ciento", () => {
  const input = fixture();
  const from = input.events.find(event => event.id === "A"), other = input.events.find(event => event.id === "B"), destination = input.events.find(event => event.id === "destino");
  const items = quantities => Object.entries(quantities).map(([id, quantity]) => ({ warehouseInventoryId: id, description: `Referencia ${id}`, quantity }));
  from.sections[0].items = items({ a: 1, b: 1 }); other.sections[0].items = items({ c: 1, d: 1 }); destination.sections[0].items = items({ a: 1, b: 1, c: 1, d: 1 });
  input.inventory.state.items = items({ a: 1, b: 1, c: 1, d: 1 }).map(item => ({ id: item.warehouseInventoryId, name: item.description, quantity: item.quantity, itemType: "equipo" }));
  const blocked = { inventoryBlockReasons: [{ warehouseInventoryId: "c", reason: "Referencia pendiente de revisión en la fuente actual" }] };
  const preview = Draft.analyze(input.events, input.inventory, { ...input.options, ...blocked });
  const plan = Draft.analyze(input.events, input.inventory, { ...input.options, ...blocked,
    selectedTransferIds: preview.candidates.filter(candidate => candidate.fromEventId === "A").map(candidate => candidate.id) });
  const view = Presentation.build(plan, input.events, { includeAlternatives: true }), alternative = view.cards.find(card => card.fromEventId === "B");
  assert.deepEqual(alternative.usedItems.map(item => item.warehouseInventoryId), ["d"]);
  const actual = completion(plan), potential = actual.potentialContributions.find(origin => origin.fromEventId === "B");
  assert.equal(potential.percentage, 25); assert.equal(potential.projectedCoveredPercentage, 75); assert.equal(potential.validated, false);
  assert.equal(potential.requiresInventoryValidation, true);
  const safe = actual.safeComplementRecommendation;
  assert.ok(safe); assert.equal(safe.projectedCoveredPercentage, 75); assert.equal(safe.pendingPercentageAfter, 25);
  assert.deepEqual(safe.items.map(item => item.warehouseInventoryId), ["d"]);
  assert.equal(actual.pendingPercentage, 50);
});

test("un complemento puede aumentar una llegada parcial existente sin contar dos veces su cantidad anterior", () => {
  const input = fixture(), from = input.events.find(event => event.id === "A"), other = input.events.find(event => event.id === "B"), destination = input.events.find(event => event.id === "destino");
  const item = quantity => [{ warehouseInventoryId: "consola", description: "Referencia consola", quantity }];
  from.sections[0].items = item(1); other.sections[0].items = item(2); destination.sections[0].items = item(3);
  input.inventory.state.items = [{ id: "consola", name: "Referencia consola", quantity: 3, itemType: "equipo" }];
  const preview = Draft.analyze(input.events, input.inventory, input.options), a = preview.candidates.find(candidate => candidate.fromEventId === "A"), b = preview.candidates.find(candidate => candidate.fromEventId === "B");
  const plan = Draft.analyze(input.events, input.inventory, { ...input.options, selectedTransferIds: [a.id, b.id], transferEdits: [{ id: b.id, quantity: 1, note: "Conservar esta instrucción" }] });
  const actual = completion(plan), safe = actual.safeComplementRecommendation;
  assert.ok(safe); assert.equal(safe.fromEventId, "B"); assert.equal(actual.coveredPercentage, 66.7);
  assert.equal(safe.incrementalPercentage, 33.3); assert.equal(safe.projectedCoveredPercentage, 100);
  assert.deepEqual(safe.items.map(item => [item.quantity, item.totalQuantity]), [[1, 2]]);
  assert.equal(safe.transferEdits.find(edit => edit.id === b.id).note, "Conservar esta instrucción");
});

function headerFixture({ affinityCase = false, readyFull = false } = {}) {
  const refs = Array.from({ length: affinityCase ? 20 : 10 }, (_, index) => `ref-${index}`), principalCount = affinityCase ? 17 : 8;
  const principalRefs = refs.slice(0, principalCount), gapRefs = refs.slice(principalCount);
  const source = (id, day, ids, extra = {}) => ({ id, name: `Evento ${id}`, place: `Lugar ${id}`, setupApplies: true,
    setupAt: `2026-12-${day}T08:00`, startAt: `2026-12-${day}T12:00`, endAt: `2026-12-${day}T20:00`, equipmentInAt: "2026-12-15T12:00",
    sections: [{ title: "Equipo", items: ids.map(id => ({ warehouseInventoryId: id, description: `Referencia ${id}`, quantity: 1 })) }], ...extra });
  const readyRefs = readyFull ? gapRefs : gapRefs.slice(affinityCase ? -2 : -1);
  const events = [source("A", "09", principalRefs.concat(affinityCase ? ["fuera-a", "fuera-b"] : [])),
    source("B", "10", gapRefs.concat("adicional-b")), source("C", "10", readyRefs),
    source("destino", "11", refs, { setupAt: "2026-12-10T08:00", startAt: "2026-12-11T16:00" })];
  const inventory = { savedAt: "fuente-actual-sintetica", state: { movements: [], items: [...refs, "fuera-a", "fuera-b", "adicional-b"].map(id => ({ id,
    name: `Referencia ${id}`, itemType: "equipo", quantity: readyRefs.includes(id) ? 2 : 1 })) } };
  const allRoutes = events.flatMap(from => events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  const options = { now: Date.parse("2026-12-01T12:00Z"), routeEstimates: allRoutes };
  const preview = Draft.analyze(events, inventory, options), ids = preview.candidates.filter(candidate => candidate.fromEventId === "A" && candidate.toEventId === "destino").map(candidate => candidate.id);
  const plan = Draft.analyze(events, inventory, { ...options, selectedTransferIds: ids,
    routeEstimates: allRoutes.filter(route => !(route.fromPlace === "Lugar B" && route.toPlace === "Lugar destino")) });
  return { events, inventory, plan, options };
}

test("el encabezado prefiere un complemento de 20% pendiente de traslado sobre otro verificado de 10%, sin acreditarlo", () => {
  const input = headerFixture(), before = copy(input.plan), view = Presentation.build(input.plan, input.events, { includeAlternatives: true });
  const card = view.cards.find(card => card.fromEventId === "A" && card.toEventId === "destino"), actual = card.destinationCompletion, header = card.headerCompletion;
  assert.ok(actual.safeComplementRecommendation); assert.equal(actual.safeComplementRecommendation.fromEventId, "C");
  assert.equal(actual.safeComplementRecommendation.incrementalPercentage, 10);
  assert.ok(actual.conditionalComplementRecommendation); assert.equal(actual.conditionalComplementRecommendation.fromEventId, "B");
  assert.equal(actual.conditionalComplementRecommendation.incrementalPercentage, 20);
  assert.equal(actual.conditionalComplementRecommendation.validated, false); assert.equal(actual.conditionalComplementRecommendation.inventoryValidated, true);
  assert.equal(header.currentCoveredPercentage, 80); assert.equal(header.currentPendingPercentage, 20);
  assert.equal(header.recommendedComplement.fromEventId, "B"); assert.match(header.recommendedComplement.fromLabel, /Evento B/);
  assert.equal(header.recommendedComplement.incrementalPercentageLabel, "20%"); assert.equal(header.requiresTimeVerification, true);
  assert.equal(header.proposedTotalPercentageLabel, "100%"); assert.equal(header.proposedPendingPercentageLabel, "0%");
  assert.equal(header.status, "conditional_proposal_complete"); assert.equal(header.proposedComplete, true);
  assert.deepEqual(header.acceptedContributions.map(origin => origin.fromEventId), ["A"]);
  assert.equal(input.plan.selectedTransfers.some(route => route.fromEventId === "B"), false); assert.deepEqual(input.plan, before);
});

test("con igual aporte en el encabezado se prefiere el complemento con traslado ya verificado", () => {
  const { plan, events } = headerFixture({ readyFull: true }), header = Presentation.build(plan, events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A").headerCompletion;
  assert.equal(header.recommendedComplement.fromEventId, "C"); assert.equal(header.recommendedComplement.validated, true);
  assert.equal(header.recommendedComplement.incrementalPercentage, 20); assert.equal(header.requiresTimeVerification, false);
  assert.equal(header.status, "safe_proposal_complete");
});

test("89.5% de afinidad del origen no se transforma en un faltante inventado de 10.5%", () => {
  const { plan, events } = headerFixture({ affinityCase: true }), card = Presentation.build(plan, events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A"), header = card.headerCompletion;
  assert.equal(card.percentageLabel, "89.5%"); assert.equal(header.affinityLabel, "89.5%");
  assert.equal(header.currentCoveredPercentageLabel, "85%"); assert.equal(header.currentPendingPercentageLabel, "15%");
  assert.equal(header.recommendedComplement.fromEventId, "B"); assert.equal(header.recommendedComplement.incrementalPercentageLabel, "15%");
  assert.equal(header.proposedTotalPercentageLabel, "100%"); assert.equal(header.proposedPendingPercentageLabel, "0%");
});

test("una propuesta condicional vencida o sin validación de existencias no aparece en el encabezado", () => {
  for (const field of ["baselineSnapshotId", "baseSelectionSignature", "inventoryValidated"]) {
    const { plan, events } = headerFixture(); assert.ok(plan.conditionalComplementRecommendations.length);
    plan.conditionalComplementRecommendations[0][field] = field === "inventoryValidated" ? false : "version-anterior";
    const card = Presentation.build(plan, events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A");
    assert.equal(card.destinationCompletion.conditionalComplementRecommendation, null);
    assert.equal(card.headerCompletion.recommendedComplement.fromEventId, "C");
    assert.equal(card.headerCompletion.proposedTotalPercentage, 90); assert.equal(card.headerCompletion.proposedComplete, false);
  }
});

test("el encabezado conserva un pendiente exacto aunque el redondeo de una cantidad pequeña muestre cero por ciento", () => {
  const { plan } = safeFixture(); plan.safeComplementRecommendations = []; plan.conditionalComplementRecommendations = [];
  const row = plan.rows.find(row => row.warehouseInventoryId === "consola"); row.eventQuantities.destino = 2000000;
  plan.rows = [row];
  plan.selectedTransfers = plan.selectedTransfers.filter(route => route.warehouseInventoryId === "consola").map(route => ({ ...route, quantity: 1999999 }));
  const card = Presentation.build(plan, plan.events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A"), header = card.headerCompletion;
  assert.equal(header.currentPendingPercentage, 0); assert.equal(header.hasRemainingEquipment, true);
  assert.equal(header.currentCoveredPercentageLabel, ">99.9%"); assert.equal(header.currentPendingPercentageLabel, "<0.1%");
  assert.equal(header.proposedTotalPercentageLabel, ">99.9%"); assert.equal(header.proposedPendingPercentageLabel, "<0.1%");
  assert.equal(header.acceptedContributions[0].percentageLabel, ">99.9%");
  assert.equal(header.proposedComplete, false); assert.equal(header.status, "needs_review");
  assert.equal(card.destinationCompletion.coveredPercentageLabel, ">99.9%", "el detalle y el encabezado conservan el mismo saldo físico sin prometer el cien por ciento");
  assert.equal(card.destinationCompletion.items[0].quantity, 1);
});

test("una propuesta casi completa conserva el pendiente minúsculo en las etiquetas del encabezado", () => {
  const input = safeFixture(), row = input.plan.rows.find(row => row.warehouseInventoryId === "consola");
  input.plan.rows = [row]; row.eventQuantities.destino = 2000000;
  input.plan.selectedTransfers = input.plan.selectedTransfers.filter(route => route.warehouseInventoryId === "consola").map(route => ({ ...route, quantity: 1999998 }));
  const rec = input.plan.safeComplementRecommendations[0], item = rec.items[0], candidate = input.plan.candidates.find(entry => entry.id === item.transferId);
  candidate.quantity = 2; candidate.maxQuantity = 2;
  item.quantity = 1; item.totalQuantity = 1;
  rec.transferEdits = rec.transferEdits.map(edit => ({ ...edit, quantity: input.plan.selectedTransfers.find(route => route.id === edit.id)?.quantity ?? edit.quantity }));
  const card = Presentation.build(input.plan, input.events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A"), header = card.headerCompletion;
  assert.ok(header.recommendedComplement); assert.equal(header.recommendedComplement.items[0].quantity, 1);
  assert.equal(header.recommendedComplement.incrementalPercentageLabel, "<0.1%");
  assert.equal(header.proposedTotalPercentageLabel, ">99.9%"); assert.equal(header.proposedPendingPercentageLabel, "<0.1%");
  assert.equal(header.proposedComplete, false); assert.equal(header.status, "safe_proposal_partial");
});

test("el selector conserva todos los orígenes complementarios válidos, ordenados por aporte, sin acreditar propuestas", () => {
  const input = headerFixture(), before = copy(input.plan), actual = completion(input.plan, input.events);
  assert.deepEqual(actual.complementOptions.map(option => [option.fromEventId, option.incrementalPercentage, option.requiresTimeVerification]),
    [["B", 20, true], ["C", 10, false]]);
  for (const option of actual.complementOptions) {
    assert.ok(option.candidateId); assert.match(option.fromLabel, new RegExp(`Evento ${option.fromEventId}`));
    assert.ok(option.fromDate); assert.ok(option.toDate); assert.ok(option.deliveryNeededAt);
    assert.equal(option.deliveryPhase, "event"); assert.equal(option.inventoryValidated, true);
    for (const route of input.plan.selectedTransfers) assert.ok(option.selectedTransferIds.includes(route.id));
  }
  assert.equal(actual.coveredPercentage, 80); assert.equal(actual.pendingPercentage, 20);
  assert.deepEqual(input.plan, before);
});

test("con aporte igual el selector ordena primero el traslado verificado y no duplica origen, destino y fase", () => {
  const input = headerFixture({ readyFull: true });
  input.plan.safeComplementOptions.push(copy(input.plan.safeComplementOptions[0]));
  input.plan.conditionalComplementOptions.push(copy(input.plan.conditionalComplementOptions[0]));
  const options = completion(input.plan, input.events).complementOptions;
  assert.deepEqual(options.map(option => [option.fromEventId, option.incrementalPercentage]), [["C", 20], ["B", 20]]);
});

test("las opciones vencidas o que quitan selecciones se omiten sin ocultar otros donantes válidos", () => {
  for (const invalid of ["snapshot", "selection", "inventory", "dropped-route", "candidate"]) {
    const input = headerFixture(), option = input.plan.conditionalComplementOptions[0];
    if (invalid === "snapshot") option.baselineSnapshotId = "anterior";
    if (invalid === "selection") option.baseSelectionSignature = "anterior";
    if (invalid === "inventory") option.inventoryValidated = false;
    if (invalid === "dropped-route") option.selectedTransferIds = option.selectedTransferIds.filter(id => id !== input.plan.selectedTransfers[0].id);
    if (invalid === "candidate") input.plan.candidates = input.plan.candidates.filter(candidate => candidate.id !== option.items[0].transferId);
    assert.deepEqual(completion(input.plan, input.events).complementOptions.map(entry => entry.fromEventId), ["C"], invalid);
  }
});

test("al elegir primero el donante menor, el siguiente propone solamente el saldo y se completa sin duplicar equipo", () => {
  const input = headerFixture(), originalEvents = copy(input.events), originalInventory = copy(input.inventory);
  const lesser = completion(input.plan, input.events).complementOptions.find(option => option.fromEventId === "C");
  const apply = proposal => Draft.analyze(input.events, input.inventory, { ...input.options,
    selectedTransferIds: proposal.selectedTransferIds, transferEdits: proposal.transferEdits,
    splitAuthorizedOrigins: proposal.splitAuthorizedOrigins, deliveryAuthorizedTransferIds: proposal.deliveryAuthorizedTransferIds });
  const partialPlan = apply(lesser), partial = completion(partialPlan, input.events);
  assert.equal(partial.coveredPercentage, 90); assert.equal(partial.pendingPercentage, 10);
  const next = partial.complementOptions.find(option => option.fromEventId === "B");
  assert.ok(next); assert.equal(next.incrementalPercentage, 10); assert.equal(next.projectedCoveredPercentage, 100);
  assert.deepEqual(next.items.map(item => [item.warehouseInventoryId, item.quantity]), [["ref-8", 1]]);
  for (const prior of partialPlan.selectedTransfers) assert.ok(next.selectedTransferIds.includes(prior.id));
  const completePlan = apply(next), view = Presentation.build(completePlan, input.events, { includeAlternatives: true });
  const card = view.cards.find(card => card.fromEventId === "A" && card.toEventId === "destino");
  assert.equal(card.destinationCompletion.coveredPercentage, 100); assert.equal(card.destinationCompletion.pendingPercentage, 0);
  assert.equal(card.headerCompletion.status, "selected_complete"); assert.equal(card.headerCompletion.hasRemainingEquipment, false);
  assert.deepEqual(card.additionalEquipmentItems, []); assert.deepEqual(card.destinationCompletion.complementOptions, []);
  assert.deepEqual(card.destinationCompletion.contributions.map(origin => [origin.fromEventId, origin.percentage]), [["A", 80], ["B", 10], ["C", 10]]);
  assert.deepEqual(input.events, originalEvents); assert.deepEqual(input.inventory, originalInventory);
});

test("equipo completo vacía únicamente el saldo reutilizable y conserva los consumibles para preparación o compra", () => {
  const input = fixture(), preview = Draft.analyze(input.events, input.inventory, input.options);
  const plan = Draft.analyze(input.events, input.inventory, { ...input.options,
    selectedTransferIds: preview.candidates.filter(candidate => candidate.toEventId === "destino").map(candidate => candidate.id) });
  plan.rows.push({ id: "consumible", warehouseInventoryId: "cinta", description: "Cinta consumible", itemType: "consumible", eventQuantities: { destino: 3 } });
  const before = copy(plan), card = Presentation.build(plan, input.events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A");
  assert.equal(card.destinationCompletion.coveredPercentage, 100); assert.equal(card.headerCompletion.status, "selected_complete");
  assert.deepEqual(card.additionalEquipmentItems, []);
  assert.deepEqual(card.additionalConsumableItems.map(item => [item.warehouseInventoryId, item.quantity]), [["cinta", 3]]);
  assert.deepEqual(card.additionalItems.map(item => [item.warehouseInventoryId, item.quantity]), [["cinta", 3]], "el contrato anterior de PDF conserva los consumibles");
  assert.deepEqual(plan, before);
});

test("equipo sin identificar permanece visible y bloquea el cien por ciento aunque los otros equipos estén cubiertos", () => {
  const input = fixture(), preview = Draft.analyze(input.events, input.inventory, input.options);
  const plan = Draft.analyze(input.events, input.inventory, { ...input.options,
    selectedTransferIds: preview.candidates.filter(candidate => candidate.toEventId === "destino").map(candidate => candidate.id) });
  plan.rows.push({ id: "sin-id", description: "Equipo sin identificar", itemType: "equipo", pendingIdentification: true, eventQuantities: { destino: 2 } });
  const card = Presentation.build(plan, input.events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A");
  assert.equal(card.headerCompletion.hasRemainingEquipment, true); assert.equal(card.headerCompletion.proposedComplete, false);
  assert.notEqual(card.headerCompletion.status, "selected_complete"); assert.equal(card.destinationCompletion.coveredPercentage, 66.7);
  assert.deepEqual(card.additionalEquipmentItems.map(item => [item.description, item.quantity, item.pendingIdentification]), [["Equipo sin identificar", 2, true]]);
  assert.deepEqual(card.destinationCompletion.complementOptions, []);
});

test("un equipo que no se envía sigue como sobrante del origen y adicional del destino sin eliminar su cantidad", () => {
  const { plan, events } = safeFixture();
  const removed = plan.selectedTransfers.find(transfer => transfer.warehouseInventoryId === "consola");
  plan.selectedTransfers = plan.selectedTransfers.filter(transfer => transfer.id !== removed.id);
  const card = Presentation.build(plan, events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A");
  assert.equal(card.unusedItems.find(item => item.warehouseInventoryId === "consola").quantity, 2);
  assert.equal(card.additionalEquipmentItems.find(item => item.warehouseInventoryId === "consola").quantity, 3);
  assert.equal(card.destinationCompletion.pendingPercentage, 50);
});

test("80 más 15 más 5 usan la misma demanda del destino y solo el último aporte vacía el saldo", () => {
  const demand = requirements({ unidades: 20 }), principal = route("principal", "A", { unidades: 16 });
  const second = route("complemento-1", "B", { unidades: 3 }), last = route("complemento-2", "C", { unidades: 1 });
  const before = copy({ demand, principal, second, last });
  for (const [routes, percentages, covered, pending] of [
    [[principal], [80], 80, 20], [[principal, second], [80, 15], 95, 5], [[principal, second, last], [80, 15, 5], 100, 0]
  ]) {
    const result = Presentation.destinationCompletion(demand, routes);
    assert.equal(result.coverageBasis, "destination_required_equipment");
    assert.deepEqual(result.contributions.map(origin => origin.percentage), percentages);
    assert.equal(result.coveredPercentage, covered); assert.equal(result.pendingPercentage, pending);
    assert.equal(result.isComplete, pending === 0); assert.equal(result.hasRemainingEquipment, pending !== 0);
    assert.equal(result.items[0].quantity, pending / 5);
    assert.equal(sumPercentages(result), 100);
  }
  assert.deepEqual({ demand, principal, second, last }, before);
});

test("el saldo físico pequeño se conserva en todas las etiquetas de cobertura y aportes", () => {
  const result = Presentation.destinationCompletion(requirements({ unidades: 2000000 }), [route("principal", "A", { unidades: 1999999 })]);
  assert.equal(result.coveredPercentage, 100, "la asignación numérica heredada conserva sus décimas");
  assert.equal(result.pendingPercentage, 0); assert.equal(result.coveredPercentageLabel, ">99.9%");
  assert.equal(result.pendingPercentageLabel, "<0.1%"); assert.equal(result.contributions[0].percentageLabel, ">99.9%");
  assert.equal(result.hasRoundedRemainder, true); assert.equal(result.hasRemainingEquipment, true); assert.equal(result.isComplete, false);
  assert.equal(result.coverageState, "partial"); assert.equal(result.items[0].quantity, 1);
});

test("un aporte positivo minúsculo no se muestra como cero ni convierte otro aporte parcial en cien", () => {
  const demand = requirements({ unidades: 2000000 }), tiny = route("pequeño", "B", { unidades: 1 });
  const partial = Presentation.destinationCompletion(demand, [tiny]);
  assert.equal(partial.coveredPercentageLabel, "<0.1%"); assert.equal(partial.pendingPercentageLabel, ">99.9%");
  assert.equal(partial.contributions[0].percentageLabel, "<0.1%"); assert.equal(partial.items[0].quantity, 1999999);
  const complete = Presentation.destinationCompletion(demand, [route("principal", "A", { unidades: 1999999 }), tiny]);
  assert.equal(complete.coveredPercentageLabel, "100%"); assert.equal(complete.pendingPercentageLabel, "0%");
  assert.deepEqual(complete.contributions.map(origin => origin.percentageLabel), [">99.9%", "<0.1%"]);
  assert.equal(complete.isComplete, true); assert.equal(complete.coverageState, "complete"); assert.equal(complete.items[0].quantity, 0);
});

test("el selector, la recomendación y el encabezado califican igual una proyección con equipo pendiente", () => {
  const input = safeFixture(), row = input.plan.rows.find(row => row.warehouseInventoryId === "consola");
  input.plan.rows = [row]; row.eventQuantities.destino = 2000000;
  input.plan.selectedTransfers = input.plan.selectedTransfers.filter(route => route.warehouseInventoryId === "consola").map(route => ({ ...route, quantity: 1999998 }));
  const proposal = input.plan.safeComplementRecommendations[0], item = proposal.items[0];
  const candidate = input.plan.candidates.find(entry => entry.id === item.transferId);
  candidate.quantity = 2; candidate.maxQuantity = 2; item.quantity = 1; item.totalQuantity = 1;
  proposal.transferEdits = proposal.transferEdits.map(edit => ({ ...edit, quantity: input.plan.selectedTransfers.find(route => route.id === edit.id)?.quantity ?? edit.quantity }));
  input.plan.safeComplementOptions = [copy(proposal)]; input.plan.conditionalComplementOptions = [];
  const before = copy(input.plan), card = Presentation.build(input.plan, input.events, { includeAlternatives: true }).cards.find(card => card.fromEventId === "A");
  const actual = card.destinationCompletion;
  for (const suggestion of [actual.safeComplementRecommendation, ...actual.complementOptions]) {
    assert.ok(suggestion); assert.equal(suggestion.incrementalPercentageLabel, "<0.1%");
    assert.equal(suggestion.projectedCoveredPercentageLabel, ">99.9%"); assert.equal(suggestion.pendingPercentageAfterLabel, "<0.1%");
    assert.equal(suggestion.projectedIsComplete, false); assert.equal(suggestion.projectedHasRemainingEquipment, true);
    assert.equal(suggestion.projectedDestinationCompletion.items[0].quantity, 1);
    assert.equal(suggestion.applied, false); assert.equal(suggestion.provisional, true);
  }
  assert.equal(card.headerCompletion.currentCoveredPercentageLabel, actual.coveredPercentageLabel);
  assert.equal(card.headerCompletion.proposedTotalPercentageLabel, actual.complementOptions[0].projectedCoveredPercentageLabel);
  assert.equal(card.headerCompletion.proposedComplete, false); assert.equal(actual.items[0].quantity, 2);
  assert.deepEqual(input.plan, before);
});

test("equipo sin identificar o sin clasificación impide completar aunque los otros equipos estén cubiertos", () => {
  for (const extra of [
    { rowId: "sin-id", description: "Identificación pendiente", quantity: 1, pendingIdentification: true },
    { warehouseInventoryId: "sin-tipo", description: "Clasificación pendiente", quantity: 1, pendingClassification: true }
  ]) {
    const result = Presentation.destinationCompletion(requirements({ unidades: 1 }, [extra]), [route("principal", "A", { unidades: 1, "sin-tipo": 1 })]);
    assert.equal(result.isComplete, false); assert.equal(result.hasRemainingEquipment, true); assert.equal(result.coveredPercentageLabel, "50%");
    assert.equal(result.items.find(row => row.description === extra.description).quantity, 1);
  }
});

test("agrupar filas de una referencia conserva una identificación o clasificación pendiente en cualquier orden", () => {
  for (const flag of ["pendingIdentification", "pendingClassification", "preferredPurchase", "procurementChoice"]) {
    const input = fixture(), preview = Draft.analyze(input.events, input.inventory, input.options);
    const plan = Draft.analyze(input.events, input.inventory, { ...input.options,
      selectedTransferIds: preview.candidates.filter(candidate => candidate.toEventId === "destino").map(candidate => candidate.id) });
    const original = plan.rows.find(row => row.warehouseInventoryId === "consola"); original.eventQuantities.destino = 2;
    const review = { ...copy(original), id: "fila-revision", eventQuantities: { destino: 1 }, [flag]: flag === "procurementChoice" ? "rent" : true };
    for (const order of [[review, ...plan.rows], [...plan.rows, review]]) {
      const view = Presentation.build({ ...plan, rows: order }, input.events, { includeAlternatives: true });
      const card = view.cards.find(card => card.fromEventId === "A" && card.toEventId === "destino");
      assert.equal(card.destinationCompletion.isComplete, false, flag);
      assert.equal(card.destinationCompletion.items.find(item => item.warehouseInventoryId === "consola").quantity, 3);
      assert.notEqual(card.headerCompletion.status, "selected_complete");
    }
  }
});

test("cada tarjeta elegida del mismo destino conserva el faltante y los donantes para completarlo", () => {
  const input = headerFixture(), destination = input.events.find(event => event.id === "destino");
  destination.sections[0].items.push({ warehouseInventoryId: "consumo", description: "Consumible sintético", quantity: 3 });
  input.inventory.state.items.push({ id: "consumo", name: "Consumible sintético", itemType: "consumible", quantity: 1 });
  const before = copy({ events: input.events, inventory: input.inventory });
  const base = Draft.analyze(input.events, input.inventory, { ...input.options, selectedTransferIds: input.plan.selectedTransferIds,
    transferEdits: input.plan.transferEdits, routeEstimates: input.plan.routeEstimates });
  const apply = proposal => Draft.analyze(input.events, input.inventory, { ...input.options,
    selectedTransferIds: proposal.selectedTransferIds, transferEdits: proposal.transferEdits,
    splitAuthorizedOrigins: proposal.splitAuthorizedOrigins, deliveryAuthorizedTransferIds: proposal.deliveryAuthorizedTransferIds });
  const first = completion(base, input.events).complementOptions.find(option => option.fromEventId === "C");
  assert.ok(first); const partial = apply(first), partialBefore = copy(partial);
  const cards = Presentation.build(partial, input.events, { includeAlternatives: true }).cards.filter(card => card.selected && card.toEventId === "destino");
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.equal(card.showAdditionalItems, true, `el segundo origen también debe poder completar desde su tarjeta: ${card.fromEventId}`);
    assert.equal(card.destinationCompletion.coveredPercentageLabel, "90%");
    assert.deepEqual(card.additionalEquipmentItems.map(item => [item.warehouseInventoryId, item.quantity]), [["ref-8", 1]]);
    const remainingDonor = card.destinationCompletion.complementOptions.find(option => option.fromEventId === "B");
    assert.ok(remainingDonor); assert.equal(remainingDonor.incrementalPercentageLabel, "10%");
    assert.deepEqual(card.additionalConsumableItems.map(item => [item.warehouseInventoryId, item.quantity]), [["consumo", 3]]);
  }
  assert.deepEqual(partial, partialBefore, "mostrar el mismo saldo en varias tarjetas no duplica ni cambia la demanda");
  const final = apply(cards[1].destinationCompletion.complementOptions.find(option => option.fromEventId === "B"));
  const completedCards = Presentation.build(final, input.events, { includeAlternatives: true }).cards.filter(card => card.selected && card.toEventId === "destino");
  assert.equal(completedCards.length, 3);
  for (const card of completedCards) {
    assert.equal(card.showAdditionalItems, true); assert.equal(card.headerCompletion.status, "selected_complete");
    assert.deepEqual(card.additionalEquipmentItems, []); assert.deepEqual(card.destinationCompletion.complementOptions, []);
    assert.deepEqual(card.additionalConsumableItems.map(item => [item.warehouseInventoryId, item.quantity]), [["consumo", 3]]);
  }
  assert.equal(final.rows.find(row => row.warehouseInventoryId === "consumo").purchase, 2);
  assert.ok(final.selectedTransfers.every(route => route.warehouseInventoryId !== "consumo"));
  assert.deepEqual({ events: input.events, inventory: input.inventory }, before);
});
