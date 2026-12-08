"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const equipmentIdentity = require("./equipment-identity.js");
const routeBundles = require("./equipment-route-bundles.cjs");
const equipmentLocation = require("./equipment-location.js");
const routePolicy = require("./equipment-route-policy.cjs");
const routeEstimateIndex = Symbol("normalized directed route estimates");
const fixedCustodyScenario = Symbol("internal fixed-custody scenario");

function invalid(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function text(value) { return String(value ?? "").trim(); }
function key(value) { return text(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es-GT").replace(/\s+/g, " "); }
function validId(value) { return /^[A-Za-z0-9][A-Za-z0-9_-]{0,239}$/.test(String(value ?? "")); }
function quantity(value, label = "La cantidad") {
  if (value === "" || value === null || value === undefined || !["number", "string"].includes(typeof value)) throw invalid(`${label} debe ser un número válido.`);
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) throw invalid(`${label} debe ser un número mayor o igual a cero.`);
  return result;
}
function stamp(previous, now) { return new Date(Math.max(Number(now), Date.parse(previous || "") + 1 || 0)).toISOString(); }
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((name) => `${JSON.stringify(name)}:${stable(value[name])}`).join(",")}}`;
  return JSON.stringify(value);
}
function eventComparable(event) {
  const candidate = clone(event);
  ["createdAt", "updatedAt", "updatedBy", "cancelledAt", "cancelledBy"].forEach((name) => delete candidate[name]);
  return stable(candidate);
}
function localTime(value) {
  const literal = text(value);
  if (!literal) return NaN;
  // datetime-local values in this application belong to Guatemala (UTC-06).
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(literal) ? `${literal}-06:00` : literal;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(normalized)) return NaN;
  const parsed = Date.parse(normalized);
  const match = literal.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!match || Number(match[2]) > 12 || Number(match[3]) > new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate()
      || Number(match[2]) < 1 || Number(match[3]) < 1 || Number(match[4]) > 23 || Number(match[5]) > 59) return NaN;
  return parsed;
}
function eventReservationStartAt(event) {
  const required = event.setupApplies === false ? event.startAt || "" : event.setupAt || "";
  const out = localTime(event.equipmentOutAt), start = localTime(required);
  return Number.isFinite(out) && (!Number.isFinite(start) || out < start) ? event.equipmentOutAt : required || event.equipmentOutAt || "";
}
function deliveryQuantity(event, itemId) {
  return (event.equipmentDeliveryPlan || []).filter(entry => entry.phase === "event" && text(entry.warehouseInventoryId) === text(itemId))
    .reduce((sum, entry) => sum + Number(entry.quantity), 0);
}
function normalizeDeliveryPlan(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw invalid("El plan de entregas debe ser una lista de cantidades por equipo.");
  return raw.map(entry => {
    if (!entry || entry.phase !== "event" || !text(entry.warehouseInventoryId) || !(quantity(entry.quantity) > 0)) throw invalid("Cada entrega posterior necesita equipo, cantidad positiva y la fase del evento.");
    if (["neededAt", "deliveryNeededAt", "setupAt", "startAt"].some(field => text(entry[field]))) throw invalid("La entrega posterior usa el inicio del evento; no admite una fecha independiente.");
    if (entry.transferId !== undefined && !validId(entry.transferId)) throw invalid("La entrega tiene un identificador de trasiego no válido.");
    return { warehouseInventoryId: text(entry.warehouseInventoryId), quantity: Number(entry.quantity), phase: "event",
      ...(["draft-transfer", "approved-delivery"].includes(entry.source) ? { source: entry.source } : {}), ...(entry.transferId ? { transferId: entry.transferId } : {}) };
  });
}
function assertDeliveryPlan(event, inventory, resolver) {
  const entries = normalizeDeliveryPlan(event.equipmentDeliveryPlan);
  if (!entries.length) return;
  if (event.setupApplies === false || !(localTime(event.startAt) > localTime(event.setupAt))) throw invalid("La entrega posterior necesita un montaje anterior al inicio del evento.");
  const items = (inventory?.state || inventory || {}).items || [];
  for (const id of new Set(entries.map(entry => entry.warehouseInventoryId))) {
    const item = items.find(entry => !entry.archived && String(entry.id) === id);
    if (!item || equipmentIdentity.itemType(item) === "consumible" || equipmentIdentity.classification(item).pending) throw invalid("Solo el equipo identificado y no consumible admite una entrega posterior al montaje.");
    if (deliveryQuantity(event, id) > eventItemQuantity(event, id, inventory, resolver) + 1e-9) throw invalid("Las entregas posteriores superan la cantidad requerida por el evento.", 409);
  }
}
function eventTiming(event) {
  const setup = localTime(eventReservationStartAt(event));
  const start = localTime(event.startAt);
  const end = localTime(event.endAt);
  const returned = localTime(event.equipmentInAt);
  const teardown = localTime(event.teardownAt);
  // Legacy windows already reserve from setup until return. Their missing
  // event start/end never makes their equipment available to another event.
  const complete = [setup, returned].every(Number.isFinite);
  const actualSetup = event.setupApplies === false ? NaN : localTime(event.setupAt);
  const supplied = [setup, actualSetup, start, end, teardown, returned].filter(Number.isFinite);
  if (supplied.some((value, index) => index && value < supplied[index - 1])) throw invalid("Revise las fechas: montaje, inicio, finalización y regreso a bodega deben seguir ese orden.");
  return { setup, start, end, returned, complete };
}
function lineObjects(event) {
  const result = [];
  for (const section of event.sections || []) {
    for (let index = 0; index < (section.items || []).length; index += 1) {
      const raw = section.items[index];
      const line = Array.isArray(raw) ? { quantity: raw[0], description: raw[1] } : raw;
      if (!line || typeof line !== "object") throw invalid("Cada línea de equipo debe incluir cantidad y descripción.");
      if (!text(line.description)) throw invalid("Una línea de equipo no tiene descripción.");
      result.push({ ...line, quantity: quantity(line.quantity), category: line.inventoryCategory || line.category || section.title || "", sectionId: section.id || "", sourceItemIndex: index });
    }
  }
  return result;
}
function normalizeEvent(id, raw) {
  if (!validId(id)) throw invalid("El identificador del evento no es válido.");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("El evento no es válido.");
  if (raw.id && raw.id !== id) throw invalid("El identificador del evento no coincide.");
  if (!Array.isArray(raw.sections)) throw invalid("El evento debe incluir sus secciones de equipo.");
  const event = clone({ ...raw, ...equipmentLocation.normalizeEventLocation(raw), id, status: raw.status === "cancelled" ? "cancelled" : "confirmed" });
  if (raw.equipmentDeliveryPlan !== undefined) event.equipmentDeliveryPlan = normalizeDeliveryPlan(raw.equipmentDeliveryPlan);
  if (event.setupApplies !== undefined && typeof event.setupApplies !== "boolean") throw invalid("Indique si el montaje aplica con un valor válido.");
  if (event.setupApplies === false && text(event.setupAt)) throw invalid("El evento indica que no aplica montaje y contiene una fecha de montaje. Revise ese dato antes de confirmar.");
  if (event.warehouseDispatchId && !validId(event.warehouseDispatchId)) throw invalid("El identificador de salida no es válido.");
  for (const name of ["setupAt", "startAt", "endAt", "teardownAt", "equipmentInAt", "equipmentOutAt"]) {
    if (text(event[name]) && !Number.isFinite(localTime(event[name]))) throw invalid(`La fecha ${name} no es válida.`);
  }
  for (const section of event.sections) {
    if (!section || !Array.isArray(section.items)) throw invalid("Cada sección debe incluir sus líneas de equipo.");
  }
  lineObjects(event);
  eventTiming(event);
  return event;
}

function effectiveEquipmentProcurementChoice(line, inventory, suppliedIdentity) {
  const choice = ["rent", "purchase", "save"].includes(line?.procurementChoice) ? line.procurementChoice : "";
  if (choice === "rent" || choice === "purchase") {
    const state = inventory?.state || inventory || {};
    const identity = suppliedIdentity || equipmentIdentity.resolve(line, state.items);
    // Contabilidad is authoritative for a resolved consumable. Its remaining
    // stock covers consumption before a purchase is requested, even when an
    // older event line says "rent" or "purchase". Keep the source line intact.
    // Resolving the item also preserves classification-review blocks below.
    if (identity.item && equipmentIdentity.itemType(identity.item) === "consumible") return "";
    // An explicitly declared external consumable has no verified own stock,
    // but it is still a purchase, never a rental or a reusable handoff.
    if (choice === "rent" && !identity.item && (line?.itemType === "consumible" || line?.consumable === true)) return "purchase";
    return choice;
  }
  if (choice !== "save") return choice;
  const state = inventory?.state || inventory || {};
  const itemId = text(line?.warehouseInventoryId);
  if (!itemId || !(state.items || []).some((item) => !item.archived && String(item.id) === itemId)) return choice;
  const receipts = Array.isArray(state.equipmentStockReceipts) ? state.equipmentStockReceipts : [];
  for (const claimed of Array.isArray(line.inventoryIngressReceipts) ? line.inventoryIngressReceipts : []) {
    if (!Number.isInteger(claimed?.index) || claimed.index < 0 || String(claimed.itemId || "") !== itemId) continue;
    const stored = receipts.find((receipt) => text(receipt.requestId) === text(claimed.requestId));
    const received = stored?.items?.[claimed.index];
    if (received && String(received.itemId) === itemId && Number.isFinite(Number(received.quantity))
        && Number(received.quantity) >= 0 && Number(received.quantity) === Number(claimed.quantity)) return "";
  }
  return choice;
}

function resolveEquipmentPurchasedLine(event, line, inventory) {
  if (line?.procurementChoice !== "purchase" || !text(event?.id) || !text(line?.id)) return line;
  const state = inventory?.state || inventory || {};
  const matches = (state.items || []).filter((item) => !item.archived && text(item.id) && Array.isArray(item.equipmentPurchaseLinks)
    && item.equipmentPurchaseLinks.some((link) => text(link?.requestId) && Number.isFinite(Number(link.receivedQuantity)) && Number(link.receivedQuantity) > 0
      && text(link.eventId) === event.id && text(link.itemId) === line.id && key(link.description) === key(line.description)));
  if (matches.length !== 1) return line;
  const item = matches[0];
  return { ...line, warehouseInventoryId: String(item.id), procurementChoice: "", procurementPreference: "purchase", inventoryCategory: item.category || line.inventoryCategory || line.category,
    itemType: equipmentIdentity.itemType(item) };
}

function eventItemQuantity(event, id, inventory, suppliedResolver) {
  const items = (inventory?.state || inventory || {}).items || [];
  const resolver = suppliedResolver || equipmentIdentity.createResolver(items);
  return lineObjects(event).filter((rawLine) => {
    const line = resolveEquipmentPurchasedLine(event, rawLine, inventory);
    // A received purchase link is server-side evidence, independent of a
    // renamed description. Unconfirmed legacy IDs must pass normal identity.
    const identity = line !== rawLine ? { item: items.find((item) => !item.archived && String(item.id) === String(line.warehouseInventoryId)) }
      : resolver.resolve(line);
    if (effectiveEquipmentProcurementChoice(line, inventory, identity)) return false;
    const resolved = identity.item;
    return resolved && String(resolved.id) === id;
  }).reduce((sum, line) => sum + line.quantity, 0);
}

// Travel is an operational estimate, never a distance inferred from a venue
// name. A directed estimate is deliberately separate from a confirmed route.
function normalizeEquipmentLogisticsOptions(raw = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("Las opciones de logística no son válidas.");
  const normalized = { ...raw };
  if (raw.travelMinutes !== undefined) normalized.travelMinutes = quantity(raw.travelMinutes, "El tiempo de transporte");
  if (raw.handlingMinutes !== undefined) normalized.handlingMinutes = quantity(raw.handlingMinutes, "El tiempo de desmontaje y preparación");
  if (raw.routeEstimates !== undefined && !Array.isArray(raw.routeEstimates)) throw invalid("Los tiempos por ruta deben ser una lista.");
  const pairs = new Set();
  normalized.routeEstimates = (raw.routeEstimates || []).map((estimate) => {
    if (!estimate || typeof estimate !== "object" || Array.isArray(estimate) || !text(estimate.fromPlace) || !text(estimate.toPlace)) throw invalid("Cada tiempo de ruta necesita lugar de origen y destino.");
    const pairKey = `${key(estimate.fromPlace)}\u0000${key(estimate.toPlace)}`;
    if (pairs.has(pairKey)) throw invalid("Hay tiempos repetidos para el mismo origen y destino.");
    pairs.add(pairKey);
    return { fromPlace: text(estimate.fromPlace), toPlace: text(estimate.toPlace),
      travelMinutes: quantity(estimate.travelMinutes, "El tiempo de transporte"),
      handlingMinutes: quantity(estimate.handlingMinutes, "El tiempo de desmontaje y preparación"),
      ...(estimate.distanceKm === undefined || estimate.distanceKm === "" || estimate.distanceKm === null ? {} : { distanceKm: quantity(estimate.distanceKm, "La distancia de la ruta") }) };
  });
  return normalized;
}

function logisticsRouteTiming(from, to, options) {
  const fromPlace = text(from.place); const toPlace = text(to.place);
  const samePlace = Boolean(fromPlace && toPlace && key(fromPlace) === key(toPlace));
  const manual = options[routeEstimateIndex] instanceof Map
    ? options[routeEstimateIndex].get(`${key(fromPlace)}\u0000${key(toPlace)}`)
    : options.routeEstimates.find((entry) => key(entry.fromPlace) === key(fromPlace) && key(entry.toPlace) === key(toPlace));
  const travelMinutes = manual ? manual.travelMinutes : samePlace ? 0 : options.travelMinutes ?? 60;
  const handlingMinutes = manual ? manual.handlingMinutes : options.handlingMinutes ?? 120;
  const ended = localTime(from.endAt);
  const teardown = localTime(from.teardownAt);
  const departure = Number.isFinite(ended) ? Number.isFinite(teardown) ? Math.max(ended, teardown) : ended : NaN;
  const departureAt = Number.isFinite(teardown) && teardown > ended ? from.teardownAt : from.endAt || "";
  const setup = localTime(eventReservationStartAt(to));
  const availableMinutes = Number.isFinite(departure) && Number.isFinite(setup) ? (setup - departure) / 60000 : null;
  const requiredMinutes = travelMinutes + handlingMinutes;
  return { fromPlace, toPlace, samePlace, travelMinutes, handlingMinutes, requiredMinutes,
    ...(manual?.distanceKm === undefined ? {} : { distanceKm: manual.distanceKm }),
    availableMinutes, slackMinutes: availableMinutes === null ? null : availableMinutes - requiredMinutes,
    departureAt, arrivalAt: Number.isFinite(departure) ? new Date(departure + requiredMinutes * 60000).toISOString() : "",
    setupAt: eventReservationStartAt(to), travelSource: manual ? "user" : samePlace ? "same-place" : "estimate",
    handlingSource: manual ? "user" : "estimate", requiresTimeConfirmation: !manual,
    missingPlace: !fromPlace || !toPlace,
    feasible: Boolean(fromPlace && toPlace && Number.isFinite(departure) && Number.isFinite(setup) && availableMinutes >= requiredMinutes) };
}

// A capacitated minimum-cost bipartite flow gives a maximum reuse matching.
// Every event needs q units; every predecessor link saves that many fleet
// units. Quantities are capacities, so 50,000 units do not create 50,000 nodes.
function matchEquipmentReuse(nodes, candidates, fixed) {
  const count = nodes.length; const source = count * 2; const sink = source + 1;
  const graph = Array.from({ length: sink + 1 }, () => []);
  function edge(from, to, capacity, cost, candidate) {
    const forward = { to, reverse: graph[to].length, capacity, initial: capacity, cost, candidate };
    const backward = { to: from, reverse: graph[from].length, capacity: 0, initial: 0, cost: -cost };
    graph[from].push(forward); graph[to].push(backward); return forward;
  }
  const incoming = new Map(); const outgoing = new Map();
  for (const link of fixed) {
    incoming.set(link.to, (incoming.get(link.to) || 0) + link.quantity);
    outgoing.set(link.from, (outgoing.get(link.from) || 0) + link.quantity);
  }
  for (let index = 0; index < count; index += 1) {
    edge(source, index, Math.max(0, nodes[index].quantity - (outgoing.get(index) || 0)), 0);
    edge(count + index, sink, Math.max(0, nodes[index].quantity - (incoming.get(index) || 0)), 0);
  }
  const refs = candidates.map((candidate) => edge(candidate.from, count + candidate.to,
    Math.min(nodes[candidate.from].quantity, nodes[candidate.to].quantity, candidate.quantityLimit ?? Infinity), candidate.cost, candidate));
  const epsilon = 1e-9;
  for (;;) {
    const distance = Array(graph.length).fill(Infinity); const previous = Array(graph.length);
    const queue = [source]; const queued = Array(graph.length).fill(false); queued[source] = true; distance[source] = 0;
    // Residual reverse arcs permit the solver to undo an early attractive
    // pairing when a later event needs that predecessor more.
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const from = queue[cursor]; queued[from] = false;
      for (let index = 0; index < graph[from].length; index += 1) {
        const arc = graph[from][index]; const nextDistance = distance[from] + arc.cost;
        if (arc.capacity <= epsilon || nextDistance >= distance[arc.to] - epsilon) continue;
        distance[arc.to] = nextDistance; previous[arc.to] = { from, index };
        if (!queued[arc.to]) { queue.push(arc.to); queued[arc.to] = true; }
      }
    }
    if (!Number.isFinite(distance[sink])) break;
    let amount = Infinity;
    for (let vertex = sink; vertex !== source;) { const path = previous[vertex]; const arc = graph[path.from][path.index]; amount = Math.min(amount, arc.capacity); vertex = path.from; }
    for (let vertex = sink; vertex !== source;) { const path = previous[vertex]; const arc = graph[path.from][path.index]; arc.capacity -= amount; graph[vertex][arc.reverse].capacity += amount; vertex = path.from; }
  }
  return [...fixed.map((entry) => ({ ...entry })), ...refs.flatMap((arc) => arc.initial - arc.capacity > epsilon ? [{ ...arc.candidate, quantity: arc.initial - arc.capacity }] : [])];
}

function buildEquipmentLogisticsPlan(row, reservations, confirmedTransfers, options, routePairs) {
  const warnings = []; const epsilon = 1e-9;
  const ownedCapacity = row.external ? 0 : row.capacity;
  const assumptions = ["Los trasiegos propuestos no reservan ni liberan equipo hasta confirmarlos.",
    "El cálculo revisa todos los eventos activos y conserva los que cruzan el período o están enlazados por un trasiego confirmado.",
    "Las rutas optimizan unidades de equipo; no suponen vehículos, conductores ni tiempos de tráfico disponibles."];
  const relevant = new Set(reservations.filter((entry) => entry.pendingLogistics || entry.planningStart <= options.planningTo && entry.planningEnd >= options.planningFrom).map((entry) => entry.eventId));
  for (let expanded = true; expanded;) {
    expanded = false;
    for (const transfer of confirmedTransfers) {
      if (!transfer.items.some((entry) => entry.warehouseInventoryId === row.warehouseInventoryId)) continue;
      if (relevant.has(transfer.fromEventId) || relevant.has(transfer.toEventId)) {
        for (const eventId of [transfer.fromEventId, transfer.toEventId]) if (!relevant.has(eventId)) { relevant.add(eventId); expanded = true; }
      }
    }
  }
  const scopedReservations = reservations.filter((entry) => relevant.has(entry.eventId));
  if (row.itemType === "consumible" || row.procurementChoice === "purchase") {
    const total = scopedReservations.reduce((sum, entry) => sum + entry.remainingQuantity, 0);
    return { requiredFleet: total, rentalPotential: 0, purchasePotential: Math.max(0, total - ownedCapacity), ownedCapacity,
      allocations: [], routes: [], rentalRoutes: [], warnings, assumptions, optimal: true, allActiveEventCount: reservations.length, plannedEventCount: scopedReservations.length };
  }
  let nodes = scopedReservations.filter((entry) => entry.remainingQuantity > 0).map((entry) => ({ ...entry, quantity: entry.remainingQuantity,
    setup: localTime(entry.setupAt), returned: localTime(entry.equipmentInAt) + entry.preparationMinutes * 60000,
    end: localTime(entry.endAt) })).sort((a, b) => (Number.isFinite(a.setup) ? a.setup : Infinity) - (Number.isFinite(b.setup) ? b.setup : Infinity) || String(a.eventId).localeCompare(String(b.eventId)));
  // Fixed zero-minute handoffs can order events at the exact same instant.
  // Their topology wins over lexical IDs, keeping every possible reuse arc
  // acyclic without silently inventing a positive event duration.
  const reservationKey = entry => entry.reservationId || entry.eventId;
  const declarations = [], usedOutgoing = new Map();
  for (const transfer of confirmedTransfers) {
    const line = transfer.items.find(entry => entry.warehouseInventoryId === row.warehouseInventoryId);
    if (!line) continue;
    const destination = nodes.find(entry => entry.eventId === transfer.toEventId && (entry.deliveryPhase === "event") === (transfer.deliveryPhase === "event"));
    if (!destination) continue;
    let remaining = line.quantity;
    for (const source of nodes.filter(entry => entry.eventId === transfer.fromEventId)) {
      const sourceKey = reservationKey(source), available = Math.max(0, source.quantity - (usedOutgoing.get(sourceKey) || 0));
      const amount = Math.min(remaining, available);
      if (!(amount > epsilon)) continue;
      declarations.push({ fromKey: sourceKey, toKey: reservationKey(destination), quantity: amount, kind: "confirmed", routeId: transfer.id, cost: 0 });
      usedOutgoing.set(sourceKey, (usedOutgoing.get(sourceKey) || 0) + amount); remaining -= amount;
    }
  }
  const indegree = new Map(nodes.map(entry => [reservationKey(entry), 0]));
  const fixedSuccessors = new Map();
  for (const link of declarations) {
    if (!fixedSuccessors.has(link.fromKey)) fixedSuccessors.set(link.fromKey, new Set());
    if (!fixedSuccessors.get(link.fromKey).has(link.toKey)) {
      fixedSuccessors.get(link.fromKey).add(link.toKey); indegree.set(link.toKey, indegree.get(link.toKey) + 1);
    }
  }
  const orderedNodes = [], emitted = new Set();
  while (orderedNodes.length < nodes.length) {
    const next = nodes.find(entry => !emitted.has(reservationKey(entry)) && indegree.get(reservationKey(entry)) === 0);
    if (!next) break;
    const id = reservationKey(next); emitted.add(id); orderedNodes.push(next);
    for (const nextId of fixedSuccessors.get(id) || []) indegree.set(nextId, indegree.get(nextId) - 1);
  }
  if (orderedNodes.length === nodes.length) nodes = orderedNodes;
  const indexById = new Map(nodes.map((entry, index) => [reservationKey(entry), index]));
  const fixed = declarations.map(link => ({ ...link, from: indexById.get(link.fromKey), to: indexById.get(link.toKey) }));
  const physicalPoints = [];
  let instantaneousPhysicalMinimum = 0;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const outgoingFixed = fixed.filter((link) => link.from === index);
    const incomingFixed = fixed.filter((link) => link.to === index).reduce((sum, link) => sum + link.quantity, 0);
    const sentFixed = outgoingFixed.reduce((sum, link) => sum + link.quantity, 0);
    const mandatory = Math.max(incomingFixed, sentFixed, Math.min(node.quantity, node.alreadyDispatched || 0));
    instantaneousPhysicalMinimum = Math.max(instantaneousPhysicalMinimum, mandatory);
    const chunks = [...outgoingFixed.map((link) => ({ quantity: link.quantity, end: nodes[link.to].setup })),
      { quantity: Math.max(0, mandatory - sentFixed), end: node.overdueDispatch || node.awaitingPhysicalReturn ? Infinity : node.returned }];
    for (const chunk of chunks) if (chunk.quantity > epsilon && Number.isFinite(node.setup)) {
      physicalPoints.push({ at: node.setup, change: chunk.quantity }, { at: chunk.end, change: -chunk.quantity });
    }
  }
  physicalPoints.sort((a, b) => a.at - b.at);
  let physicalCurrent = 0; let confirmedOwnedPeak = instantaneousPhysicalMinimum;
  for (let index = 0; index < physicalPoints.length;) {
    const at = physicalPoints[index].at; let change = 0;
    while (index < physicalPoints.length && physicalPoints[index].at === at) { change += physicalPoints[index].change; index += 1; }
    physicalCurrent += change; confirmedOwnedPeak = Math.max(confirmedOwnedPeak, physicalCurrent);
  }
  const candidates = []; const alternativeRoutes = [];
  const primaryDestinations = new Map((options.routePolicy?.primaryDestinations || []).map(pair => [pair.fromEventId, pair.toEventId]));
  const incomingKitAllocations = new Map((options.routePolicy?.incomingAllocations || []).map(pair => [routePolicy.pairId(pair.fromEventId, pair.toEventId), pair]));
  for (let from = 0; from < nodes.length; from += 1) for (let to = from + 1; to < nodes.length; to += 1) {
    const previous = nodes[from]; const next = nodes[to];
    if (previous.eventId === next.eventId) continue;
    if (previous.pendingLogistics || next.pendingLogistics || !Number.isFinite(previous.setup) || !Number.isFinite(next.setup)) continue;
    const warehouse = !previous.awaitingPhysicalReturn && !previous.overdueDispatch && previous.returned <= next.setup;
    if (options[fixedCustodyScenario]) {
      // Fixed transfers are already enforced by declarations above. A custody
      // validation needs all real warehouse continuations, but must not build
      // speculative direct routes merely to check an accepted fixed scenario.
      if (warehouse) candidates.push({ from, to, kind: "warehouse", route: null, quantityLimit: Infinity, wholeKitPriority: null, cost: 1 });
      continue;
    }
    const route = { ...logisticsRouteTiming(previous, next, options), ...(next.deliveryPhase === "event" ? {
      deliveryPhase: "event", deliveryNeededAt: next.startAt, requiresDeliveryConfirmation: false } : {}) };
    if (previous.place && next.place && Number.isFinite(previous.end) && previous.end <= next.setup) {
      const pairKey = `${key(previous.place)}\u0000${key(next.place)}`;
      if (!routePairs.has(pairKey)) routePairs.set(pairKey, { fromPlace: route.fromPlace, toPlace: route.toPlace,
        travelMinutes: route.travelMinutes, handlingMinutes: route.handlingMinutes, travelSource: route.travelSource,
        handlingSource: route.handlingSource, requiresTimeConfirmation: route.requiresTimeConfirmation, samePlace: route.samePlace });
    }
    const calendar = routePolicy.calendarPair({ ...previous, id: previous.eventId }, { ...next, id: next.eventId }, localTime);
    const direct = !row.external && !previous.awaitingPhysicalReturn && !previous.overdueDispatch && route.feasible && calendar.allowed;
    const outgoingFixed = fixed.filter(link => link.from === from).reduce((sum, link) => sum + link.quantity, 0);
    const incomingFixed = fixed.filter(link => link.to === to).reduce((sum, link) => sum + link.quantity, 0);
    const maxAlternative = Math.max(0, Math.min(previous.quantity - outgoingFixed, next.quantity - incomingFixed, ownedCapacity));
    if (direct && maxAlternative > epsilon) alternativeRoutes.push({ fromEventId: previous.eventId, toEventId: next.eventId,
      fromName: previous.name, toName: next.name, fromEventName: previous.name, toEventName: next.name,
      ...route, ...calendar, warehouseInventoryId: row.warehouseInventoryId, quantity: maxAlternative,
      requiresConfirmation: true, recommended: primaryDestinations.get(previous.eventId) === next.eventId,
      reason: "Alternativa del día permitido. Su combinación y cantidad se revalidan contra la custodia física antes de reducir renta." });
    const incomingKit = incomingKitAllocations.get(routePolicy.pairId(previous.eventId, next.eventId));
    const kitQuantity = incomingKit?.quantityByReference?.[row.warehouseInventoryId] || 0;
    const chosenDirect = direct && primaryDestinations.get(previous.eventId) === next.eventId && kitQuantity > epsilon;
    if (!warehouse && !chosenDirect) continue;
    candidates.push({ from, to, kind: warehouse ? "warehouse" : "direct", route: chosenDirect ? route : null,
      quantityLimit: warehouse ? Infinity : kitQuantity, wholeKitPriority: chosenDirect ? incomingKit.priorityLayer : null,
      // For the same maximum physical reuse, keep an approved whole kit on
      // its direct route before introducing a separate warehouse preparation.
      // Verified travel already participates in the whole-kit policy.
      cost: chosenDirect ? 0 : 1 });
  }
  // A later delivery is a visible proposal, never an automatic change of the
  // assembly deadline. It becomes a physical reuse arc only after the exact
  // reference and quantity have an authorized event-delivery allocation.
  for (const profile of options.kitPairProfiles?.values() || []) {
    if (profile.deliveryPhase !== "event" || !(profile.previewDeliveryVector?.[row.warehouseInventoryId] > epsilon)) continue;
    const previousNodes = nodes.filter(node => node.eventId === profile.from.id);
    if (!previousNodes.length || previousNodes.some(node => node.pendingLogistics || node.awaitingPhysicalReturn || node.overdueDispatch)) continue;
    const destination = routePolicy.deliveryEvent(profile.to, "event");
    const calendar = routePolicy.calendarPair(profile.from, destination, localTime);
    const timing = logisticsRouteTiming(profile.from, destination, options);
    if (!calendar.allowed || !timing.feasible || row.external) continue;
    const sourceQuantity = previousNodes.reduce((sum, node) => sum + node.quantity, 0);
    const outgoing = confirmedTransfers.filter(transfer => transfer.fromEventId === profile.from.id).flatMap(transfer => transfer.items)
      .filter(line => line.warehouseInventoryId === row.warehouseInventoryId).reduce((sum, line) => sum + line.quantity, 0);
    const incoming = confirmedTransfers.filter(transfer => transfer.toEventId === profile.to.id).flatMap(transfer => transfer.items)
      .filter(line => line.warehouseInventoryId === row.warehouseInventoryId).reduce((sum, line) => sum + line.quantity, 0);
    const availableQuantity = Math.max(0, Math.min(sourceQuantity - outgoing, (profile.destinationVector[row.warehouseInventoryId] || 0) - incoming, ownedCapacity));
    if (!(availableQuantity > epsilon)) continue;
    const authorizedQuantity = profile.authorizedDeliveryVector?.[row.warehouseInventoryId] || 0;
    if (availableQuantity <= authorizedQuantity + epsilon) continue;
    alternativeRoutes.push({ fromEventId: profile.from.id, toEventId: profile.to.id, fromName: profile.from.name, toName: profile.to.name,
      fromEventName: profile.from.name, toEventName: profile.to.name, ...timing, ...calendar,
      deliveryPhase: "event", deliveryNeededAt: profile.to.startAt, requiresDeliveryConfirmation: true,
      authorizedQuantity,
      warehouseInventoryId: row.warehouseInventoryId, quantity: availableQuantity, requiresConfirmation: true, recommended: false,
      reason: "Entrega complementaria antes del inicio del evento. Requiere aceptar expresamente que esta cantidad no es necesaria durante el montaje." });
  }
  const matched = matchEquipmentReuse(nodes, candidates, fixed);
  const incoming = Array(nodes.length).fill(0); const outgoing = Array.from({ length: nodes.length }, () => []);
  for (const link of matched) { incoming[link.to] += link.quantity; outgoing[link.from].push({ ...link, remaining: link.quantity }); }
  for (const entries of outgoing) entries.sort((a, b) => Number(b.kind === "confirmed") - Number(a.kind === "confirmed") || a.to - b.to);
  const paths = [];
  function walk(index, amount, eventIndexes, links) {
    let remaining = amount;
    for (const link of outgoing[index]) {
      const used = Math.min(remaining, link.remaining);
      if (used <= epsilon) continue;
      link.remaining -= used; remaining -= used;
      walk(link.to, used, [...eventIndexes, link.to], [...links, link]);
      if (remaining <= epsilon) break;
    }
    if (remaining > epsilon) paths.push({ quantity: remaining, eventIndexes, links,
      mustOwn: links.some((link) => link.kind === "confirmed"), hasPhysicalDispatch: eventIndexes.some((eventIndex) => nodes[eventIndex].alreadyDispatched > 0 || nodes[eventIndex].awaitingPhysicalReturn) });
  }
  const roots = nodes.map((entry, index) => ({ entry, index, amount: entry.quantity - incoming[index],
    priority: fixed.some((link) => link.from === index) ? 2 : entry.alreadyDispatched > 0 || entry.awaitingPhysicalReturn ? 1 : 0 }))
    .filter((root) => root.amount > epsilon).sort((a, b) => b.priority - a.priority || a.index - b.index);
  // Start mandatory-owned chains before optional rented starts. At a shared
  // event, their confirmed continuation must stay on the same physical path.
  for (const root of roots) walk(root.index, root.amount, [root.index], []);
  paths.sort((a, b) => Number(b.mustOwn) - Number(a.mustOwn) || Number(b.hasPhysicalDispatch) - Number(a.hasPhysicalDispatch)
    || Math.min(...a.links.filter(link => link.wholeKitPriority !== null && link.wholeKitPriority !== undefined).map(link => link.wholeKitPriority), Infinity)
      - Math.min(...b.links.filter(link => link.wholeKitPriority !== null && link.wholeKitPriority !== undefined).map(link => link.wholeKitPriority), Infinity)
    || nodes[a.eventIndexes[0]].setup - nodes[b.eventIndexes[0]].setup || nodes[a.eventIndexes[0]].eventId.localeCompare(nodes[b.eventIndexes[0]].eventId));
  const requiredFleet = nodes.reduce((sum, entry) => sum + entry.quantity, 0) - matched.reduce((sum, link) => sum + link.quantity, 0);
  let available = ownedCapacity; const allocations = []; const routes = new Map(); const rentalRoutes = new Map();
  let mandatoryShortage = 0;
  for (const path of paths) {
    const owned = Math.min(available, path.quantity); available -= owned;
    if (path.mustOwn && owned < path.quantity - epsilon) mandatoryShortage += path.quantity - owned;
    const common = { eventIds: path.eventIndexes.map((index) => nodes[index].eventId), routeIds: path.links.filter((link) => link.kind === "confirmed").map((link) => link.routeId) };
    if (owned > epsilon) allocations.push({ ...common, quantity: owned, source: "warehouse" });
    const rented = path.quantity - owned;
    if (rented > epsilon) allocations.push({ ...common, quantity: rented, source: path.mustOwn ? "unallocated" : "rental" });
    for (const link of path.links) {
      if (link.kind === "confirmed" || !link.route) continue;
      const from = nodes[link.from]; const to = nodes[link.to]; const routeKey = `${from.eventId}\u0000${to.eventId}`;
      const template = { fromEventId: from.eventId, toEventId: to.eventId,
        fromName: from.name, toName: to.name, fromEventName: from.name, toEventName: to.name,
        ...link.route, warehouseInventoryId: row.warehouseInventoryId, quantity: 0, requiresConfirmation: true,
        reason: link.kind === "warehouse" ? "Alternativa de traslado directo dentro de la misma asignación de equipo." : "Reutiliza el equipo antes de su regreso previsto a bodega." };
      if (owned > epsilon) {
        if (!routes.has(routeKey)) routes.set(routeKey, template);
        routes.get(routeKey).quantity += owned;
      }
      if (rented > epsilon && !path.mustOwn && link.kind === "direct") {
        if (!rentalRoutes.has(routeKey)) rentalRoutes.set(routeKey, { ...template, quantity: 0, source: "rental", requiresRentalSupplierConfirmation: true,
          reason: "La cantidad mínima de renta supone conservar y trasladar estas unidades rentadas entre ambos eventos; confirme esa operación con el proveedor." });
        rentalRoutes.get(routeKey).quantity += rented;
      }
    }
  }
  if (nodes.some((entry) => entry.pendingLogistics)) warnings.push("Hay eventos sin horarios completos. Su equipo permanece bloqueado y no se propone trasiego para esas líneas.");
  if (nodes.some((entry) => !text(entry.place))) warnings.push("Falta la ubicación de algún evento. Complete el lugar antes de calcular su trasiego.");
  if (nodes.some((entry) => !Number.isFinite(entry.end))) warnings.push("Falta la finalización de algún evento. No se inventó una hora de salida para trasladar su equipo.");
  if (nodes.some((entry) => entry.overdueDispatch || entry.awaitingPhysicalReturn)) warnings.push("Hay equipo que ya salió y todavía no tiene regreso físico registrado. No se libera por una fecha prevista vencida.");
  if (row.external) warnings.push("Este equipo no tiene una identidad vigente en Contabilidad de Equipo. No se propone trasiego de existencias no verificadas.");
  const physicalConflict = confirmedOwnedPeak > ownedCapacity + epsilon;
  if (physicalConflict) warnings.push("Las rutas confirmadas y las salidas físicas se superponen y exceden las existencias reales. Cancele o ajuste las rutas incompatibles.");
  else if (mandatoryShortage > epsilon) warnings.push("No se obtuvo una asignación completa de las rutas confirmadas con este plan. Revise la secuencia antes de confirmar más trasiegos; esta advertencia no prueba que falte inventario.");
  const proposed = mandatoryShortage > epsilon || physicalConflict ? [] : [...routes.values()];
  const mergedAlternatives = new Map();
  for (const alternative of alternativeRoutes) {
    const id = `${alternative.fromEventId}\u0000${alternative.toEventId}\u0000${alternative.deliveryPhase || "setup"}`;
    const previous = mergedAlternatives.get(id);
    if (previous) {
      previous.quantity += alternative.quantity;
      if (alternative.requiresDeliveryConfirmation) { previous.requiresDeliveryConfirmation = true; previous.authorizedQuantity = alternative.authorizedQuantity || 0; }
    } else mergedAlternatives.set(id, { ...alternative });
  }
  for (const alternative of mergedAlternatives.values()) {
    const sourceQuantity = nodes.filter(node => node.eventId === alternative.fromEventId).reduce((sum, node) => sum + node.quantity, 0);
    const outgoing = confirmedTransfers.filter(transfer => transfer.fromEventId === alternative.fromEventId).flatMap(transfer => transfer.items)
      .filter(line => line.warehouseInventoryId === row.warehouseInventoryId).reduce((sum, line) => sum + line.quantity, 0);
    const incoming = confirmedTransfers.filter(transfer => transfer.toEventId === alternative.toEventId
      && (transfer.deliveryPhase === "event") === (alternative.deliveryPhase === "event")).flatMap(transfer => transfer.items)
      .filter(line => line.warehouseInventoryId === row.warehouseInventoryId).reduce((sum, line) => sum + line.quantity, 0);
    const destinationQuantity = nodes.filter(node => node.eventId === alternative.toEventId
      && (node.deliveryPhase === "event") === (alternative.deliveryPhase === "event")).reduce((sum, node) => sum + node.quantity, 0);
    const previewQuantity = alternative.requiresDeliveryConfirmation ? row.eventQuantities[alternative.toEventId] || 0 : destinationQuantity;
    alternative.quantity = Math.max(0, Math.min(alternative.quantity, sourceQuantity - outgoing, previewQuantity - incoming, ownedCapacity));
    const allocated = proposed.find(route => route.fromEventId === alternative.fromEventId && route.toEventId === alternative.toEventId);
    alternative.recommendedQuantity = allocated?.quantity || 0;
    alternative.recommended = alternative.recommended && alternative.recommendedQuantity > epsilon;
  }
  if (proposed.some((route) => route.requiresTimeConfirmation)) warnings.push("Los tiempos indicados como estimación deben revisarse por origen y destino antes de confirmar el trasiego.");
  return { requiredFleet: Math.max(0, requiredFleet), rentalPotential: Math.max(0, requiredFleet - ownedCapacity), purchasePotential: 0, ownedCapacity,
    allocations, routes: proposed, alternativeRoutes: physicalConflict ? [] : [...mergedAlternatives.values()].filter(route => route.quantity > epsilon), rentalRoutes: [...rentalRoutes.values()], warnings, assumptions, optimal: mandatoryShortage <= epsilon && !physicalConflict && !nodes.some((entry) => entry.pendingLogistics),
    mandatoryShortage, confirmedOwnedPeak, physicalConflict, allActiveEventCount: reservations.length, plannedEventCount: scopedReservations.length };
}

function validateTransfer(transfer, events, inventory, others = [], suppliedResolver) {
  if (transfer.fromEventId === transfer.toEventId) throw invalid("El trasiego debe enlazar dos eventos diferentes.");
  const from = events.find((event) => event.id === transfer.fromEventId && event.status !== "cancelled");
  const to = events.find((event) => event.id === transfer.toEventId && event.status !== "cancelled");
  if (!from || !to) throw invalid("Los dos eventos deben estar guardados antes de confirmar el trasiego.");
  const pending = [transfer.toEventId]; const visited = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (id === transfer.fromEventId) throw invalid("El trasiego no puede crear un ciclo entre eventos.", 409);
    if (visited.has(id)) continue;
    visited.add(id);
    others.filter((entry) => entry.id !== transfer.id && entry.status !== "cancelled" && entry.fromEventId === id).forEach((entry) => pending.push(entry.toEventId));
  }
  const endedAt = localTime(from.endAt);
  const teardownAt = localTime(from.teardownAt);
  const endAt = Number.isFinite(endedAt) ? Number.isFinite(teardownAt) ? Math.max(endedAt, teardownAt) : endedAt : NaN;
  const deliveryTo = routePolicy.deliveryEvent(to, transfer.deliveryPhase);
  const setupAt = localTime(eventReservationStartAt(deliveryTo));
  if (transfer.deliveryPhase && transfer.deliveryPhase !== "event") throw invalid("La fase de entrega del trasiego no es válida.");
  if (transfer.deliveryPhase === "event") assertDeliveryPlan(to, inventory, suppliedResolver);
  if (text(transfer.deliveryNeededAt) && transfer.deliveryNeededAt !== to.startAt) throw invalid("Cambió el inicio del evento; revise la entrega posterior antes de confirmar.", 409);
  if (!eventTiming(from).complete || !eventTiming(to).complete || !Number.isFinite(endAt) || !Number.isFinite(setupAt) || endAt + (transfer.travelMinutes + transfer.handlingMinutes) * 60000 > setupAt) {
    throw invalid("El trasiego no tiene tiempo suficiente para desmontaje, transporte y preparación antes del siguiente montaje.");
  }
  const items = (inventory?.state || inventory || {}).items || [];
  const resolver = suppliedResolver || equipmentIdentity.createResolver(items);
  for (const line of transfer.items) {
    const id = line.warehouseInventoryId;
    const item = items.find((entry) => String(entry.id) === id && !entry.archived);
    if (!item || equipmentIdentity.itemType(item) === "consumible") throw invalid("El trasiego requiere un equipo vigente no consumible del inventario.");
    if (equipmentIdentity.classification(item).pending) throw invalid("Revise y confirme la clasificación del equipo en Contabilidad antes de confirmar el trasiego.");
    const sourceQuantity = eventItemQuantity(from, id, inventory, resolver);
    const destinationQuantity = eventItemQuantity(to, id, inventory, resolver);
    const phaseQuantity = transfer.deliveryPhase === "event" ? deliveryQuantity(to, id) : destinationQuantity - deliveryQuantity(to, id);
    let outgoing = line.quantity; let incoming = line.quantity;
    let phaseIncoming = line.quantity;
    for (const other of others) {
      if (other.id === transfer.id || other.status === "cancelled") continue;
      const amount = other.items.filter((entry) => entry.warehouseInventoryId === id).reduce((sum, entry) => sum + entry.quantity, 0);
      if (other.fromEventId === from.id) outgoing += amount;
      if (other.toEventId === to.id) incoming += amount;
      if (other.toEventId === to.id && (other.deliveryPhase === "event") === (transfer.deliveryPhase === "event")) phaseIncoming += amount;
    }
    if (outgoing > sourceQuantity || incoming > destinationQuantity) throw invalid("La cantidad de trasiego supera el equipo del evento o ya está asignada a otra ruta.", 409);
    if (phaseIncoming > phaseQuantity + 1e-9) throw invalid("La cantidad de trasiego supera el equipo autorizado para esa fase de entrega.", 409);
  }
  return { from, to, deliveryTo, endAt, setupAt };
}

function normalizeTransfer(id, raw) {
  if (!validId(id) || !raw || !validId(raw.fromEventId) || !validId(raw.toEventId)) throw invalid("Los identificadores de la ruta no son válidos.");
  if (!Array.isArray(raw.items) || !raw.items.length) throw invalid("Seleccione el equipo y las cantidades del trasiego.");
  const seen = new Set();
  const items = raw.items.map((line) => {
    const warehouseInventoryId = text(line?.warehouseInventoryId);
    if (!warehouseInventoryId || seen.has(warehouseInventoryId)) throw invalid("Cada equipo del trasiego debe tener un identificador único de inventario.");
    seen.add(warehouseInventoryId);
    const amount = quantity(line.quantity);
    if (amount <= 0) throw invalid("La cantidad de trasiego debe ser mayor a cero.");
    return { warehouseInventoryId, quantity: amount };
  });
  if (raw.deliveryPhase !== undefined && raw.deliveryPhase !== "event") throw invalid("La fase de entrega del trasiego no es válida.");
  return { id, fromEventId: raw.fromEventId, toEventId: raw.toEventId, items,
    ...(raw.deliveryPhase === "event" ? { deliveryPhase: "event", ...(text(raw.deliveryNeededAt) ? { deliveryNeededAt: text(raw.deliveryNeededAt) } : {}) } : {}),
    travelMinutes: quantity(raw.travelMinutes, "El tiempo de transporte"),
    handlingMinutes: quantity(raw.handlingMinutes ?? 120, "El tiempo de desmontaje y preparación"), status: "confirmed" };
}

function createEquipmentEventStore({ directory, now = Date.now } = {}) {
  if (!directory) throw new Error("Falta el directorio privado del programa.");
  const privateDir = path.join(directory, ".equipment-private");
  const filePath = path.join(privateDir, "eventos-y-extras.json");
  function read() {
    let raw;
    try { raw = fs.readFileSync(filePath, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return { version: 1, revision: 0, events: [], extras: [], transfers: [], audit: [] }; throw error; }
    const state = JSON.parse(raw);
    if (state.version !== 1 || !Number.isSafeInteger(state.revision) || !Array.isArray(state.events) || !Array.isArray(state.extras) || !Array.isArray(state.audit)) {
      throw invalid("El registro privado de eventos no se puede leer. No se cargó otra fuente.", 503);
    }
    if (state.transfers === undefined) state.transfers = [];
    if (!Array.isArray(state.transfers)) throw invalid("El registro privado de trasiegos no se puede leer.", 503);
    return state;
  }
  function write(state) {
    fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    try { fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(temporary, filePath); }
    finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; } }
  }
  function audit(state, action, entity, actor) {
    state.revision += 1;
    state.audit.push({ id: crypto.randomUUID(), revision: state.revision, action, entityId: entity.id, timestamp: entity.updatedAt, actor: text(actor) });
    write(state);
  }
  function extraView(state, item) { return { ...(item ? { item: clone(item) } : {}), items: clone(state.extras.filter((entry) => !entry.archived)), revision: state.revision }; }
  function eventView(state, event) { return { ...(event ? { event: clone(event) } : {}), events: clone(state.events.filter((entry) => entry.status !== "cancelled")), transfers: clone(state.transfers.filter((entry) => entry.status !== "cancelled")), revision: state.revision }; }
  function transferView(state, transfer) { return { ...(transfer ? { transfer: clone(transfer) } : {}), transfers: clone(state.transfers.filter((entry) => entry.status !== "cancelled")), revision: state.revision }; }
  function checkRevision(state, payload) {
    if (payload.revision !== undefined && payload.revision !== state.revision) throw invalid("El registro cambió en otra pestaña o equipo. Actualice la lista antes de guardar.", 409);
  }
  return {
    readExtras() { return extraView(read()); },
    readEvents() { return eventView(read()); },
    readTransfers() { return transferView(read()); },
    previewEvent(raw) {
      const state = read(); const id = raw?.id || `preview-${crypto.randomUUID()}`;
      const event = normalizeEvent(id, raw);
      if (event.warehouseDispatchId && state.events.some((entry) => entry.id !== id && entry.status !== "cancelled" && entry.warehouseDispatchId === event.warehouseDispatchId)) throw invalid("Esa salida de bodega ya está enlazada a otro evento.", 409);
      const current = eventView(state);
      return { ...current, event, events: [...current.events.filter((entry) => entry.id !== id), event] };
    },
    addExtra(payload = {}, actor = "") {
      const state = read();
      if (!text(payload.description)) throw invalid("Escriba la descripción del extra.");
      const values = { description: String(payload.description), category: String(payload.category ?? ""),
        defaultQuantity: quantity(payload.defaultQuantity ?? 1), warehouseInventoryId: text(payload.warehouseInventoryId),
        itemType: payload.itemType === "consumible" ? "consumible" : "equipo" };
      const requestId = text(payload.requestId);
      const duplicateRequest = requestId && state.extras.find((entry) => entry.requestId === requestId);
      if (duplicateRequest) {
        if (stable(values) !== stable(Object.fromEntries(Object.keys(values).map((name) => [name, duplicateRequest[name]])))) throw invalid("Ese intento ya guardó un extra diferente.", 409);
        if (duplicateRequest.archived) throw invalid("El extra guardado por ese intento fue retirado. Cree uno nuevo.", 409);
        return extraView(state, duplicateRequest);
      }
      const duplicate = state.extras.find((entry) => !entry.archived && key(entry.description) === key(values.description) && key(entry.category) === key(values.category) && entry.warehouseInventoryId === values.warehouseInventoryId);
      if (duplicate) return extraView(state, duplicate);
      checkRevision(state, payload);
      const timestamp = stamp(state.audit.at(-1)?.timestamp, now());
      const item = { id: `extra-${crypto.randomUUID()}`, ...values, archived: false, createdAt: timestamp, updatedAt: timestamp, ...(requestId ? { requestId } : {}) };
      state.extras.push(item); audit(state, "crear-extra", item, actor); return extraView(state, item);
    },
    archiveExtra(id, payload = {}, actor = "") {
      const state = read();
      const item = state.extras.find((entry) => entry.id === id);
      if (!item) throw invalid("El extra ya no existe.", 404);
      if (item.archived) return extraView(state, item);
      checkRevision(state, payload);
      if (payload.expectedUpdatedAt !== undefined && payload.expectedUpdatedAt !== item.updatedAt) throw invalid("El extra cambió. Actualice la lista antes de retirarlo.", 409);
      Object.assign(item, { archived: true, archivedAt: stamp(item.updatedAt, now()) }); item.updatedAt = item.archivedAt;
      audit(state, "retirar-extra", item, actor); return extraView(state, item);
    },
    putEvent(id, payload = {}, actor = "", inventory) {
      const state = read();
      const event = normalizeEvent(id, payload.event);
      const current = state.events.find((entry) => entry.id === id);
      if (current && eventComparable(current) === eventComparable(event)) return eventView(state, current);
      if (current && current.status === "cancelled") throw invalid("Este evento fue cancelado. Cree una nueva ventana para volver a reservar.", 409);
      if (current && !text(payload.expectedUpdatedAt)) throw invalid("Consulte la versión actual del evento antes de guardar cambios.", 428);
      if (current && payload.expectedUpdatedAt !== current.updatedAt) throw invalid("El evento cambió en otra pestaña o equipo. Conserve su cuadro y vuelva a cargar la versión actual.", 409);
      if (!current && text(payload.expectedUpdatedAt)) throw invalid("El evento que intenta editar ya no está disponible.", 409);
      if (event.warehouseDispatchId && state.events.some((entry) => entry.id !== id && entry.status !== "cancelled" && entry.warehouseDispatchId === event.warehouseDispatchId)) throw invalid("Esa salida de bodega ya está enlazada a otro evento.", 409);
      const linkedTransfers = state.transfers.filter((entry) => entry.status !== "cancelled" && (entry.fromEventId === id || entry.toEventId === id));
      if (linkedTransfers.length) {
        if (!inventory) throw invalid("Actualice el inventario antes de modificar un evento con trasiegos confirmados.", 409);
        const proposedEvents = [...state.events.filter((entry) => entry.id !== id), event];
        for (const transfer of linkedTransfers) {
          try { validateTransfer(transfer, proposedEvents, inventory, state.transfers); }
          catch (error) { throw invalid(`El cambio afecta un trasiego confirmado. Cancele o ajuste esa ruta primero. ${error.message}`, 409); }
        }
        const affectedIds = new Set(linkedTransfers.flatMap((transfer) => transfer.items.map((line) => line.warehouseInventoryId)));
        const physicalPlan = calculateEquipmentAvailability(proposedEvents, inventory, { now: now(), transfers: state.transfers });
        if (physicalPlan.rows.some((row) => affectedIds.has(row.warehouseInventoryId) && row.planning.physicalConflict)) {
          throw invalid("El cambio hace que los trasiegos confirmados se superpongan sin suficientes unidades físicas. Ajuste o cancele las rutas afectadas primero.", 409);
        }
      }
      const timestamp = stamp(state.audit.at(-1)?.timestamp, now());
      Object.assign(event, { createdAt: current?.createdAt || timestamp, updatedAt: timestamp, updatedBy: text(actor) });
      if (current) state.events[state.events.indexOf(current)] = event; else state.events.push(event);
      audit(state, current ? "editar-evento" : "reservar-evento", event, actor); return eventView(state, event);
    },
    cancelEvent(id, payload = {}, actor = "") {
      const state = read();
      const event = state.events.find((entry) => entry.id === id);
      if (!event) throw invalid("El evento ya no existe.", 404);
      if (event.status === "cancelled") return eventView(state, event);
      if (!text(payload.expectedUpdatedAt)) throw invalid("Consulte la versión actual del evento antes de cancelarlo.", 428);
      if (payload.expectedUpdatedAt !== event.updatedAt) throw invalid("El evento cambió en otra pestaña o equipo. Actualice antes de cancelarlo.", 409);
      Object.assign(event, { status: "cancelled", cancelledAt: stamp(event.updatedAt, now()), cancelledBy: text(actor) }); event.updatedAt = event.cancelledAt;
      state.transfers.filter((entry) => entry.status !== "cancelled" && (entry.fromEventId === id || entry.toEventId === id)).forEach((transfer) => {
        Object.assign(transfer, { status: "cancelled", updatedAt: event.updatedAt, cancelledAt: event.updatedAt, cancelledBy: text(actor) });
      });
      audit(state, "cancelar-evento", event, actor); return eventView(state, event);
    },
    putTransfer(id, payload = {}, actor = "", inventory) {
      const state = read(); const transfer = normalizeTransfer(id, payload.transfer || payload);
      const current = state.transfers.find((entry) => entry.id === id);
      if (current && eventComparable(current) === eventComparable(transfer)) return transferView(state, current);
      if (current?.status === "cancelled") throw invalid("El trasiego fue cancelado. Cree una nueva ruta.", 409);
      if (current && !text(payload.expectedUpdatedAt)) throw invalid("Consulte la versión actual del trasiego antes de guardar.", 428);
      if (current && current.updatedAt !== payload.expectedUpdatedAt) throw invalid("El trasiego cambió en otro equipo. Actualice la lista antes de guardar.", 409);
      const linked = validateTransfer(transfer, state.events, inventory, state.transfers);
      // The read path deliberately honours old physical history. Only a new
      // or modified persisted route must obey today's consecutive-day policy.
      const calendar = routePolicy.calendarPair(linked.from, linked.deliveryTo || linked.to, localTime);
      if (!calendar.allowed) throw invalid(`No se puede confirmar esta ruta: ${calendar.reason}`, 409);
      if (payload.splitAuthorizedOrigins !== undefined && (!Array.isArray(payload.splitAuthorizedOrigins)
          || payload.splitAuthorizedOrigins.some(value => typeof value !== "string" || !validId(value)))) throw invalid("La confirmación de división de equipo no es válida.");
      const destinations = new Set(state.transfers.filter(entry => entry.id !== id && entry.status !== "cancelled" && entry.fromEventId === transfer.fromEventId).map(entry => entry.toEventId));
      destinations.add(transfer.toEventId);
      if (destinations.size > 1 && !(payload.splitAuthorizedOrigins || []).includes(transfer.fromEventId)) {
        throw Object.assign(invalid("Esta ruta divide el cuadro entre varios destinos. Confirme expresamente la división antes de continuar.", 409), {
          requiresSplitConfirmation: true, fromEventId: transfer.fromEventId, toEventIds: [...destinations].sort() });
      }
      const proposedTransfers = [...state.transfers.filter((entry) => entry.id !== id), transfer];
      const physicalPlan = calculateEquipmentAvailability(state.events, inventory, { now: now(), transfers: proposedTransfers });
      if (physicalPlan.rows.some((row) => transfer.items.some((line) => line.warehouseInventoryId === row.warehouseInventoryId) && row.planning.physicalConflict)) {
        throw invalid("No hay suficientes unidades físicas para confirmar esta ruta junto con los otros trasiegos y salidas. Ajuste las cantidades o cancele una ruta incompatible.", 409);
      }
      const timestamp = stamp(state.audit.at(-1)?.timestamp, now());
      Object.assign(transfer, { createdAt: current?.createdAt || timestamp, updatedAt: timestamp, updatedBy: text(actor) });
      if (current) state.transfers[state.transfers.indexOf(current)] = transfer; else state.transfers.push(transfer);
      audit(state, current ? "editar-trasiego" : "confirmar-trasiego", transfer, actor); return transferView(state, transfer);
    },
    cancelTransfer(id, payload = {}, actor = "") {
      const state = read(); const transfer = state.transfers.find((entry) => entry.id === id);
      if (!transfer) throw invalid("El trasiego ya no existe.", 404);
      if (transfer.status === "cancelled") return transferView(state, transfer);
      if (!text(payload.expectedUpdatedAt)) throw invalid("Consulte la versión actual del trasiego antes de cancelar.", 428);
      if (transfer.updatedAt !== payload.expectedUpdatedAt) throw invalid("El trasiego cambió en otro equipo. Actualice la lista antes de cancelar.", 409);
      Object.assign(transfer, { status: "cancelled", cancelledAt: stamp(transfer.updatedAt, now()), cancelledBy: text(actor) }); transfer.updatedAt = transfer.cancelledAt;
      audit(state, "cancelar-trasiego", transfer, actor); return transferView(state, transfer);
    }
  };
}

function calculateEquipmentAvailability(events, inventory, options = {}) {
  options = normalizeEquipmentLogisticsOptions(options);
  // This per-calculation index is built only after duplicate/quantity
  // validation. It preserves directed routes, exact zeroes and normalization,
  // while avoiding a full route-list scan for every reference/event pair.
  options[routeEstimateIndex] = new Map(options.routeEstimates.map(estimate => [`${key(estimate.fromPlace)}\u0000${key(estimate.toPlace)}`, estimate]));
  const state = inventory?.state || inventory || {};
  const now = Number(options.now ?? Date.now());
  const from = options.from ? localTime(`${options.from}T00:00`) : -Infinity;
  const to = options.to ? localTime(`${options.to}T23:59:59.999`) : Infinity;
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) throw invalid("El período de disponibilidad no es válido.");
  options.planningFrom = from; options.planningTo = to;
  const activeEvents = (events || []).filter((event) => event.status !== "cancelled");
  const activeEventIds = new Set();
  for (const event of activeEvents) {
    if (activeEventIds.has(event.id)) throw invalid("El plan contiene el mismo evento más de una vez. Revise el archivo o la agenda antes de calcular equipo duplicado.", 409);
    activeEventIds.add(event.id);
  }
  const inventoryById = new Map((state.items || []).filter((item) => item && !item.archived).map((item) => [String(item.id), item]));
  const currentInventoryItems = [...inventoryById.values()];
  const inventoryResolver = equipmentIdentity.createResolver(currentInventoryItems);
  const originalInventoryResolver = equipmentIdentity.createResolver(state.items);
  for (const event of activeEvents) assertDeliveryPlan(event, inventory, originalInventoryResolver);
  const movements = state.movements || [];
  const stock = new Map();
  for (const item of inventoryById.values()) {
    const buckets = { out: 0, consumed: 0, workshop: 0, rented: 0, lost: 0 };
    const changes = { salida: ["out", 1], ingreso_evento: ["out", -1], consumo: ["consumed", 1], taller: ["workshop", 1], danado: ["workshop", 1], devolucion_taller: ["workshop", -1], renta: ["rented", 1], devolucion_renta: ["rented", -1], perdido: ["lost", 1], recuperado: ["lost", -1] };
    for (const movement of movements) {
      if (String(movement.itemId) !== String(item.id) || movement.sourceUnmatched || movement.procurementChoice) continue;
      const change = changes[movement.type];
      if (change) buckets[change[0]] += change[1] * Math.max(0, Number(movement.quantity) || 0);
    }
    stock.set(String(item.id), {
      available: Math.max(0, (Number(item.quantity) || 0) - Object.values(buckets).reduce((sum, amount) => sum + Math.max(0, amount), 0)),
      maximum: Math.max(0, (Number(item.quantity) || 0) - [buckets.consumed, buckets.workshop, buckets.rented, buckets.lost].reduce((sum, amount) => sum + Math.max(0, amount), 0)),
      credited: 0
    });
  }
  const rows = new Map();
  const globalReservations = new Map();
  const routePairs = new Map();
  const visibleEvents = [];
  const confirmedTransfers = [];
  const invalidTransfers = [];
  for (const transfer of options.transfers || []) {
    if (transfer.status === "cancelled") continue;
    try { validateTransfer(transfer, activeEvents, inventory, options.transfers, originalInventoryResolver); confirmedTransfers.push(transfer); }
    catch (error) { invalidTransfers.push({ id: transfer.id, message: error.message }); }
  }
  const physicalHolds = new Map();
  function tracePhysicalHandoff(eventId, itemId, amount, routeIds = []) {
    let remaining = amount;
    const outgoing = confirmedTransfers.filter((transfer) => transfer.fromEventId === eventId && transfer.items.some((line) => line.warehouseInventoryId === itemId));
    for (const transfer of outgoing) {
      const taken = Math.min(remaining, transfer.items.find((line) => line.warehouseInventoryId === itemId).quantity);
      if (taken > 0) tracePhysicalHandoff(transfer.toEventId, itemId, taken, [...routeIds, transfer.id]);
      remaining -= taken;
    }
    if (remaining <= 0 || !routeIds.length) return;
    const event = activeEvents.find((entry) => entry.id === eventId);
    const availableAt = localTime(event.equipmentInAt) + Math.max(120, Number(event.preparationMinutes) || 120) * 60000;
    if (Number.isFinite(availableAt) && availableAt < now) {
      if (!physicalHolds.has(itemId)) physicalHolds.set(itemId, []);
      physicalHolds.get(itemId).push({ event, quantity: remaining, start: availableAt, routeIds });
    }
  }
  for (const event of activeEvents) {
    const sent = new Map();
    for (const movement of movements) {
      if (movement.sourceUnmatched || movement.procurementChoice || !["salida", "ingreso_evento"].includes(movement.type)) continue;
      if (event.warehouseDispatchId ? String(movement.sourceDocumentId || "") !== event.warehouseDispatchId : String(movement.sourceEventId || "") !== event.id) continue;
      const id = String(movement.itemId || "");
      sent.set(id, (sent.get(id) || 0) + (movement.type === "salida" ? 1 : -1) * Math.max(0, Number(movement.quantity) || 0));
    }
    for (const [id, amount] of sent) if (amount > 0 && inventoryById.has(id)) tracePhysicalHandoff(event.id, id, amount);
  }
  for (const event of activeEvents) {
    const timing = eventTiming(event);
    const preparationMinutes = Math.max(120, Number(event.preparationMinutes) || 120);
    const visible = !timing.complete || timing.setup <= to && timing.returned + preparationMinutes * 60000 >= from;
    if (visible) visibleEvents.push({ ...event, pendingLogistics: !timing.complete });
    const matchedMovements = movements.filter((movement) => !movement.sourceUnmatched && !movement.procurementChoice && (event.warehouseDispatchId
      ? String(movement.sourceDocumentId || "") === event.warehouseDispatchId
      : String(movement.sourceEventId || "") === event.id));
    const dispatch = new Map();
    for (const movement of matchedMovements) {
      const id = String(movement.itemId || "");
      if (!inventoryById.has(id)) continue;
      if (!dispatch.has(id)) dispatch.set(id, { out: 0, consumed: 0, firstOut: Infinity });
      const entry = dispatch.get(id);
      const amount = Math.max(0, Number(movement.quantity) || 0);
      if (movement.type === "salida") { entry.out += amount; const at = localTime(movement.dateTime || (movement.date ? `${movement.date}T00:00` : "")); if (Number.isFinite(at)) entry.firstOut = Math.min(entry.firstOut, at); }
      if (movement.type === "ingreso_evento") entry.out -= amount;
      if (movement.type === "consumo") entry.consumed += amount;
    }
    const eventLines = new Map();
    for (const rawLine of lineObjects(event)) {
      const line = resolveEquipmentPurchasedLine(event, rawLine, inventory);
      const identity = line !== rawLine ? { status: "purchase_receipt", item: inventoryById.get(String(line.warehouseInventoryId)), candidates: [] }
        : inventoryResolver.resolve(line);
      const explicit = effectiveEquipmentProcurementChoice(line, inventory, identity);
      const item = !explicit && identity.item;
      const id = item ? String(item.id) : "";
      const classification = item ? equipmentIdentity.classification(item) : null;
      const consumable = item ? classification.itemType === "consumible" : line.itemType === "consumible" || line.consumable === true;
      const rowKey = id || `external:${explicit || "pending"}:${consumable ? "consumible" : "equipo"}:${key(line.category)}:${key(line.description)}`;
      if (!rows.has(rowKey)) rows.set(rowKey, { id: rowKey, warehouseInventoryId: id, description: item?.name || line.description, category: item?.category || line.category,
        itemType: consumable ? "consumible" : "equipo", available: id ? stock.get(id).available : 0,
        required: 0, quantity: 0, missing: 0, action: "DISPONIBLE", external: !id, procurementChoice: explicit,
        pendingIdentification: !id && !explicit, identityStatus: explicit ? "external_choice" : identity.status,
        identityIssues: [], pendingClassification: Boolean(classification?.pending), classificationWarnings: classification?.warnings || [],
        procurementBlocked: Boolean(classification?.pending || !id && !explicit),
        calculationBasis: consumable ? "cumulative_consumption" : explicit === "purchase" ? "explicit_equipment_purchase" : "occupied_intervals",
        procurementAdjustments: [],
        eventQuantities: {}, events: [], reservations: [], transfers: [], intervals: [] });
      const row = rows.get(rowKey);
      if (consumable && ["rent", "purchase"].includes(line.procurementChoice) && explicit !== line.procurementChoice) row.procurementAdjustments.push({
        eventId: event.id, lineId: text(line.id), originalChoice: line.procurementChoice, effectiveChoice: explicit || "inventory_then_purchase",
        reason: "Los consumibles se acumulan por uso y el faltante se compra; no generan renta ni trasiego."
      });
      if (!id && !explicit) row.identityIssues.push({ eventId: event.id, lineId: line.id || "", description: line.description,
        status: identity.status, candidates: (identity.candidates || []).map((entry) => ({ id: String(entry.id), name: entry.name, category: entry.category || "" })) });
      if (line.procurementPreference === "purchase" && explicit !== "rent" && explicit !== "save") row.preferredPurchase = true;
      if (!eventLines.has(rowKey)) eventLines.set(rowKey, { row, quantity: 0, id, consumable });
      eventLines.get(rowKey).quantity += line.quantity;
    }
    for (const { row, quantity: amount, id, consumable } of eventLines.values()) {
      const sent = dispatch.get(id) || { out: 0, consumed: 0, firstOut: Infinity };
      const outstanding = Math.max(0, sent.out);
      // A sent reusable unit belongs to this reservation already. Add it back
      // to capacity once, then block its complete physical-out interval.
      if (id && !consumable && outstanding) stock.get(id).credited += outstanding;
      const lateQuantity = id && !consumable ? deliveryQuantity(event, id) : 0;
      const totalReserved = consumable ? Math.max(0, amount - sent.consumed) : Math.max(amount, outstanding);
      const phaseAmounts = lateQuantity > 0 ? [{ phase: "setup", quantity: Math.max(0, totalReserved - lateQuantity), requested: Math.max(0, amount - lateQuantity) },
        { phase: "event", quantity: lateQuantity, requested: lateQuantity }] : [{ phase: "setup", quantity: totalReserved, requested: amount }];
      let dispatchRemaining = outstanding;
      const allOutgoing = !consumable && id ? confirmedTransfers.filter(transfer => transfer.fromEventId === event.id).flatMap(transfer => transfer.items
        .filter(line => line.warehouseInventoryId === id).map(line => ({ quantity: line.quantity,
          end: localTime(eventReservationStartAt(routePolicy.deliveryEvent(activeEvents.find(entry => entry.id === transfer.toEventId) || {}, transfer.deliveryPhase))) }))) : [];
      let counted = false;
      for (const phase of phaseAmounts) {
      if (phaseAmounts.length > 1 && !(phase.quantity > 0)) continue;
      const deliveryEvent = routePolicy.deliveryEvent(event, phase.phase);
      const phaseOutstanding = Math.min(dispatchRemaining, phase.quantity); dispatchRemaining -= phaseOutstanding;
      let occupiedStart = localTime(eventReservationStartAt(deliveryEvent));
      let occupiedEnd = timing.returned + (consumable ? 0 : preparationMinutes * 60000);
      const reserved = phase.quantity;
      if (consumable && timing.complete && timing.setup < from && timing.returned < from && !row.external) {
        row.reservedBeforePeriod = (row.reservedBeforePeriod || 0) + reserved;
      }
      if (phaseOutstanding && !consumable) {
        occupiedStart = Math.min(Number.isFinite(occupiedStart) ? occupiedStart : now, Number.isFinite(sent.firstOut) ? sent.firstOut : now);
        if (!Number.isFinite(occupiedEnd) || occupiedEnd < now) occupiedEnd = Infinity;
      }
      let outgoingRemaining = reserved;
      const outgoing = allOutgoing.flatMap(entry => {
        const taken = Math.min(outgoingRemaining, entry.quantity); outgoingRemaining -= taken; entry.quantity -= taken;
        return taken > 0 ? [{ quantity: taken, end: entry.end }] : [];
      });
      const chunks = [{ quantity: Math.max(0, reserved - outgoing.reduce((sum, line) => sum + line.quantity, 0)), end: occupiedEnd }, ...outgoing];
      const intersects = Number.isFinite(occupiedStart) && occupiedStart <= to && chunks.some((chunk) => chunk.end >= from);
      const reservation = { eventId: event.id, reservationId: `${event.id}:${phase.phase}`, name: event.name || "Evento", place: event.place || "", type: event.type || "", quantity: phase.requested,
        ...(phase.phase === "event" ? { deliveryPhase: "event", deliveryNeededAt: event.startAt } : {}),
        remainingQuantity: reserved, setupAt: eventReservationStartAt(deliveryEvent), operationalNeededAt: routePolicy.neededAt(deliveryEvent), setupApplies: event.setupApplies, startAt: event.startAt || "", endAt: event.endAt || "", teardownAt: event.teardownAt || "", equipmentInAt: event.equipmentInAt || "",
        mapUrl: event.mapUrl || "", location: event.location || event.coordinates || null,
        notes: event.notes || "", pendingLogistics: !timing.complete, alreadyDispatched: phaseOutstanding, alreadyConsumed: sent.consumed,
        preparationMinutes: consumable ? 0 : preparationMinutes,
        logisticsMinutes: Math.max(60, Number(event.logisticsMinutes || event.transferMinutes) || 60),
        overdueDispatch: phaseOutstanding > 0 && occupiedEnd === Infinity,
        planningStart: occupiedStart,
        planningEnd: Math.max(...chunks.filter((chunk) => chunk.quantity > 0).map((chunk) => chunk.end), occupiedStart) };
      if (!globalReservations.has(row.id)) globalReservations.set(row.id, []);
      globalReservations.get(row.id).push(reservation);
      if (!visible && !intersects) continue;
      if (!counted) { row.quantity += amount;
        row.eventQuantities[event.id] = (Object.hasOwn(row.eventQuantities, event.id) ? row.eventQuantities[event.id] : 0) + amount; counted = true; }
      row.events.push(reservation); row.reservations.push(reservation);
      if (!timing.complete && !outstanding) { row.pendingLogistics = true; continue; }
      if (intersects) for (const chunk of chunks) {
        if (chunk.end >= from) row.intervals.push({ start: Math.max(occupiedStart, from), end: Math.min(chunk.end, to), quantity: chunk.quantity, reservation });
      }
      }
    }
  }
  const profileRows = [...rows.values()].map(row => ({ ...row, reservations: globalReservations.get(row.id) || [], capacity: row.warehouseInventoryId ? Math.max(0, Math.min(stock.get(row.warehouseInventoryId).maximum, stock.get(row.warehouseInventoryId).available + stock.get(row.warehouseInventoryId).credited)) : 0, eventQuantities: (globalReservations.get(row.id) || []).reduce((values, reservation) => {
    values[reservation.eventId] = (values[reservation.eventId] || 0) + reservation.quantity; return values;
  }, {}) }));
  options.kitPairProfiles = options[fixedCustodyScenario] ? new Map() : routeBundles.buildPairProfiles(activeEvents, profileRows);
  options.routePolicy = routePolicy.buildRoutePolicy(activeEvents, options.kitPairProfiles, options, {
    localTime, reservationStartAt: eventReservationStartAt, routeTiming: logisticsRouteTiming });
  for (const row of rows.values()) {
    for (const hold of physicalHolds.get(row.warehouseInventoryId) || []) {
      if (hold.start > to) continue;
      let reservation = row.events.find((entry) => entry.eventId === hold.event.id);
      if (!reservation) {
        const amount = eventItemQuantity(hold.event, row.warehouseInventoryId, inventory, originalInventoryResolver);
        reservation = { eventId: hold.event.id, name: hold.event.name || "Evento", place: hold.event.place || "", quantity: amount,
          setupAt: eventReservationStartAt(hold.event), operationalNeededAt: routePolicy.neededAt(hold.event), setupApplies: hold.event.setupApplies, startAt: hold.event.startAt || "", endAt: hold.event.endAt || "", equipmentInAt: hold.event.equipmentInAt || "",
          alreadyDispatched: hold.quantity, pendingLogistics: false };
        row.events.push(reservation); row.reservations.push(reservation); row.quantity += amount; row.eventQuantities[hold.event.id] = amount;
      }
      reservation.awaitingPhysicalReturn = true;
      const global = (globalReservations.get(row.id) || []).find((entry) => entry.eventId === hold.event.id);
      if (global) { global.awaitingPhysicalReturn = true; global.planningEnd = Infinity; }
      row.intervals.push({ start: Math.max(hold.start, from), end: to, quantity: hold.quantity, reservation });
    }
    const stockEntry = row.warehouseInventoryId ? stock.get(row.warehouseInventoryId) : null;
    const capacity = stockEntry ? Math.max(0, Math.min(stockEntry.maximum, stockEntry.available + stockEntry.credited) - (row.reservedBeforePeriod || 0)) : 0;
    row.capacity = capacity;
    if (row.itemType === "consumible" || row.procurementChoice === "purchase") row.required = row.intervals.reduce((sum, entry) => sum + entry.quantity, 0);
    else {
      const points = row.intervals.flatMap((entry) => [{ at: entry.start, change: entry.quantity, end: false }, { at: entry.end, change: -entry.quantity, end: true }]);
      row.confirmedTransfers = confirmedTransfers.filter((transfer) => {
        if (!transfer.items.some((line) => line.warehouseInventoryId === row.warehouseInventoryId)) return false;
        if ((physicalHolds.get(row.warehouseInventoryId) || []).some((hold) => hold.routeIds.includes(transfer.id) && hold.start <= to)) return true;
        const source = activeEvents.find((entry) => entry.id === transfer.fromEventId); const destination = activeEvents.find((entry) => entry.id === transfer.toEventId);
        return localTime(eventReservationStartAt(source)) <= to && localTime(destination.equipmentInAt) + Math.max(120, Number(destination.preparationMinutes) || 120) * 60000 >= from;
      });
      points.sort((left, right) => left.at - right.at);
      let current = 0;
      for (let index = 0; index < points.length;) {
        const at = points[index].at; let change = 0;
        while (index < points.length && points[index].at === at) { change += points[index].change; index += 1; }
        current += change; row.required = Math.max(row.required, current);
      }
    }
    row.missing = Math.max(0, row.required - capacity);
    row.planning = buildEquipmentLogisticsPlan(row, globalReservations.get(row.id) || [], confirmedTransfers, options, routePairs);
    if (row.procurementBlocked) {
      // Preserve demand and diagnostics, but never turn an unresolved physical
      // identity or a suspected classification into a purchase/rental order.
      row.planning.pendingPotential = { rental: row.planning.rentalPotential, purchase: row.planning.purchasePotential };
      row.planning.rentalPotential = 0; row.planning.purchasePotential = 0;
      row.planning.procurementBlocked = true; row.planning.optimal = false;
      row.planning.warnings = [...new Set([...row.planning.warnings,
        ...(row.pendingIdentification ? ["Identifique el equipo físico antes de calcular una renta o compra; una identidad pendiente no equivale a existencia cero."] : []),
        ...row.classificationWarnings.map((warning) => warning.message)])];
      row.planning.routes = []; row.planning.alternativeRoutes = []; row.planning.rentalRoutes = []; row.planning.allocations = [];
    }
    row.transfers = row.planning.routes;
    row.action = row.pendingClassification ? "REVISAR" : row.procurementChoice === "save" || row.pendingIdentification ? "PENDIENTE" : row.missing > 0 ? row.itemType === "consumible" || row.procurementChoice === "purchase" || row.preferredPurchase ? "COMPRA" : "RENTA" : row.pendingLogistics ? "PENDIENTE" : row.confirmedTransfers?.length ? "TRASIEGO" : "DISPONIBLE";
    delete row.intervals;
  }
  const visibleRows = [...rows.values()].filter((row) => row.events.length);
  return { rows: visibleRows, events: visibleEvents, transfers: confirmedTransfers, invalidTransfers,
    logistics: { routePolicy: options.routePolicy, operationalCalendar: options.routePolicy.operationalCalendar, routePairs: [...routePairs.values()].sort((a, b) => key(a.fromPlace).localeCompare(key(b.fromPlace)) || key(a.toPlace).localeCompare(key(b.toPlace))),
      warnings: [...new Set([...visibleRows.flatMap((row) => row.planning.warnings), ...options.routePolicy.exceptions.map(entry => entry.reason)])], allActiveEventCount: activeEvents.length,
      proposedRoutesRequireConfirmation: true }, inventorySavedAt: inventory?.savedAt || "", from: options.from || "", to: options.to || "" };
}

function calculateEquipmentCustodyScenario(events, inventory, options = {}) {
  // This symbol cannot be set by JSON clients. The ordinary availability API,
  // its routes, source data and normal planning behavior remain unchanged.
  return calculateEquipmentAvailability(events, inventory, { ...options, [fixedCustodyScenario]: true });
}
module.exports = { createEquipmentEventStore, calculateEquipmentAvailability, calculateEquipmentCustodyScenario, normalizeEquipmentLogisticsOptions, normalizeEvent, effectiveEquipmentProcurementChoice, resolveEquipmentPurchasedLine, localTime, eventReservationStartAt, logisticsRouteTiming, buildEquipmentRouteBundles: routeBundles.buildRouteBundles };
