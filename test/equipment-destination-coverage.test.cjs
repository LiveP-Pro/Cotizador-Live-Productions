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
