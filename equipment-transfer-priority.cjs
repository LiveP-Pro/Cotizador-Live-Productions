"use strict";

// Compare concrete, fixed-custody scenarios. Quantities of different references
// are never added together as money, and an affinity percentage is not savings.
const list = value => Array.isArray(value) ? value : [];
const eps = 1e-9;
const key = route => JSON.stringify([route.fromEventId, route.toEventId, route.deliveryPhase || "setup"]);
const reusable = row => row.warehouseInventoryId && row.itemType !== "consumible" && !row.procurementChoice
  && !row.preferredPurchase && !row.pendingIdentification && !row.pendingClassification && !row.hardBlocked;
const shortage = row => Math.max(0, Number(row.required) - Number(row.capacity));
function dominates(a, b) {
  const ids = new Set([...a.keys(), ...b.keys()]); let strict = false;
  for (const id of ids) {
    const x = a.get(id) || 0, y = b.get(id) || 0;
    if (x < y - eps) return false;
    if (x > y + eps) strict = true;
  }
  return strict;
}
function compare(a, b) {
  const aSaves = a.benefitVector.size > 0, bSaves = b.benefitVector.size > 0;
  if (aSaves !== bSaves) return aSaves ? -1 : 1;
  // Incomparable rental references have no defensible monetary ranking without
  // current prices. Prefer useful destination coverage, then a concentrated
  // arrival and verified travel, without claiming a cheapest global solution.
  if (Math.abs(a.coverage - b.coverage) > eps) return b.coverage - a.coverage;
  if (Math.abs(a.sourceReuse - b.sourceReuse) > eps) return b.sourceReuse - a.sourceReuse;
  if (a.existingDestination !== b.existingDestination) return b.existingDestination - a.existingDestination;
  if (Math.abs(a.travelMinutes - b.travelMinutes) > eps) return a.travelMinutes - b.travelMinutes;
  return 0;
}

function evaluate({ events, rows, candidates, bundles, selected, actualTransfers, scenario, calculate }) {
  const version = "rental-impact-v1", eligibleRows = rows.filter(reusable);
  const rowsByReference = new Map(eligibleRows.map(row => [row.warehouseInventoryId, row]));
  const fixed = [...list(actualTransfers).filter(route => route.status !== "cancelled").flatMap(route => list(route.items).map(item => ({ ...route, ...item }))), ...selected];
  const fixedOrigins = new Set(fixed.filter(route => route.quantity > eps).map(route => route.fromEventId));
  const candidatesByPair = new Map();
  for (const candidate of candidates) if (!candidate.requiresDeliveryConfirmation) {
    const pair = key(candidate);
    if (!candidatesByPair.has(pair)) candidatesByPair.set(pair, []);
    candidatesByPair.get(pair).push(candidate);
  }
  const groups = bundles.filter(bundle => !fixedOrigins.has(bundle.fromEventId) && ["ready", "review"].includes(bundle.status))
    .map(bundle => ({ bundle, candidates: candidatesByPair.get(key(bundle)) || [] }))
    .filter(group => group.candidates.length).sort((a, b) => key(a.bundle).localeCompare(key(b.bundle)));
  const outcomes = new Map(), primaryDestinations = [];
  // A bounded number of full ledger calculations prevents a large book from
  // causing an unbounded request. An incompletely compared origin receives no
  // automatic choice; every alternative remains available for explicit review.
  const budget = 256; let simulations = 0;
  function inspect(group, accepted, currentScenario) {
    const currentById = new Map(currentScenario.rows.map(row => [row.id, row]));
    const outgoingByReference = new Map(), incomingByReference = new Map();
    for (const route of [...fixed, ...accepted]) {
      const outgoingKey = JSON.stringify([route.fromEventId, route.warehouseInventoryId]);
      const incomingKey = JSON.stringify([route.toEventId, route.warehouseInventoryId]);
      outgoingByReference.set(outgoingKey, (outgoingByReference.get(outgoingKey) || 0) + Number(route.quantity));
      incomingByReference.set(incomingKey, (incomingByReference.get(incomingKey) || 0) + Number(route.quantity));
    }
    let additions = group.candidates.flatMap(route => {
      const row = rowsByReference.get(route.warehouseInventoryId); if (!row) return [];
      const outgoing = outgoingByReference.get(JSON.stringify([route.fromEventId, route.warehouseInventoryId])) || 0;
      const incoming = incomingByReference.get(JSON.stringify([route.toEventId, route.warehouseInventoryId])) || 0;
      const quantity = Math.max(0, Math.min(Number(route.maxQuantity ?? route.quantity) || 0,
        Math.min(Number(row.capacity) || 0, Number(row.eventQuantities?.[route.fromEventId]) || 0) - outgoing,
        (Number(row.eventQuantities?.[route.toEventId]) || 0) - incoming));
      return quantity > eps ? [{ ...route, quantity }] : [];
    });
    let verified;
    for (let pass = 0; additions.length && pass < 3; pass += 1) {
      if (simulations >= budget) return { deferred: true };
      simulations += 1;
      try { verified = calculate([...selected, ...accepted, ...additions]); } catch (_) { return { evaluated: true, valid: false }; }
      const blocked = new Set(); let globalFailure = false;
      for (const failure of list(verified.invalidTransfers)) {
        const proposed = additions.find(route => route.id === failure.id);
        if (proposed) blocked.add(proposed.warehouseInventoryId); else globalFailure = true;
      }
      for (const row of verified.rows) {
        const before = currentById.get(row.id);
        if (!before || !reusable(row)) continue;
        if (shortage(row) > shortage(before) + eps || row.planning?.physicalConflict
          || row.planning?.mandatoryShortage > eps || row.planning?.optimal === false) {
          if (additions.some(route => route.warehouseInventoryId === row.warehouseInventoryId)) blocked.add(row.warehouseInventoryId);
          else globalFailure = true;
        }
      }
      if (globalFailure) return { evaluated: true, valid: false };
      if (!blocked.size) break;
      additions = additions.filter(route => !blocked.has(route.warehouseInventoryId)); verified = null;
    }
    if (!additions.length || !verified) return { evaluated: true, valid: false };
    const rentalReductionByReference = [];
    for (const row of verified.rows.filter(reusable)) {
      const before = currentById.get(row.id); if (!before) continue;
      const reduction = Math.max(0, shortage(before) - shortage(row));
      if (reduction > eps) rentalReductionByReference.push({ warehouseInventoryId: row.warehouseInventoryId,
        before: shortage(before), after: shortage(row), reduction });
    }
    const requirements = eligibleRows.filter(row => Number(row.eventQuantities?.[group.bundle.toEventId]) > eps);
    const coverage = requirements.reduce((sum, row) => sum + additions.filter(route => route.warehouseInventoryId === row.warehouseInventoryId)
      .reduce((amount, route) => amount + route.quantity, 0) / Number(row.eventQuantities[group.bundle.toEventId]) / requirements.length, 0);
    const sourceRequirements = eligibleRows.filter(row => Number(row.eventQuantities?.[group.bundle.fromEventId]) > eps);
    const sourceReuse = sourceRequirements.reduce((sum, row) => sum + additions.filter(route => route.warehouseInventoryId === row.warehouseInventoryId)
      .reduce((amount, route) => amount + route.quantity, 0) / Number(row.eventQuantities[group.bundle.fromEventId]) / sourceRequirements.length, 0);
    return { evaluated: true, valid: true, additions, verified, rentalReductionByReference,
      benefitVector: new Map(rentalReductionByReference.map(entry => [entry.warehouseInventoryId, entry.reduction])), coverage, sourceReuse,
      existingDestination: Number([...fixed, ...accepted].some(route => route.toEventId === group.bundle.toEventId)),
      travelMinutes: Math.max(0, Number(group.bundle.timing?.requiredMinutes) || 0),
      requiresTimeVerification: group.candidates.some(route => route.requiresManualReview) };
  }
  for (const group of groups) outcomes.set(key(group.bundle), inspect(group, [], scenario));
  const incompleteOrigins = new Set(groups.filter(group => outcomes.get(key(group.bundle))?.deferred).map(group => group.bundle.fromEventId));
  const comparisonFamilies = new Map();
  for (const group of groups) {
    const result = outcomes.get(key(group.bundle)); if (!result?.valid) continue;
    const family = JSON.stringify([group.bundle.fromEventId, result.requiresTimeVerification]);
    if (!comparisonFamilies.has(family)) comparisonFamilies.set(family, []);
    comparisonFamilies.get(family).push(group);
  }
  // A partial order must not be put directly in Array.sort: combining vector
  // dominance with a scalar tie-break can create comparator cycles. Peel its
  // Pareto layers first, then sort each layer by the declared tie-breaks.
  for (const family of comparisonFamilies.values()) {
    let remaining = [...family], layer = 0;
    while (remaining.length) {
      const frontier = remaining.filter(group => !remaining.some(other => other !== group
        && dominates(outcomes.get(key(other.bundle)).benefitVector, outcomes.get(key(group.bundle)).benefitVector)));
      for (const group of frontier) outcomes.get(key(group.bundle)).rentalPriorityLayer = layer;
      const removed = new Set(frontier); remaining = remaining.filter(group => !removed.has(group)); layer += 1;
    }
  }
  const ranked = groups.filter(group => outcomes.get(key(group.bundle))?.valid && !incompleteOrigins.has(group.bundle.fromEventId))
    .sort((a, b) => Number(outcomes.get(key(a.bundle)).requiresTimeVerification) - Number(outcomes.get(key(b.bundle)).requiresTimeVerification)
      || outcomes.get(key(a.bundle)).rentalPriorityLayer - outcomes.get(key(b.bundle)).rentalPriorityLayer
      || compare(outcomes.get(key(a.bundle)), outcomes.get(key(b.bundle))) || key(a.bundle).localeCompare(key(b.bundle)));
  const rankedByOrigin = new Map();
  for (const group of ranked) {
    if (!rankedByOrigin.has(group.bundle.fromEventId)) rankedByOrigin.set(group.bundle.fromEventId, []);
    rankedByOrigin.get(group.bundle.fromEventId).push(group);
  }
  let provisional = [], provisionalScenario = scenario;
  for (const [origin, alternatives] of rankedByOrigin) {
    const best = alternatives[0], result = outcomes.get(key(best.bundle));
    const equal = alternatives[1] && outcomes.get(key(alternatives[1].bundle));
    if (equal && result.requiresTimeVerification === equal.requiresTimeVerification && result.rentalPriorityLayer === equal.rentalPriorityLayer && compare(result, equal) === 0) continue;
    const checked = provisional.length ? inspect(best, provisional, provisionalScenario) : result;
    if (checked.deferred) incompleteOrigins.add(origin);
    if (!checked.valid) continue;
    const decision = { fromEventId: origin, toEventId: best.bundle.toEventId, deliveryPhase: best.bundle.deliveryPhase || "setup",
      requiresTimeVerification: checked.requiresTimeVerification, rentalReductionByReference: checked.rentalReductionByReference,
      incrementalCoverage: checked.coverage, transferIds: checked.additions.map(route => route.id) };
    primaryDestinations.push(decision);
    if (!checked.requiresTimeVerification) { provisional.push(...checked.additions); provisionalScenario = checked.verified; }
    outcomes.set(key(best.bundle), checked);
  }
  for (const bundle of bundles) {
    const result = outcomes.get(key(bundle)), decision = primaryDestinations.find(entry => key(entry) === key(bundle));
    const rank = rankedByOrigin.get(bundle.fromEventId)?.findIndex(group => key(group.bundle) === key(bundle));
    bundle.recommendationBasis = { version, evaluated: Boolean(result?.evaluated), primary: Boolean(decision),
      rank: rank === undefined || rank < 0 ? null : rank + 1, requiresTimeVerification: result?.requiresTimeVerification ?? bundle.status !== "ready",
      incrementalCoverage: result?.coverage || 0, reason: fixedOrigins.has(bundle.fromEventId) ? "Se conserva el destino elegido; no se sustituyó ninguna asignación."
        : incompleteOrigins.has(bundle.fromEventId) ? "Comparación pendiente de completar; elija y verifique una alternativa sin asignación automática."
          : result?.valid ? "Comparación del faltante real por referencia en el plan semanal; después cobertura útil y traslado. No estima ahorro monetario ni garantiza un óptimo global."
            : "No se propone automáticamente una ruta sin validación física completa." };
    bundle.rentalBenefitByReference = result?.rentalReductionByReference || [];
    bundle.recommended = Boolean(decision && !decision.requiresTimeVerification && bundle.status === "ready");
    if (decision) {
      bundle.recommendedTransferIds = decision.transferIds;
      for (const route of result.additions) {
        const candidate = candidates.find(entry => entry.id === route.id);
        if (candidate) { candidate.recommendedQuantity = route.quantity; candidate.defaultQuantity = route.quantity;
          if (!candidate.requested && !candidate.selected) candidate.requestedQuantity = route.quantity; }
        const common = list(bundle.commonItems).find(entry => entry.warehouseInventoryId === route.warehouseInventoryId);
        if (common) common.ownTransferQuantity = route.quantity;
      }
    }
  }
  return { version, evaluated: true, complete: !incompleteOrigins.size, primaryDestinations, simulations, simulationBudget: budget,
    deferredOrigins: [...incompleteOrigins].sort(), objective: "Menor faltante real de renta por referencia; después cobertura útil, concentración y traslado verificado.",
    optimal: false, productionMutations: 0 };
}
module.exports = { evaluate };
