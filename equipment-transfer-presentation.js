(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.EquipmentTransferPresentation = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  // This is a read-only view of the server's decisions. It never selects a
  // route, substitutes equipment, or changes the physical/rental calculation.
  const list = value => Array.isArray(value) ? value : [];
  const text = value => String(value ?? "").trim();
  const pairKey = (from, to) => JSON.stringify([text(from), text(to)]);
  const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  // Labels must never turn a rounded ratio into a physical promise. Keep the
  // allocated numeric tenths for additive totals, while spelling out positive
  // fractions that round to either boundary. `complete` is checked against
  // quantities, not against the displayed percentage.
  function percentageLabel(percentage, hasQuantity, complete = false) {
    if (complete) return "100%";
    if (!hasQuantity) return "0%";
    if (percentage <= 0) return "<0.1%";
    if (percentage >= 100) return ">99.9%";
    return `${percentage}%`;
  }
  function dominates(a = {}, b = {}, less = false) {
    let strict = false;
    for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const left = positive(a[id]), right = positive(b[id]);
      if (less ? left > right + 1e-9 : left < right - 1e-9) return false;
      strict ||= Math.abs(left - right) > 1e-9;
    }
    return strict;
  }
  function localDate(value) {
    const raw = text(value);
    if (!raw) return "";
    if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(raw)) {
      const date = raw.slice(0, 10), check = new Date(`${date}T12:00:00Z`);
      return Number.isFinite(check.getTime()) && check.toISOString().slice(0, 10) === date ? date : "";
    }
    const date = new Date(raw);
    if (!Number.isFinite(date.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Guatemala", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
    const part = type => parts.find(entry => entry.type === type)?.value || "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  }
  function dayLabel(date) {
    if (!date) return "Día pendiente";
    const day = new Intl.DateTimeFormat("es-GT", { timeZone: "UTC", weekday: "long" }).format(new Date(`${date}T12:00:00Z`));
    return `${day} ${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
  }
  function remainingSourceItems(sourceItems, usedItems) {
    const used = new Map();
    for (const item of list(usedItems)) {
      const id = text(item.warehouseInventoryId);
      if (id) used.set(id, (used.get(id) || 0) + positive(item.quantity));
    }
    return list(sourceItems).flatMap(item => {
      const id = text(item.warehouseInventoryId);
      const quantity = Math.max(0, Number((positive(item.quantity) - (used.get(id) || 0)).toPrecision(15)));
      return id && quantity > 0 ? [{ warehouseInventoryId: id, description: text(item.description) || id, quantity }] : [];
    });
  }
  function destinationCompletion(requirementRows, suppliedRoutes, options = {}) {
    const requirements = new Map();
    for (let index = 0; index < list(requirementRows).length; index += 1) {
      const row = requirementRows[index] || {}, requiredQuantity = positive(row.requiredQuantity ?? row.quantity);
      // Consumables have their own purchase/consumption balance. A zero is a
      // valid source cell, but does not create a percentage denominator.
      if (!requiredQuantity || row.itemType === "consumible" || row.consumable === true) continue;
      const id = text(row.warehouseInventoryId), rowId = text(row.rowId || row.id) || `row-${index}`;
      const key = id ? `physical:${id}` : `unresolved:${rowId}`;
      const previous = requirements.get(key);
      requirements.set(key, { warehouseInventoryId: id, rowId, description: text(row.description) || id || "Referencia por identificar",
        requiredQuantity: requiredQuantity + (previous?.requiredQuantity || 0),
        pendingIdentification: !id || row.pendingIdentification === true || previous?.pendingIdentification === true,
        pendingClassification: row.pendingClassification === true || previous?.pendingClassification === true,
        preferredPurchase: row.preferredPurchase === true || row.procurementPreference === "purchase" || previous?.preferredPurchase === true,
        procurementChoice: text(row.procurementChoice || previous?.procurementChoice) });
    }
    const referenceCount = requirements.size;
    const result = { applicable: referenceCount > 0, referenceCount, contributions: [], coveredCoverage: 0, pendingCoverage: referenceCount ? 1 : 0,
      coveredPercentage: referenceCount ? 0 : null, pendingPercentage: referenceCount ? 100 : null,
      coveredPercentageLabel: referenceCount ? "0%" : "No aplica", pendingPercentageLabel: referenceCount ? "100%" : "No aplica",
      items: [...requirements.values()].map(row => ({ ...row, incomingQuantity: 0, quantity: row.requiredQuantity })),
      provisional: options.provisional === true, hasRemainingEquipment: referenceCount > 0, isComplete: false,
      hasRoundedRemainder: false, coverageState: referenceCount ? "empty" : "not_applicable", coverageBasis: "destination_required_equipment" };
    if (!referenceCount) return result;
    const remaining = new Map(result.items.map(row => [row.warehouseInventoryId ? `physical:${row.warehouseInventoryId}` : `unresolved:${row.rowId}`, row.requiredQuantity]));
    const origins = new Map(), seen = new Set();
    for (const route of list(suppliedRoutes)) {
      if (!route || route.status === "cancelled" || route.valid === false
        || (route.selected === false || route.requiresDeliveryConfirmation === true) && options.provisional !== true) continue;
      // Proposed alternatives are only read by an explicitly provisional
      // calculation; they never become accepted coverage or inventory credit.
      const accepted = route.selected === true || route.confirmed === true || ["selected", "confirmed"].includes(route.status);
      if (!accepted && options.provisional !== true) continue;
      const originId = text(route.fromEventId), destinationId = text(route.toEventId);
      if (!originId || options.toEventId && destinationId !== text(options.toEventId)) continue;
      if (!origins.has(originId)) origins.set(originId, { fromEventId: originId, fromLabel: text(route.fromLabel) || originId,
        fromDayLabel: text(route.fromDayLabel), deliveryPhase: text(route.deliveryPhase), deliveryNeededAt: text(route.deliveryNeededAt),
        selected: accepted, provisional: !accepted, quantityByReference: {}, coverage: 0 });
      const origin = origins.get(originId);
      for (const item of list(route.usedItems || route.items)) {
        const id = text(item.warehouseInventoryId), requested = positive(item.quantity), key = `physical:${id}`, row = requirements.get(key);
        const identity = JSON.stringify([text(item.transferId || route.transferId || route.id) || originId, originId, destinationId, id]);
        if (!id || !requested || !row || seen.has(identity) || row.pendingIdentification || row.pendingClassification
          || row.preferredPurchase || row.procurementChoice || item.itemType === "consumible" || item.consumable === true
          || item.pendingIdentification || item.pendingClassification || item.valid === false || item.status === "cancelled") continue;
        seen.add(identity);
        const quantity = Math.min(requested, remaining.get(key) || 0);
        if (!(quantity > 0)) continue;
        remaining.set(key, Math.max(0, (remaining.get(key) || 0) - quantity));
        origin.quantityByReference[id] = (origin.quantityByReference[id] || 0) + quantity;
        origin.coverage += quantity / row.requiredQuantity / referenceCount;
      }
    }
    result.contributions = [...origins.values()].filter(origin => origin.coverage > 0);
    result.pendingCoverage = Math.min(1, result.items.reduce((sum, row) => sum +
      (remaining.get(row.warehouseInventoryId ? `physical:${row.warehouseInventoryId}` : `unresolved:${row.rowId}`) || 0) / row.requiredQuantity / referenceCount, 0));
    result.coveredCoverage = Math.max(0, 1 - result.pendingCoverage);
    // Allocate tenths of a percent together. Independent rounding can show
    // 33.3 + 33.3 + 33.3 = 99.9 even when all requested equipment is covered.
    const parts = result.contributions.map(origin => ({ origin, value: origin.coverage * 1000 }));
    parts.push({ pending: true, value: result.pendingCoverage * 1000 });
    for (const part of parts) part.units = Math.floor(part.value + 1e-9);
    let unitsLeft = 1000 - parts.reduce((sum, part) => sum + part.units, 0);
    const ranking = parts.map((part, index) => ({ part, index, fraction: part.value - part.units }))
      .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
    for (let index = 0; unitsLeft > 0; index += 1, unitsLeft -= 1) ranking[index % ranking.length].part.units += 1;
    // Guard against a floating-point value just above its exact boundary.
    for (let index = ranking.length - 1; unitsLeft < 0; index = (index + ranking.length - 1) % ranking.length) {
      if (!ranking[index].part.units) continue;
      ranking[index].part.units -= 1; unitsLeft += 1;
    }
    for (const part of parts) {
      const percentage = part.units / 10;
      if (part.pending) result.pendingPercentage = percentage;
      else part.origin.percentage = percentage;
    }
    result.coveredPercentage = (1000 - parts.find(part => part.pending).units) / 10;
    result.items = result.items.map(row => {
      const quantity = remaining.get(row.warehouseInventoryId ? `physical:${row.warehouseInventoryId}` : `unresolved:${row.rowId}`) || 0;
      return { ...row, incomingQuantity: row.requiredQuantity - quantity, quantity };
    });
    result.hasRemainingEquipment = result.items.some(row => positive(row.quantity));
    result.isComplete = !result.hasRemainingEquipment;
    const hasIncomingEquipment = result.items.some(row => positive(row.incomingQuantity));
    result.hasRoundedRemainder = result.hasRemainingEquipment && result.pendingPercentage === 0;
    result.coverageState = result.isComplete ? "complete" : hasIncomingEquipment ? "partial" : "empty";
    result.coveredPercentageLabel = percentageLabel(result.coveredPercentage, hasIncomingEquipment, result.isComplete);
    result.pendingPercentageLabel = percentageLabel(result.pendingPercentage, result.hasRemainingEquipment, !hasIncomingEquipment);
    for (const origin of result.contributions) {
      const coversWholeDestination = result.items.every(row => row.warehouseInventoryId
        && positive(origin.quantityByReference[row.warehouseInventoryId]) >= row.requiredQuantity);
      origin.percentageLabel = percentageLabel(origin.percentage, origin.coverage > 0, coversWholeDestination);
    }
    return result;
  }
  function build(input, suppliedEvents, options = {}) {
    input ||= {};
    const plan = input.draftLogistics || input;
    const events = list(suppliedEvents || input.events || plan.events);
    const byEvent = new Map(events.map(event => [text(event.id), event]));
    const bundles = list(plan.routeBundles), policy = plan.routePolicy || input.logistics?.routePolicy || {};
    const pairs = list(policy.pairs);
    // The editor can compare every alternative without treating those
    // mutually exclusive alternatives as an accepted stock allocation.
    const includeAlternatives = options.includeAlternatives === true;
    const descriptions = new Map();
    for (const row of [...list(input.rows), ...list(plan.rows)]) if (text(row.warehouseInventoryId)) descriptions.set(text(row.warehouseInventoryId), text(row.description));
    for (const bundle of bundles) for (const item of list(bundle.commonItems)) if (text(item.warehouseInventoryId)) descriptions.set(text(item.warehouseInventoryId), text(item.description));
    const flatten = (routes, confirmed = false) => list(routes).filter(route => route.status !== "cancelled").flatMap(route => {
      const items = Array.isArray(route.items) ? route.items : [route];
      return items.map(item => ({ ...route, ...item, id: route.id || route.transferId || item.transferId || item.id,
        confirmed, fromEventId: text(route.fromEventId), toEventId: text(route.toEventId) }));
    });
    const selected = flatten(input.transferRoutes || plan.selectedTransfers);
    const confirmed = flatten(plan.actualTransfers, true);
    const selectedOrigins = new Set([...selected, ...confirmed].map(route => route.fromEventId));
    const reviewedOrigins = new Set(list(plan.reviewedOriginEventIds).map(text));
    const deliveryDate = (event, route) => localDate(route?.deliveryPhase === "event" ? route.deliveryNeededAt || event.startAt
      : event.setupApplies === false ? event.startAt || route?.toAt || route?.toDate : event.setupAt || route?.toAt || route?.toDate);
    const consecutivePair = pair => {
      const from = byEvent.get(text(pair.fromEventId)) || {}, to = byEvent.get(text(pair.toEventId)) || {};
      const fromDate = localDate(from.startAt || pair.fromOperationalAt || pair.fromDate || from.date);
      const toDate = deliveryDate(to, pair);
      return fromDate && toDate && Date.parse(`${toDate}T00:00Z`) - Date.parse(`${fromDate}T00:00Z`) === 86400000;
    };
    const conditionalPairs = pairs.filter(pair => pair.allowed === true && consecutivePair(pair) && pair.timing?.feasible === true
      && Object.values(pair.transferableVector || {}).some(quantity => positive(quantity)) && !selectedOrigins.has(text(pair.fromEventId)));
    const comparablePairs = pairs.filter(pair => pair.allowed === true && consecutivePair(pair) && pair.timing?.feasible === true
      && Object.values(pair.transferableVector || {}).some(quantity => positive(quantity)));
    const recommendationPolicy = plan.recommendationPolicy;
    const priorityEvaluated = recommendationPolicy?.version === "rental-impact-v1" && recommendationPolicy.evaluated === true;
    const primaryDecisions = priorityEvaluated ? list(recommendationPolicy.primaryDestinations).flatMap(decision => {
      const pair = comparablePairs.find(pair => text(pair.fromEventId) === text(decision.fromEventId)
        && text(pair.toEventId) === text(decision.toEventId)
        && (text(pair.deliveryPhase) || "setup") === (text(decision.deliveryPhase) || "setup"));
      const ids = list(decision.transferIds).map(text), candidates = ids.map(id => list(plan.candidates).find(candidate => text(candidate.id) === id));
      const validQuantities = ids.length > 0 && new Set(ids).size === ids.length && candidates.every(candidate => candidate
        && text(candidate.fromEventId) === text(decision.fromEventId) && text(candidate.toEventId) === text(decision.toEventId)
        && (text(candidate.deliveryPhase) || "setup") === (text(decision.deliveryPhase) || "setup")
        && positive(candidate.recommendedQuantity) > 0 && positive(candidate.recommendedQuantity) <= positive(candidate.maxQuantity ?? candidate.quantity));
      return pair && validQuantities ? [{ decision, pair, candidates }] : [];
    }) : [];
    const bestMatches = new Set();
    for (const { pair } of primaryDecisions) bestMatches.add(pairKey(pair.fromEventId, pair.toEventId));
    for (const origin of priorityEvaluated ? [] : new Set(comparablePairs.map(pair => text(pair.fromEventId)))) {
      const matches = comparablePairs.filter(pair => text(pair.fromEventId) === origin && pair.sourceCoverage !== null && pair.sourceCoverage !== undefined
        && Number.isFinite(Number(pair.sourceCoverage)) && Number(pair.sourceCoverage) >= 0 && Number(pair.sourceCoverage) <= 1);
      const highest = Math.max(...matches.map(pair => Number(pair.sourceCoverage)));
      const best = matches.filter(pair => Math.abs(Number(pair.sourceCoverage) - highest) < 1e-9);
      // An equal score is a choice for the user, not an invented automatic
      // tie-break by venue, event name or the order of the source sheets.
      if (best.length === 1) bestMatches.add(pairKey(best[0].fromEventId, best[0].toEventId));
    }
    const conditionalDestinations = primaryDecisions.filter(({ decision, pair }) => decision.requiresTimeVerification === true
      && !selectedOrigins.has(text(pair.fromEventId))).map(({ pair }) => pair);
    const highestCoverageByOrigin = new Map();
    for (const origin of priorityEvaluated ? [] : new Set(conditionalPairs.map(pair => pair.fromEventId))) {
      const options = conditionalPairs.filter(pair => pair.fromEventId === origin && pair.sourceCoverage !== null && pair.sourceCoverage !== undefined
        && Number.isFinite(Number(pair.sourceCoverage)) && Number(pair.sourceCoverage) >= 0 && Number(pair.sourceCoverage) <= 1);
      const highest = Math.max(...options.map(pair => Number(pair.sourceCoverage)));
      if (Number.isFinite(highest)) highestCoverageByOrigin.set(text(origin), highest);
      // This is a conditional recommendation by the server's measured source
      // coverage, not a new automatic route policy or an inventory credit.
      // Different physical references may make vectors incomparable; a unique
      // highest percentage still gives the user a useful comparison to review.
      const frontier = options.filter(candidate => Math.abs(Number(candidate.sourceCoverage) - highest) < 1e-9);
      if (frontier.length === 1) conditionalDestinations.push(frontier[0]);
    }
    const conditionalKeys = new Set();
    for (const target of new Set(conditionalDestinations.map(pair => pair.toEventId))) {
      const origins = conditionalDestinations.filter(pair => pair.toEventId === target);
      if (priorityEvaluated) {
        for (const pair of origins) conditionalKeys.add(pairKey(pair.fromEventId, pair.toEventId));
        continue;
      }
      const frontier = origins.filter(candidate => !origins.some(other => other !== candidate && dominates(other.transferableVector, candidate.transferableVector)));
      // Do not invent an allocation between overlapping or incomparable
      // sources while the server still requires a verified travel plan.
      if (frontier.length === 1) conditionalKeys.add(pairKey(frontier[0].fromEventId, frontier[0].toEventId));
    }
    const selections = new Map(), seenSelections = new Set();
    for (const route of [...selected, ...confirmed]) {
      const id = text(route.warehouseInventoryId || route.itemId);
      if (!id || !positive(route.quantity)) continue;
      const identity = JSON.stringify([route.id || route.transferId || "", route.fromEventId, route.toEventId, id]);
      if (seenSelections.has(identity)) continue;
      seenSelections.add(identity);
      const key = pairKey(route.fromEventId, route.toEventId);
      if (!selections.has(key)) selections.set(key, []);
      selections.get(key).push({ ...route, warehouseInventoryId: id });
    }
    const candidates = new Map();
    for (const [key, routes] of selections) candidates.set(key, { routes, status: routes.every(route => route.confirmed || route.agendaDecision) ? "confirmed" : "selected" });
    for (let bundleIndex = 0; bundleIndex < bundles.length; bundleIndex += 1) {
      const bundle = bundles[bundleIndex], key = pairKey(bundle.fromEventId, bundle.toEventId);
      if (bundle.status === "blocked" || selections.has(key)) continue;
      if (!includeAlternatives && (selectedOrigins.has(text(bundle.fromEventId)) || reviewedOrigins.has(text(bundle.fromEventId)))) continue;
      if (includeAlternatives) {
        const comparison = bundle.comparison || pairs.find(pair => pairKey(pair.fromEventId, pair.toEventId) === key) || {};
        if (comparison.allowed !== true || !consecutivePair(comparison) || bundle.timing?.feasible !== true) continue;
        const primary = primaryDecisions.find(({ pair }) => pairKey(pair.fromEventId, pair.toEventId) === key);
        const proposed = new Map(list(plan.candidates).filter(candidate => text(candidate.fromEventId) === text(bundle.fromEventId)
          && text(candidate.toEventId) === text(bundle.toEventId)).map(candidate => [text(candidate.warehouseInventoryId), candidate]));
        const routes = list(bundle.commonItems).map(item => {
          const recommended = primary?.candidates.find(candidate => text(candidate.warehouseInventoryId) === text(item.warehouseInventoryId));
          const candidate = recommended || proposed.get(text(item.warehouseInventoryId));
          // A theoretical overlap is insufficient when the current analysis
          // excluded this reference (identity, inventory or classification).
          const availableQuantity = candidate ? positive(candidate.maxQuantity ?? candidate.quantity)
            : Array.isArray(plan.candidates) ? 0 : positive(comparison.transferableVector?.[item.warehouseInventoryId]);
          // A primary recommendation is an exact, jointly validated shipment,
          // not every editable maximum belonging to the same pair. Keep other
          // candidates available to the editor without adding them to its load.
          const requestedQuantity = primary ? recommended ? Math.min(positive(recommended.recommendedQuantity),
            positive(recommended.requestedQuantity ?? recommended.recommendedQuantity)) : 0 : candidate?.requestedQuantity ?? availableQuantity;
          return { ...item, transferId: text(candidate?.id || item.transferId), availableQuantity, quantity: Math.min(availableQuantity, positive(requestedQuantity)),
            ...(text(candidate?.note) ? { note: text(candidate.note) } : {}),
            fromEventId: bundle.fromEventId, toEventId: bundle.toEventId };
        }).filter(item => item.availableQuantity > 0);
        const requiresVerification = bundle.status !== "ready" || bundle.timing?.requiresTimeConfirmation === true;
        if (routes.length) candidates.set(key, { bundle, bundleIndex, routes, status: requiresVerification ? "verify"
          : bestMatches.has(key) ? "recommended" : "alternative" });
        continue;
      }
      const recommended = bundle.recommended === true && (!priorityEvaluated || bestMatches.has(key));
      const highestCoverage = highestCoverageByOrigin.get(text(bundle.fromEventId));
      const coverage = bundle.sourceCoverage ?? bundle.comparison?.sourceCoverage;
      // An older plan may still mark a lower-score route as recommended.
      // Keep the brief report to the highest measured match per origin; this
      // view does not select that route or alter any stock/rental quantities.
      if (highestCoverage !== undefined && Number.isFinite(Number(coverage)) && Number(coverage) < highestCoverage - 1e-9) continue;
      // A conditional card uses the server's unique highest source coverage
      // and physical quantity caps. It is not a selection or rental credit.
      const conditional = !recommended && bundle.timing?.feasible === true && conditionalKeys.has(key);
      if (!recommended && !conditional) continue;
      const routes = list(bundle.commonItems).map(item => ({ ...item, quantity: recommended ? positive(item.ownTransferQuantity)
        : positive(bundle.comparison?.transferableVector?.[item.warehouseInventoryId]), fromEventId: bundle.fromEventId, toEventId: bundle.toEventId })).filter(item => item.quantity > 0);
      if (routes.length) candidates.set(key, { bundle, bundleIndex, routes, status: recommended ? "recommended" : "verify" });
    }
    const cards = [], sourceItemsByCard = new Map(); let omitted = false;
    for (const [key, value] of candidates) {
      const route = value.routes[0];
      const bundleIndex = value.bundleIndex ?? bundles.findIndex(entry => pairKey(entry.fromEventId, entry.toEventId) === key);
      const bundle = value.bundle || bundles[bundleIndex] || {};
      const comparison = bundle.comparison || pairs.find(entry => pairKey(entry.fromEventId, entry.toEventId) === key) || {};
      const from = byEvent.get(text(route.fromEventId)) || route.from || {}, to = byEvent.get(text(route.toEventId)) || route.to || {};
      const fromDate = localDate(from.startAt || comparison.fromOperationalAt || bundle.fromDate || comparison.fromDate || from.date);
      const deliveryPhase = text(route.deliveryPhase || bundle.deliveryPhase || comparison.deliveryPhase);
      const deliveryNeededAt = text(route.deliveryNeededAt || bundle.deliveryNeededAt || comparison.deliveryNeededAt);
      const delivery = { ...comparison, toDate: bundle.toDate || comparison.toDate, deliveryPhase, deliveryNeededAt };
      const toDate = deliveryDate(to, delivery);
      const difference = fromDate && toDate ? (Date.parse(`${toDate}T00:00Z`) - Date.parse(`${fromDate}T00:00Z`)) / 86400000 : null;
      if (difference !== 1 || comparison.allowed === false
        || bundle.timing?.feasible === false || comparison.timing?.feasible === false) { omitted = true; continue; }
      const used = new Map();
      for (const item of value.routes) {
        const id = text(item.warehouseInventoryId), quantity = positive(item.quantity);
        if (!id || !quantity) continue;
        const previous = used.get(id);
        used.set(id, { warehouseInventoryId: id, description: text(item.description) || descriptions.get(id) || id,
          quantity: quantity + (previous?.quantity || 0), transferId: text(item.id || item.transferId),
          ...(text(item.note) ? { note: text(item.note) } : previous?.note ? { note: previous.note } : {}) });
      }
      // A draft quantity of 0 removes a line from the proposed shipment but
      // keeps its comparison card available so the user can edit it again.
      if (!used.size && !(includeAlternatives && value.routes.some(item => positive(item.availableQuantity)))) continue;
      const unused = Object.entries(comparison.unusedSourceVector || bundle.originComparison?.unusedSourceVector || {}).filter(([, quantity]) => positive(quantity))
        .map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, description: descriptions.get(warehouseInventoryId) || warehouseInventoryId, quantity: positive(quantity) }));
      if (comparison.sourceVector && typeof comparison.sourceVector === "object") sourceItemsByCard.set(key,
        Object.entries(comparison.sourceVector).filter(([, quantity]) => positive(quantity))
          .map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, description: descriptions.get(warehouseInventoryId) || warehouseInventoryId, quantity: positive(quantity) })));
      const coverage = bundle.sourceCoverage ?? comparison.sourceCoverage;
      const percentage = coverage !== null && coverage !== undefined && Number.isFinite(Number(coverage)) && Number(coverage) >= 0 && Number(coverage) <= 1
        ? Math.round(Number(coverage) * 1000) / 10 : null;
      const eventLabel = (event, fallbackName, fallbackPlace, fallbackId) => {
        const name = text(event.client || event.name || fallbackName), place = text(event.place || fallbackPlace);
        return name && place && name.toLocaleLowerCase("es") !== place.toLocaleLowerCase("es") ? `${name} · ${place}` : name || place || text(fallbackId);
      };
      const fromLabel = eventLabel(from, bundle.fromName, bundle.fromPlace, route.fromEventId);
      const destination = eventLabel(to, bundle.toName, bundle.toPlace, route.toEventId);
      const toLabel = deliveryPhase === "event" ? `Complemento antes del evento · ${destination}`
        : to.setupApplies !== false && (to.setupAt || comparison.toOperation === "setup" || bundle.toOperation === "setup") ? `Montaje · ${destination}` : destination;
      const selected = ["selected", "confirmed"].includes(value.status);
      const evaluatedBasis = priorityEvaluated ? primaryDecisions.find(({ pair }) => pairKey(pair.fromEventId, pair.toEventId) === key)?.decision : null;
      const bundleBasis = priorityEvaluated && bundle.recommendationBasis?.version === recommendationPolicy.version ? bundle.recommendationBasis : null;
      const rentalReductionByReference = list(evaluatedBasis?.rentalReductionByReference
        || (bundleBasis?.evaluated === true ? bundle.rentalBenefitByReference : [])).filter(entry => text(entry.warehouseInventoryId)
        && positive(entry.reduction) && Number.isFinite(Number(entry.before)) && Number.isFinite(Number(entry.after)));
      const priorityRecommendation = evaluatedBasis ? rentalReductionByReference.length
        ? "Se recomienda este trasiego para reducir los faltantes de renta del plan."
        : "Se recomienda este trasiego para cubrir equipo pendiente del destino y concentrar la carga." : "";
      const availableRoutes = list(plan.candidates).filter(candidate => text(candidate.fromEventId) === text(route.fromEventId)
        && text(candidate.toEventId) === text(route.toEventId) && positive(candidate.maxQuantity ?? candidate.quantity) > 0);
      cards.push({ id: text(bundle.id) || `transfer-${text(route.fromEventId)}-${text(route.toEventId)}`, fromEventId: text(route.fromEventId), toEventId: text(route.toEventId),
        fromLabel, toLabel, fromDate, toDate, fromDayLabel: dayLabel(fromDate), toDayLabel: dayLabel(toDate), percentage,
        deliveryPhase, deliveryNeededAt,
        requiresDeliveryConfirmation: Boolean(route.requiresDeliveryConfirmation || bundle.requiresDeliveryConfirmation || comparison.requiresDeliveryConfirmation),
        phaseExplanation: deliveryPhase === "event" ? "Complemento posterior al montaje; estas cantidades deben llegar antes del inicio del evento y requieren confirmar la entrega parcial." : "",
        sourceCoverage: coverage === null || coverage === undefined ? null : Number(coverage),
        percentageLabel: percentage === null ? "Coincidencia pendiente" : percentageLabel(percentage, Number(coverage) > 0, Number(coverage) === 1), status: value.status,
        recommendation: value.status === "verify" ? priorityRecommendation ? `${priorityRecommendation} Verifique el traslado antes de seleccionarlo.`
          : priorityEvaluated ? "Alternativa pendiente de verificar; no está seleccionada." : "Recomendación por coincidencia; verificar traslado."
          : value.status === "confirmed" ? "Trasiego confirmado." : value.status === "selected" ? "Trasiego elegido para este plan."
          : value.status === "alternative" ? "Alternativa del día consecutivo; puede elegirla para este origen." : priorityRecommendation || "Se recomienda trasegar este equipo al siguiente evento.",
        recommendationBasis: priorityEvaluated ? { version: recommendationPolicy.version, evaluated: Boolean(evaluatedBasis || bundleBasis?.evaluated === true), primary: Boolean(evaluatedBasis),
          rank: bundleBasis?.rank ?? null, reason: text(bundleBasis?.reason),
          requiresTimeVerification: Boolean(evaluatedBasis?.requiresTimeVerification ?? bundleBasis?.requiresTimeVerification), incrementalCoverage: evaluatedBasis?.incrementalCoverage ?? bundleBasis?.incrementalCoverage ?? null,
          rentalReductionByReference } : null,
        rentalReductionByReference,
        needsVerification: value.status === "verify" || Boolean(bundle.timing?.requiresTimeConfirmation),
        selected, recommended: includeAlternatives ? bestMatches.has(key) : value.status === "recommended",
        selectable: value.status !== "confirmed" && (availableRoutes.length > 0 || value.status === "verify"),
        availableTransferIds: availableRoutes.map(candidate => text(candidate.id)).filter(Boolean),
        usedItems: [...used.values()], unusedItems: unused, bundleIndex });
    }
    cards.sort((a, b) => a.fromDate.localeCompare(b.fromDate) || a.fromEventId.localeCompare(b.fromEventId)
      || (includeAlternatives ? Number(b.selected) - Number(a.selected) || Number(b.recommended) - Number(a.recommended)
        || (b.percentage ?? -1) - (a.percentage ?? -1) : 0)
      || a.toDate.localeCompare(b.toDate) || a.toEventId.localeCompare(b.toEventId));
    const unusedOrigins = new Set();
    for (const card of cards) {
      const hypothesis = !card.selected;
      const originCards = hypothesis ? [card] : cards.filter(entry => entry.selected && entry.fromEventId === card.fromEventId);
      const sourceItems = sourceItemsByCard.get(pairKey(card.fromEventId, card.toEventId));
      if (sourceItems) card.unusedItems = remainingSourceItems(sourceItems, originCards.flatMap(entry => entry.usedItems));
      card.unusedDestinations = [...new Set(originCards.map(entry => entry.toLabel))];
      card.unusedIsProvisional = hypothesis;
      card.unusedExplanation = hypothesis ? "Equipo que quedaría en el origen si se elige este trasiego." : "Equipo que no viaja en los trasiegos elegidos de este origen.";
      card.showUnusedItems = hypothesis || !unusedOrigins.has(card.fromEventId);
      if (!hypothesis) unusedOrigins.add(card.fromEventId);
    }
    // Complete each destination once, after every accepted/displayed route has
    // passed the calendar and feasibility guards. These are preparation needs,
    // not rental, purchase, stock movements, or another copy of event demand.
    const demandRows = Array.isArray(plan.rows) ? plan.rows : Array.isArray(input.rows) ? input.rows : null;
    const arrivals = new Map(), arrivalIds = new Set(), provisionalDestinations = new Set();
    for (const card of cards) {
      if (includeAlternatives && !card.selected) continue;
      if (["recommended", "verify"].includes(card.status)) provisionalDestinations.add(card.toEventId);
      for (const item of card.usedItems) {
        const id = text(item.warehouseInventoryId);
        const identity = JSON.stringify([item.transferId || card.id, card.fromEventId, card.toEventId, id]);
        if (!id || arrivalIds.has(identity)) continue;
        arrivalIds.add(identity);
        const key = pairKey(card.toEventId, id);
        arrivals.set(key, (arrivals.get(key) || 0) + positive(item.quantity));
      }
    }
    const completionByDestination = new Map();
    function completionFor(toEventId, hypotheticalCard) {
      if (!hypotheticalCard && completionByDestination.has(toEventId)) return completionByDestination.get(toEventId);
      let incoming = arrivals;
      if (hypotheticalCard) {
        incoming = new Map();
        // Choosing another destination replaces this origin's old choice.
        // Never add all unchosen alternatives together, or a hypothetical
        // route on top of another choice for the same truck/equipment.
        for (const card of cards.filter(entry => entry.selected && entry.fromEventId !== hypotheticalCard.fromEventId).concat(hypotheticalCard)) {
          for (const item of card.usedItems) {
            const key = pairKey(card.toEventId, item.warehouseInventoryId);
            incoming.set(key, (incoming.get(key) || 0) + positive(item.quantity));
          }
        }
      }
      const requirements = new Map();
      function addRequirement(row, fallbackId) {
        const quantity = positive(row.quantity), id = text(row.warehouseInventoryId), rowId = text(row.id) || fallbackId;
        if (!quantity) return;
        const key = id ? `physical:${id}` : `unresolved:${rowId}`;
        const previous = requirements.get(key);
        requirements.set(key, { warehouseInventoryId: id, rowId, description: text(row.description) || id || "Referencia por identificar",
          itemType: row.itemType === "consumible" || row.consumable === true ? "consumible" : "equipo",
          pendingIdentification: !id || row.pendingIdentification === true || previous?.pendingIdentification === true,
          pendingClassification: row.pendingClassification === true || previous?.pendingClassification === true,
          preferredPurchase: row.preferredPurchase === true || row.procurementPreference === "purchase" || previous?.preferredPurchase === true,
          procurementChoice: text(row.procurementChoice || previous?.procurementChoice), requiredQuantity: quantity + (previous?.requiredQuantity || 0) });
      }
      if (demandRows !== null) {
        demandRows.forEach((row, index) => addRequirement({ ...row, quantity: row.eventQuantities?.[toEventId] }, `row-${index}`));
      } else {
        // Legacy view inputs may lack an analyzed row table. Read only actual
        // requested items, never mirror rows, reference tables, or old data.
        const destination = byEvent.get(toEventId) || {};
        list(destination.sections).forEach((section, sectionIndex) => list(section.items).forEach((raw, itemIndex) => {
          const line = Array.isArray(raw) ? { quantity: raw[0], description: raw[1] } : raw;
          if (line && typeof line === "object") addRequirement(line, `${toEventId}-${sectionIndex}-${itemIndex}`);
        }));
      }
      const items = [...requirements.values()].map(row => {
        // Consumables and unresolved identities cannot be fulfilled by a
        // reusable-unit transfer, even if their descriptions look alike.
        const incomingQuantity = row.warehouseInventoryId && row.itemType !== "consumible" && !row.pendingIdentification
          && !row.pendingClassification && !row.preferredPurchase && !row.procurementChoice
          ? Math.min(row.requiredQuantity, incoming.get(pairKey(toEventId, row.warehouseInventoryId)) || 0) : 0;
        const quantity = Math.max(0, Number((row.requiredQuantity - incomingQuantity).toPrecision(15)));
        return { ...row, incomingQuantity, quantity };
      }).filter(row => row.quantity > 0);
      const result = { items, requirements: [...requirements.values()], provisional: Boolean(hypotheticalCard) || provisionalDestinations.has(toEventId) };
      if (!hypotheticalCard) completionByDestination.set(toEventId, result);
      return result;
    }
    const shownDestinations = new Set();
    for (const card of cards) {
      const hypothetical = includeAlternatives && !card.selected;
      const completion = completionFor(card.toEventId, hypothetical ? card : null);
      card.additionalItems = completion.items;
      card.additionalIsProvisional = completion.provisional;
      card.additionalExplanation = completion.provisional ? "Adicional si se realiza el trasiego propuesto." : "";
      // In the interactive comparison, every pair must expose the shared
      // remaining balance and donor selector. Consolidated reports still
      // show that balance once per destination, without duplicating demand.
      card.showAdditionalItems = includeAlternatives || hypothetical || !shownDestinations.has(card.toEventId);
      if (!hypothetical) shownDestinations.add(card.toEventId);
    }
    const destinationCompletions = new Map();
    const acceptedCards = cards.filter(card => card.selected);
    function complementsFor(toEventId, actual, requirements, conditional = false, suppliedOptions) {
      const currentCandidates = new Map(list(plan.candidates).map(candidate => [text(candidate.id), candidate]));
      const selectedIds = new Set(selected.filter(route => !route.confirmed && !route.agendaDecision).map(route => text(route.id || route.transferId)).filter(Boolean));
      const pending = new Map(actual.items.map(item => [text(item.warehouseInventoryId), item]));
      const recommendations = suppliedOptions === undefined
        ? conditional ? plan.conditionalComplementRecommendations : plan.safeComplementRecommendations : suppliedOptions;
      const validOptions = [];
      for (const supplied of list(recommendations)) {
        const validStatus = conditional ? supplied?.validated === false && supplied.inventoryValidated === true && supplied.requiresTimeVerification === true
          : supplied?.validated === true && supplied.requiresTimeVerification !== true;
        if (!validStatus || text(supplied.toEventId) !== toEventId
          || !text(plan.snapshotId) || supplied.baselineSnapshotId !== plan.snapshotId
          || !text(plan.selectionSignature) || supplied.baseSelectionSignature !== plan.selectionSignature) continue;
        const source = text(supplied.fromEventId), phase = text(supplied.deliveryPhase) || "setup";
        const sourceCard = cards.find(card => card.fromEventId === source && card.toEventId === toEventId && (card.deliveryPhase || "setup") === phase);
        if (!sourceCard || sourceCard.needsVerification && !conditional) continue;
        const fullIds = list(supplied.selectedTransferIds).map(text), fullSet = new Set(fullIds);
        if (fullIds.length !== fullSet.size || [...selectedIds].some(id => !fullSet.has(id))) continue;
        const edits = new Map(list(supplied.transferEdits).map(edit => [text(edit.id), edit]));
        if (list(plan.transferEdits).some(edit => {
          const next = edits.get(text(edit.id));
          return !next || Number(next.quantity) < Number(edit.quantity) || text(next.note) !== text(edit.note);
        })) continue;
        if (selected.some(route => {
          if (route.confirmed || route.agendaDecision) return false;
          const candidate = currentCandidates.get(text(route.id || route.transferId));
          const quantity = positive(edits.get(text(route.id || route.transferId))?.quantity ?? candidate?.defaultQuantity ?? candidate?.quantity);
          return quantity + 1e-9 < positive(route.quantity);
        })) continue;
        const seenItems = new Set(), amounts = new Map(), items = []; let invalid = false;
        for (const item of list(supplied.items)) {
          const id = text(item.warehouseInventoryId), transferId = text(item.transferId), candidate = currentCandidates.get(transferId);
          const quantity = positive(item.quantity), totalQuantity = positive(item.totalQuantity), requirement = pending.get(id);
          const previouslySelected = selected.filter(route => !route.confirmed && text(route.id || route.transferId) === transferId)
            .reduce((sum, route) => sum + positive(route.quantity), 0);
          if (!candidate || candidate.requiresManualReview && !conditional || text(candidate.fromEventId) !== source || text(candidate.toEventId) !== toEventId
            || (text(candidate.deliveryPhase) || "setup") !== phase || text(candidate.warehouseInventoryId) !== id || !fullSet.has(transferId)
            || !requirement || requirement.pendingIdentification || requirement.pendingClassification || requirement.preferredPurchase || requirement.procurementChoice
            || !quantity || !totalQuantity || totalQuantity > positive(candidate.maxQuantity ?? candidate.quantity) + 1e-9
            || Math.abs(totalQuantity - previouslySelected - quantity) > 1e-9 || seenItems.has(transferId)) { invalid = true; break; }
          seenItems.add(transferId); amounts.set(id, (amounts.get(id) || 0) + quantity);
          if (amounts.get(id) > positive(requirement.quantity) + 1e-9) { invalid = true; break; }
          const finalQuantity = positive(edits.get(transferId)?.quantity ?? candidate.defaultQuantity ?? candidate.quantity);
          if (Math.abs(finalQuantity - totalQuantity) > 1e-9) { invalid = true; break; }
          items.push({ ...item, warehouseInventoryId: id, transferId, quantity, totalQuantity,
            description: text(requirement.description) || text(candidate.description) || id });
        }
        if (invalid || !items.length) continue;
        const increments = new Map(items.map(item => [item.transferId, item]));
        const additionalItems = new Map(increments);
        const projectedRoutes = acceptedCards.map(card => ({ ...card, usedItems: card.usedItems.map(item => {
          const increment = increments.get(text(item.transferId));
          if (!increment || card.fromEventId !== source || card.toEventId !== toEventId) return item;
          additionalItems.delete(text(item.transferId)); return { ...item, quantity: increment.totalQuantity };
        }) }));
        projectedRoutes.push({ ...sourceCard, selected: false, status: "proposed", usedItems: [...additionalItems.values()].map(item => ({ ...item, quantity: item.totalQuantity })) });
        const projected = destinationCompletion(requirements, projectedRoutes, { toEventId, provisional: true });
        const incrementalCoverage = Math.max(0, projected.coveredCoverage - actual.coveredCoverage);
        if (!(incrementalCoverage > 1e-12)) continue;
        const incrementalPercentage = Number((projected.coveredPercentage - actual.coveredPercentage).toFixed(1));
        validOptions.push({ ...supplied, candidateId: sourceCard.id, fromEventId: source, toEventId, deliveryPhase: phase, fromLabel: sourceCard.fromLabel,
          fromDayLabel: sourceCard.fromDayLabel, toLabel: sourceCard.toLabel, toDayLabel: sourceCard.toDayLabel,
          fromDate: sourceCard.fromDate, toDate: sourceCard.toDate,
          deliveryNeededAt: text(supplied.deliveryNeededAt || sourceCard.deliveryNeededAt), items,
          incrementalCoverage, incrementalPercentage,
          incrementalPercentageLabel: percentageLabel(incrementalPercentage, items.some(item => positive(item.quantity)), projected.isComplete && !actual.contributions.length),
          coveredPercentageBefore: actual.coveredPercentage, projectedCoveredPercentage: projected.coveredPercentage,
          projectedCoveredPercentageLabel: projected.coveredPercentageLabel,
          pendingPercentageAfter: projected.pendingPercentage, pendingPercentageAfterLabel: projected.pendingPercentageLabel,
          projectedIsComplete: projected.isComplete, projectedHasRemainingEquipment: projected.hasRemainingEquipment,
          projectedDestinationCompletion: projected, validated: !conditional, inventoryValidated: true,
          requiresTimeVerification: conditional, applied: false, provisional: true });
      }
      return validOptions;
    }
    for (const card of cards) {
      if (!destinationCompletions.has(card.toEventId)) {
        const requirements = completionFor(card.toEventId).requirements;
        const actual = destinationCompletion(requirements, acceptedCards, { toEventId: card.toEventId });
        actual.toEventId = card.toEventId;
        actual.potentialContributions = cards.filter(candidate => !candidate.selected && candidate.toEventId === card.toEventId).flatMap(candidate => {
          const hypothetical = destinationCompletion(requirements,
            acceptedCards.filter(route => route.fromEventId !== candidate.fromEventId).concat(candidate),
            { toEventId: card.toEventId, provisional: true });
          const contribution = hypothetical.contributions.find(origin => origin.fromEventId === candidate.fromEventId);
          return contribution ? [{ ...contribution, candidateId: candidate.id,
            deliveryPhase: candidate.deliveryPhase, deliveryNeededAt: candidate.deliveryNeededAt,
            requiresVerification: candidate.needsVerification || candidate.requiresDeliveryConfirmation,
            requiresDeliveryConfirmation: candidate.requiresDeliveryConfirmation,
            replacesOriginChoice: acceptedCards.some(route => route.fromEventId === candidate.fromEventId),
            validated: false, requiresInventoryValidation: true,
            projectedCoveredPercentage: hypothetical.coveredPercentage, projectedPendingPercentage: hypothetical.pendingPercentage,
            projectedCoveredPercentageLabel: hypothetical.coveredPercentageLabel, projectedPendingPercentageLabel: hypothetical.pendingPercentageLabel,
            projectedIsComplete: hypothetical.isComplete, projectedHasRemainingEquipment: hypothetical.hasRemainingEquipment,
            selected: false, provisional: true }] : [];
        });
        actual.safeComplementRecommendation = complementsFor(card.toEventId, actual, requirements)[0] || null;
        actual.conditionalComplementRecommendation = complementsFor(card.toEventId, actual, requirements, true)[0] || null;
        // Every option is independently simulated against the same accepted
        // arrivals. Listing another donor does not allocate it or combine
        // mutually exclusive proposals into invented complete coverage.
        const options = complementsFor(card.toEventId, actual, requirements, false,
          Array.isArray(plan.safeComplementOptions) ? plan.safeComplementOptions : plan.safeComplementRecommendations)
          .concat(complementsFor(card.toEventId, actual, requirements, true,
            Array.isArray(plan.conditionalComplementOptions) ? plan.conditionalComplementOptions : plan.conditionalComplementRecommendations))
          .sort((a, b) => b.incrementalCoverage - a.incrementalCoverage
            || Number(a.requiresTimeVerification) - Number(b.requiresTimeVerification)
            || a.fromDate.localeCompare(b.fromDate) || a.fromEventId.localeCompare(b.fromEventId));
        const seenOptions = new Set();
        actual.complementOptions = options.filter(option => {
          const key = JSON.stringify([option.fromEventId, option.toEventId, option.deliveryPhase]);
          if (seenOptions.has(key)) return false;
          seenOptions.add(key); return true;
        });
        destinationCompletions.set(card.toEventId, actual);
      }
      card.destinationCompletion = destinationCompletions.get(card.toEventId);
      if (!card.selected) card.projectedDestinationCompletion = destinationCompletion(completionFor(card.toEventId).requirements,
        acceptedCards.filter(route => route.fromEventId !== card.fromEventId).concat(card), { toEventId: card.toEventId, provisional: true });
      const equipmentCompletion = card.selected ? card.destinationCompletion : card.projectedDestinationCompletion;
      card.additionalEquipmentItems = equipmentCompletion.items.filter(item => positive(item.quantity)).map(item => ({ ...item, itemType: "equipo" }));
      card.additionalConsumableItems = completionFor(card.toEventId).items.filter(item => item.itemType === "consumible" && positive(item.quantity));
      const actual = card.destinationCompletion, safe = actual.safeComplementRecommendation, conditional = actual.conditionalComplementRecommendation;
      // The origin's affinity has a different denominator. Only additive
      // quantities covering this destination participate in this headline.
      const recommendedComplement = conditional && (!safe || conditional.incrementalCoverage > safe.incrementalCoverage + 1e-12) ? conditional : safe;
      const projected = recommendedComplement?.projectedDestinationCompletion || actual;
      const hasRemainingEquipment = actual.hasRemainingEquipment;
      const proposedComplete = projected.isComplete;
      const status = !hasRemainingEquipment && actual.applicable ? "selected_complete"
        : recommendedComplement ? `${recommendedComplement.requiresTimeVerification ? "conditional" : "safe"}_proposal_${proposedComplete ? "complete" : "partial"}` : "needs_review";
      card.headerCompletion = { applicable: actual.applicable, affinityLabel: card.percentageLabel,
        acceptedContributions: actual.contributions,
        currentCoveredPercentage: actual.coveredPercentage, currentCoveredPercentageLabel: actual.coveredPercentageLabel,
        currentPendingPercentage: actual.pendingPercentage, currentPendingPercentageLabel: actual.pendingPercentageLabel,
        recommendedComplement: recommendedComplement || null,
        proposedTotalPercentage: projected.coveredPercentage, proposedTotalPercentageLabel: projected.coveredPercentageLabel,
        proposedPendingPercentage: projected.pendingPercentage, proposedPendingPercentageLabel: projected.pendingPercentageLabel,
        status, requiresTimeVerification: Boolean(recommendedComplement?.requiresTimeVerification),
        requiresDeliveryConfirmation: Boolean(recommendedComplement?.requiresDeliveryConfirmation),
        hasRemainingEquipment, proposedComplete };
    }
    const pending = omitted || list(plan.invalidSelections).length || list(policy.ambiguousOrigins).length || bundles.some(bundle => bundle.status === "review")
      || list(plan.pending).length || !cards.length && events.length > 1;
    return { eventCount: byEvent.size, cards, destinationCompletions: [...destinationCompletions.values()], pendingMessage: pending ? cards.length
      ? "Hay otras rutas pendientes de verificar; no se incluyen como trasiegos." : "No hay un trasiego recomendado verificable. Revise horarios, traslado y coincidencias de equipo." : "" };
  }
  function summaryHeaders(input, suppliedEvents) {
    input ||= {};
    const plan = input.draftLogistics || input;
    const events = list(suppliedEvents || input.events || plan.events);
    const rows = [...list(input.rows), ...list(plan.rows)];
    const blockedReferences = new Set(rows.filter(row => row.itemType === "consumible" || row.consumable === true || row.pendingIdentification || row.pendingClassification
      || row.preferredPurchase || row.procurementChoice).map(row => text(row.warehouseInventoryId)).filter(Boolean));
    const invalidIds = new Set(list(plan.invalidSelections).map(entry => text(entry.id || entry.transferId)).filter(Boolean));
    const reusable = item => {
      const id = text(item.warehouseInventoryId || item.itemId);
      if (!id || !positive(item.quantity) || invalidIds.has(text(item.id || item.transferId))
        || item.itemType === "consumible" || item.consumable === true || item.pendingIdentification || item.pendingClassification
        || item.valid === false || item.status === "cancelled") return false;
      return !blockedReferences.has(id);
    };
    const validatedRoutes = routes => list(routes).map(route => Array.isArray(route.items)
      ? { ...route, items: route.items.filter(item => reusable({ ...route, ...item })) } : route)
      .filter(route => route.status !== "cancelled" && !invalidIds.has(text(route.id || route.transferId))
        && (Array.isArray(route.items) ? route.items.length > 0 : reusable(route)));
    // A recommendation is deliberately insufficient to mark the summary.
    // Only quantities accepted by the current plan (or confirmed in its agenda)
    // are read; the same calendar/feasibility guards as the report apply again.
    const selectedPlan = { ...plan, routeBundles: [], selectedTransfers: validatedRoutes(plan.selectedTransfers), actualTransfers: validatedRoutes(plan.actualTransfers) };
    const cards = build({ ...input, events, transferRoutes: undefined, draftLogistics: selectedPlan }, events).cards
      .filter(card => ["selected", "confirmed"].includes(card.status) && card.usedItems.length);
    return events.map(event => {
      const eventId = text(event.id), eventDay = localDate(event.startAt || event.date);
      const setupDay = event.setupApplies === false ? "" : localDate(event.setupAt || event.setupDate);
      const setupBeforeEvent = Boolean(eventDay && setupDay && setupDay < eventDay);
      const transfers = [], seen = new Set();
      for (const card of cards) {
        if (card.fromEventId !== eventId && card.toEventId !== eventId) continue;
        const outgoing = card.fromEventId === eventId;
        const otherEventId = outgoing ? card.toEventId : card.fromEventId;
        const key = `${outgoing ? "out" : "in"}:${otherEventId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const operationalDay = outgoing ? card.toDate : card.fromDate;
        const other = events.find(entry => text(entry.id) === otherEventId) || {};
        const otherName = text(other.place || other.client || other.name || otherEventId);
        const complement = outgoing && card.deliveryPhase === "event";
        const montage = outgoing && !complement && other.setupApplies !== false && Boolean(other.setupAt);
        const shortDay = date => date ? `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}` : "Fecha pendiente";
        transfers.push({ direction: outgoing ? "outgoing" : "incoming", otherEventId, operationalDay, deliveryPhase: card.deliveryPhase,
          displayLabel: `${outgoing ? "Trasega a" : "Recibe trasiego de"} ${complement ? "Complemento antes del evento · " : montage ? "Montaje · " : ""}${otherName} · ${shortDay(operationalDay)}`,
          label: `${outgoing ? "Trasega a" : "Recibe trasiego de"} ${outgoing ? card.toLabel : card.fromLabel} · ${dayLabel(operationalDay)}` });
      }
      return { eventId, eventDay, setupDay, setupLabel: setupBeforeEvent ? `Montaje: ${dayLabel(setupDay)}` : "",
        setupSummary: setupBeforeEvent ? `Equipo desde montaje ${setupDay.slice(8, 10)}/${setupDay.slice(5, 7)}/${setupDay.slice(0, 4)} · Evento ${eventDay.slice(8, 10)}/${eventDay.slice(5, 7)}/${eventDay.slice(0, 4)}` : "",
        setupNotice: setupBeforeEvent ? `Este evento se celebra el ${dayLabel(eventDay)}, pero necesita el equipo desde el ${dayLabel(setupDay)} por montaje.` : "", transfers };
    });
  }
  return Object.freeze({ build, summaryHeaders, remainingSourceItems, destinationCompletion });
});
