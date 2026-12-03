"use strict";

// The browser already owns the original event documents and requests exports
// separately. Keep those originals in the plan, but do not send each physical
// allocation, reservation and candidate again inside every summary row and
// again in both rental aliases. This is a transport projection only: the full
// calculation and native export models retain all of their source data.
const rowDetails = new Set(["events", "reservations", "transfers", "confirmedTransfers", "planning", "candidates", "identityIssues"]);
function projectRow(row) {
  return Object.fromEntries(Object.entries(row).filter(([name]) => !rowDetails.has(name)));
}

function createEquipmentPlanResponse(plan) {
  const projected = { ...plan, rows: plan.rows.map(projectRow) };
  const byId = new Map(projected.rows.map(row => [row.id, row]));
  const projectList = rows => rows.map(row => byId.get(row.id) || projectRow(row));
  projected.rental = projectList(plan.rental);
  projected.rent = projectList(plan.rent);
  projected.purchase = projectList(plan.purchase);
  // Only diagnostic allocation copies live here. The validated candidate list,
  // snapshot ID and selected quantities remain unchanged at the top level.
  delete projected.baseline;
  return projected;
}

module.exports = { createEquipmentPlanResponse };
