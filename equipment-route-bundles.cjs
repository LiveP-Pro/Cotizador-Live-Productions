"use strict";

// This module reads the current ledger analysis. A truck preparation manifest
// is deliberately not an inventory movement, reservation, or transfer credit.
const Location = require("./equipment-location.js");
const Policy = require("./equipment-route-policy.cjs");
const list = (value) => Array.isArray(value) ? value : [];
const text = (value) => String(value ?? "").trim();
const key = (value) => text(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ");
const pairId = (from, to) => `${from}\u0000${to}`;
const epsilon = 1e-9;
const reusable = (row) => Boolean(row.warehouseInventoryId && row.itemType !== "consumible" && !row.procurementChoice
  && !row.preferredPurchase && !row.pendingIdentification && !row.pendingClassification);

function proximity(from, to, route = {}) {
  if (Number.isFinite(route.distanceKm) && route.distanceKm >= 0) return { distanceKm: route.distanceKm, source: "user", label: "Distancia indicada por el usuario; no verifica tráfico." };
  const km = Location.distanceKm(from, to);
  if (Number.isFinite(km)) return { distanceKm: km, source: "coordinates", label: "Distancia en línea recta entre ubicaciones; no es recorrido por carretera ni tiempo de viaje." };
  if (text(from.mapUrl) && text(from.mapUrl) === text(to.mapUrl) || key(from.place) && key(from.place) === key(to.place)) {
    return { distanceKm: null, source: "same-place", label: "Mismo lugar declarado; revise que sea el mismo acceso del evento." };
  }
  return { distanceKm: null, source: "unavailable", label: "Falta una ubicación con coordenadas o una distancia revisada; no se supuso cercanía por el nombre." };
}

function buildPairProfiles(events, rows) {
  const result = new Map();
  const relevant = rows.filter(reusable);
  const vectors = new Map(events.map((event) => [event.id, new Map(relevant.map((row) => [row.warehouseInventoryId, Math.max(0, Number(row.eventQuantities?.[event.id]) || 0)]))]));
  const totals = new Map([...vectors].map(([id, vector]) => [id, [...vector.values()].reduce((sum, value) => sum + value, 0)]));
  for (const from of events) for (const to of events) {
    if (from.id === to.id) continue;
    const delayed = list(to.equipmentDeliveryPlan).filter(entry => entry.phase === "event" && Number(entry.quantity) > 0);
    const hasSeparateDeliveryDay = to.setupApplies !== false && text(to.setupAt).slice(0, 10) && text(to.startAt).slice(0, 10) > text(to.setupAt).slice(0, 10);
    for (const deliveryPhase of hasSeparateDeliveryDay ? ["setup", "event"] : ["setup"]) {
    let deliveryPreviewOnly = deliveryPhase === "event";
    let shared = 0; let union = 0; let sharedReferences = 0;
    const sharedVector = {}, transferableVector = {}, additionalVector = {}, sourceVector = {}, destinationVector = {}, unusedSourceVector = {}, sourceCoverageByReference = [], capacityVector = {}, physicalReservationsByReference = {}, reservationSpansByReference = {}, authorizedDeliveryVector = {}, previewDeliveryVector = {};
    let sourceReferences = 0, sourceCoverageSum = 0;
    for (const [id, quantity] of vectors.get(from.id)) {
      const totalNext = vectors.get(to.id).get(id) || 0;
      const late = Math.min(totalNext, delayed.filter(entry => text(entry.warehouseInventoryId) === id).reduce((sum, entry) => sum + Number(entry.quantity), 0));
      const next = deliveryPhase === "event" ? totalNext : totalNext - late;
      if (deliveryPhase === "event") {
        if (late > 0) authorizedDeliveryVector[id] = late;
        if (totalNext > late) previewDeliveryVector[id] = totalNext - late;
        if (Math.min(quantity, late) > 0) deliveryPreviewOnly = false;
      }
      const common = Math.min(quantity, next);
      if (quantity > 0) sourceVector[id] = quantity;
      if (next > 0) destinationVector[id] = next;
      if (quantity > next) unusedSourceVector[id] = quantity - next;
      shared += common; union += Math.max(quantity, next);
      if (quantity > 0) {
        sourceReferences += 1; sourceCoverageSum += common / quantity;
        sourceCoverageByReference.push({ warehouseInventoryId: id, sourceQuantity: quantity, destinationQuantity: next, sharedQuantity: common, coverage: common / quantity });
      }
      if (common > 0) {
        sharedReferences += 1; sharedVector[id] = common;
        const row = relevant.find(entry => entry.warehouseInventoryId === id);
        const capacity = row?.capacity ?? row?.available;
        if (capacity !== undefined) capacityVector[id] = Math.max(0, Number(capacity) || 0);
        reservationSpansByReference[id] = list(row?.reservations).map(entry => ({ eventId: entry.eventId, planningStart: entry.planningStart, planningEnd: entry.planningEnd }));
        physicalReservationsByReference[id] = list(row?.reservations).filter(entry => Number(entry.alreadyDispatched) > 0 || entry.awaitingPhysicalReturn).map(entry => ({
          eventId: entry.eventId, quantity: Number(entry.alreadyDispatched) || Number(entry.remainingQuantity) || 0,
          setupAt: entry.setupAt, endAt: entry.endAt, teardownAt: entry.teardownAt,
          planningStart: entry.planningStart, planningEnd: entry.planningEnd, awaitingPhysicalReturn: entry.awaitingPhysicalReturn, overdueDispatch: entry.overdueDispatch
        }));
        const own = capacity === undefined ? common : Math.min(common, Math.max(0, Number(capacity) || 0));
        if (own > 0) transferableVector[id] = own;
      }
      if (next > quantity) additionalVector[id] = next - quantity;
    }
    if (!shared) continue;
    result.set(pairId(from.id, to.id) + (deliveryPhase === "event" ? "\u0000event" : ""), { from, to, deliveryPhase, deliveryPreviewOnly, sharedQuantity: shared, sharedReferences, sourceReferences,
      sharedVector, transferableVector, additionalVector, sourceVector, destinationVector, unusedSourceVector, sourceCoverageByReference, capacityVector, physicalReservationsByReference, reservationSpansByReference,
      ...(deliveryPhase === "event" ? { authorizedDeliveryVector, previewDeliveryVector } : {}),
      sourceCoverage: sourceReferences ? sourceCoverageSum / sourceReferences : 0,
      sourceReferenceCoverage: sourceReferences ? sharedReferences / sourceReferences : 0,
      similarity: union ? shared / union : 0, destinationCoverage: totals.get(to.id) ? shared / totals.get(to.id) : 0,
      sourceQuantity: totals.get(from.id), destinationQuantity: totals.get(to.id) });
    }
  }
  return result;
}

function routePreferenceCost(profile, route) {
  if (!profile) return 0;
  // Whole-kit destination choice is now enforced before flow. Do not add
  // hidden weighted similarity or straight-line distance penalties.
  return 0;
}

function peakOccupancy(reservations, extra, start, end, localTime) {
  let current = 0; let peak = 0; const points = [];
  const spans = [];
  for (const reservation of reservations) {
    const a = Number.isFinite(reservation.planningStart) ? reservation.planningStart : localTime(reservation.setupAt);
    const b = reservation.awaitingPhysicalReturn || reservation.overdueDispatch ? Infinity : Number.isFinite(reservation.planningEnd)
      ? reservation.planningEnd : localTime(reservation.equipmentInAt) + Math.max(120, Number(reservation.preparationMinutes) || 120) * 60000;
    if (reservation.pendingLogistics || !Number.isFinite(a) || Number.isNaN(b)) return Infinity;
    spans.push({ start: a, end: b, quantity: Math.max(0, Number(reservation.remainingQuantity ?? reservation.quantity) || 0) });
  }
  spans.push(...extra);
  for (const span of spans) {
    if (!(span.quantity > 0) || span.start >= end || span.end <= start) continue;
    points.push({ at: Math.max(start, span.start), change: span.quantity }, { at: Math.min(end, span.end), change: -span.quantity });
  }
  points.sort((a, b) => a.at - b.at);
  for (let index = 0; index < points.length;) {
    const at = points[index].at; let delta = 0;
    while (index < points.length && points[index].at === at) { delta += points[index].change; index += 1; }
    current += delta; peak = Math.max(peak, current);
  }
  return peak;
}

function buildRouteBundles({ events, rows, candidates, options, routePolicy, timingIssues = new Map(), routeTiming, localTime, reservationStartAt, fingerprint }) {
  if (typeof routeTiming !== "function" || typeof localTime !== "function" || typeof reservationStartAt !== "function") return [];
  const profiles = buildPairProfiles(events, rows); const result = [];
  routePolicy ||= Policy.buildRoutePolicy(events, profiles, options, { localTime, reservationStartAt, routeTiming });
  const primary = new Map(routePolicy.primaryDestinations.map(pair => [pair.fromEventId, pair.toEventId]));
  const comparisons = new Map(routePolicy.pairs.map(pair => [pairId(pair.fromEventId, pair.toEventId), pair]));
  const originComparisons = new Map((routePolicy.originComparisons || []).map(entry => [entry.toEventId, entry]));
  for (const profile of profiles.values()) {
    const { from, to } = profile;
    const deliveryTo = Policy.deliveryEvent(to, profile.deliveryPhase);
    const fromSetup = localTime(reservationStartAt(from)); const toSetup = localTime(reservationStartAt(deliveryTo));
    // A chronological pair is represented once. Equal or overlapping windows
    // remain visible as blocked alternatives, never as a feasible handoff.
    if (Number.isFinite(fromSetup) && Number.isFinite(toSetup) && (fromSetup > toSetup || fromSetup === toSetup && from.id > to.id)) continue;
    let comparison = comparisons.get(pairId(from.id, to.id));
    if (!comparison?.allowed) continue;
    if ((comparison.deliveryPhase === "event") !== (profile.deliveryPhase === "event")) continue;
    const timing = routeTiming(from, deliveryTo, options); const near = proximity(from, to, timing);
    const routeCandidates = candidates.filter((entry) => entry.fromEventId === from.id && entry.toEventId === to.id);
    if (profile.deliveryPhase === "event" && routeCandidates.some(candidate => candidate.selected && candidate.deliveryConfirmed)) {
      comparison = { ...comparison, requiresDeliveryConfirmation: false, deliveryConfirmed: true };
    }
    const commonItems = rows.filter(reusable).flatMap((row) => {
      const quantity = Math.max(0, Number(profile.sharedVector?.[row.warehouseInventoryId]) || 0);
      if (!(quantity > 0)) return [];
      const candidate = routeCandidates.find((entry) => entry.warehouseInventoryId === row.warehouseInventoryId);
      return [{ warehouseInventoryId: row.warehouseInventoryId, description: row.description, category: row.category,
        quantity, ownTransferQuantity: candidate?.recommendedQuantity ?? candidate?.quantity ?? 0, possibleTransferQuantity: candidate?.quantity || 0, selectedQuantity: candidate?.selectedQuantity || 0,
        transferId: candidate?.id || "", status: candidate?.status || "unavailable" }];
    });
    const schedulePending = Boolean(timingIssues.get(from.id) || timingIssues.get(to.id));
    // The directed travel and handling times are what validate arrival. A
    // reviewed route does not require optional kilometres or a Maps pin; an
    // unknown distance remains unknown and never supplies a travel estimate.
    const status = schedulePending ? "review" : !timing.feasible ? "blocked" : timing.requiresTimeConfirmation ? "review" : "ready";
    const reasons = [];
    if (schedulePending) reasons.push("Complete y revise los horarios de ambos eventos; no se supuso una ventana de traslado.");
    else if (!timing.feasible) reasons.push("El evento de origen no deja tiempo suficiente para desmontar, viajar y preparar el siguiente montaje. El equipo no puede estar en ambos lugares a la vez.");
    if (timing.requiresTimeConfirmation) reasons.push("Revise los minutos de viaje y preparación de esta ruta dirigida antes de aplicarla.");
    if (near.source === "unavailable") reasons.push(timing.requiresTimeConfirmation ? near.label : "Distancia no indicada. La llegada se comprobó con los minutos de viaje y preparación confirmados para esta ruta.");
    if (!routeCandidates.length) reasons.push("El plan actual no asigna unidades propias a esta ruta; puede competir con otro evento, una salida o el inventario disponible.");
    const score = Math.round(profile.sourceCoverage * 1000);
    if (routePolicy.ambiguousOrigins.some(entry => entry.fromEventId === from.id)) reasons.push("Hay destinos incomparables o empatados: elija manualmente el destino principal con las referencias y cantidades a la vista.");
    const destinationOrigins = originComparisons.get(to.id);
    const originComparison = destinationOrigins?.comparisons.find(entry => entry.fromEventId === from.id);
    if (originComparison?.reason) reasons.push(originComparison.reason);
    result.push({ id: `draft-bundle-${fingerprint({ from: from.id, to: to.id, ...(profile.deliveryPhase === "event" ? { deliveryPhase: "event" } : {}) })}`, fromEventId: from.id, toEventId: to.id,
      ...(profile.deliveryPhase === "event" ? { deliveryPhase: "event", deliveryNeededAt: to.startAt,
        requiresDeliveryConfirmation: !comparison.deliveryConfirmed && routeCandidates.some(candidate => candidate.requiresDeliveryConfirmation),
        ...(comparison.deliveryConfirmed ? { deliveryConfirmed: true } : {}) } : {}),
      fromName: from.name || from.place || from.id, toName: to.name || to.place || to.id, fromPlace: from.place || "", toPlace: to.place || "",
      fromMapUrl: from.mapUrl || "", toMapUrl: to.mapUrl || "", status, recommended: false, score,
      similarity: profile.similarity, sourceCoverage: profile.sourceCoverage, destinationCoverage: profile.destinationCoverage,
      similarityExplanation: "Promedio del porcentaje aprovechable de cada referencia del origen; cada referencia tiene el mismo peso. Las cantidades por equipo se muestran por separado.",
      comparison, originComparison, destinationOrigins, fromDate: comparison.fromDate, toDate: comparison.toDate, fromOperation: comparison.fromOperation, toOperation: comparison.toOperation,
      selectionPolicy: "Un destino principal por origen; una división adicional requiere aceptación expresa.",
      sharedEquipmentQuantity: profile.sharedQuantity, sharedReferences: profile.sharedReferences,
      proximity: near, timing, commonItems, preloadItems: [], missingItems: [], reasons,
      recommendedTransferIds: routeCandidates.filter((entry) => entry.status === "ready" && Number(entry.recommendedQuantity ?? entry.quantity) > epsilon).map((entry) => entry.id),
      provisional: true, preloadsApplied: false, productionMutations: 0 });
  }
  result.sort((a, b) => Number(b.status !== "blocked") - Number(a.status !== "blocked") || b.score - a.score
    || a.timing.departureAt.localeCompare(b.timing.departureAt) || a.fromEventId.localeCompare(b.fromEventId) || a.toEventId.localeCompare(b.toEventId));
  const extraHolds = new Map();
  const hasSelection = candidates.some(entry => entry.selected);
  for (const bundle of result) {
    if (bundle.status === "ready" && bundle.recommendedTransferIds.length && primary.get(bundle.fromEventId) === bundle.toEventId) bundle.recommended = true;
    bundle.selected = candidates.some(entry => entry.selected && entry.fromEventId === bundle.fromEventId && entry.toEventId === bundle.toEventId);
  }
  const incomingByDestination = new Map();
  for (const bundle of result.filter(bundle => hasSelection ? bundle.selected : bundle.recommended)) {
    if (!incomingByDestination.has(bundle.toEventId)) incomingByDestination.set(bundle.toEventId, []);
    incomingByDestination.get(bundle.toEventId).push(bundle);
  }
  const preloadOwners = new Map();
  for (const [toEventId, incoming] of incomingByDestination) {
    const preferred = incoming.filter(bundle => bundle.originComparison?.preferred);
    const owner = incoming.length === 1 ? incoming[0] : preferred.length === 1 ? preferred[0] : null;
    if (owner) preloadOwners.set(toEventId, owner.id);
    else for (const bundle of incoming) {
      bundle.preloadAssignmentPending = true;
      bundle.reasons.push("Llegan varios cuadros complementarios. Elija qué camión lleva el saldo adicional; no se duplicó una precarga automática por cada origen.");
    }
  }
  for (const bundle of result) {
    const from = events.find((event) => event.id === bundle.fromEventId); const to = events.find((event) => event.id === bundle.toEventId);
    const reservedStartAt = reservationStartAt(from);
    const plannedOut = localTime(from.equipmentOutAt), setupStart = localTime(reservedStartAt);
    const holdFrom = Number.isFinite(plannedOut) && (!Number.isFinite(setupStart) || plannedOut < setupStart) ? from.equipmentOutAt : reservedStartAt;
    const holdStart = localTime(holdFrom); const holdEnd = localTime(reservationStartAt(to));
    for (const row of rows.filter(reusable)) {
      const common = bundle.commonItems.find(item => item.warehouseInventoryId === row.warehouseInventoryId);
      const activeIncoming = incomingByDestination.get(to.id) || [];
      const carried = activeIncoming.length ? activeIncoming.reduce((sum, incoming) => {
        const line = incoming.commonItems.find(item => item.warehouseInventoryId === row.warehouseInventoryId);
        return sum + (hasSelection ? Number(line?.selectedQuantity) || 0 : Number(line?.ownTransferQuantity) || 0);
      }, 0) : Math.min(Number(row.eventQuantities?.[to.id]) || 0, Number(row.eventQuantities?.[from.id]) || 0);
      const requested = Math.max(0, (Number(row.eventQuantities?.[to.id]) || 0) - carried);
      if (!requested) continue;
      // A destination receives each remaining reference once. A single clear
      // principal truck carries it; incomparable trucks need a manual choice.
      if (activeIncoming.length && preloadOwners.get(to.id) !== bundle.id && (hasSelection ? bundle.selected : bundle.recommended)) continue;
      const allowed = (hasSelection ? bundle.selected : bundle.recommended) && bundle.status === "ready" && !row.pending && !row.hardBlocked && !row.planning?.physicalConflict
        && Number.isFinite(holdStart) && Number.isFinite(holdEnd) && holdEnd > holdStart;
      const reservations = list(row.reservations).filter((entry) => entry.eventId !== to.id);
      const holds = extraHolds.get(row.warehouseInventoryId) || [];
      const peak = allowed ? peakOccupancy(reservations, holds, holdStart, holdEnd, localTime) : Infinity;
      // Current available stock is a second cap: equipment already dispatched
      // elsewhere is not silently considered an extra waiting in this truck.
      const available = allowed ? Math.max(0, Math.min(Number(row.available) || 0, (Number(row.capacity) || 0) - peak)) : 0;
      const quantity = Math.min(requested, available);
      const remaining = Math.max(0, requested - quantity);
      const item = { warehouseInventoryId: row.warehouseInventoryId, description: row.description, category: row.category,
        quantity, requestedQuantity: requested, availableQuantity: quantity, missingQuantity: remaining,
        sourceEventId: from.id, destinationEventId: to.id, holdFrom, holdUntil: reservationStartAt(to),
        status: quantity > epsilon ? "preparation" : "unavailable", validated: false, inventoryChecked: allowed,
        reason: quantity > epsilon ? `Preparar ${quantity} adicional(es) desde ${from.place || from.name || from.id} para ${to.place || to.name || to.id}; el cuadro original no cambia. Debe confirmarse la carga antes de salir.`
          : !bundle.recommended ? "Ruta alternativa: su precarga no se suma a las rutas recomendadas."
            : bundle.status !== "ready" ? "Primero verifique ubicación, horario y minutos de viaje."
              : "No hay unidades propias libres durante todo el intervalo de precarga; revise otra entrega o la renta." };
      bundle.preloadItems.push(item);
      if (quantity > epsilon) {
        holds.push({ start: holdStart, end: holdEnd, quantity }); extraHolds.set(row.warehouseInventoryId, holds);
      }
      if (remaining > epsilon) bundle.missingItems.push({ warehouseInventoryId: row.warehouseInventoryId, description: row.description, quantity: remaining, reason: item.reason });
    }
    bundle.reasons.push("La carga adicional es una recomendación para preparar el camión: no cambia los cuadros originales, no reserva existencias y no reduce la renta.");
  }
  return result;
}
module.exports = { buildPairProfiles, routePreferenceCost, buildRouteBundles, proximity, peakOccupancy };
