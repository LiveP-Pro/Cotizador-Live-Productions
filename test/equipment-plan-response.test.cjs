"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Reporting = require("../equipment-reporting.cjs");
const Presentation = require("../equipment-transfer-presentation.js");
const { createEquipmentPlanResponse } = require("../equipment-plan-response.cjs");

// New synthetic source data only: six charts, 681 equipment lines and their
// informative cells. It resembles a multi-day import, without a real catalog.
function fixture() {
  const stock = Array.from({ length: 114 }, (_, i) => ({ id: `response-unit-${i}`, name: `Unidad de transporte ${i}`,
    category: "Prueba", quantity: i % 5 + 1, itemType: i === 113 ? "consumible" : "equipo" }));
  const events = [5, 6, 6, 7, 7, 7].map((day, index) => {
    const sourceCells = stock.slice(0, index === 5 ? 111 : 114).map((item, i) => ({
      sheet: `Cuadro ${index}`, ref: `Cuadro${index}!B${i + 5}`, row: i + 5, column: 2, value: item.name,
      formattedValue: item.name, notes: i === 0 ? ["Celda informativa con cantidad 0"] : []
    }));
    const items = sourceCells.map((cell, i) => ({ id: `response-line-${index}-${i}`, description: stock[i].name,
      warehouseInventoryId: stock[i].id, quantity: i === 0 ? 0 : (i + index) % 4 + 1, sourceCells: [cell] }));
    return { id: `response-event-${index}`, status: "draft", name: `Evento de prueba ${index}`, place: "Sede de prueba",
      date: `2026-12-0${day}`, setupApplies: true, setupAt: `2026-12-0${index === 4 ? 6 : day}T08:00`,
      startAt: `2026-12-0${day}T18:00`, endAt: `2026-12-0${day}T23:00`, teardownAt: `2026-12-0${day}T23:30`,
      equipmentInAt: `2026-12-0${day + 2}T06:00`, sourceCells,
      sections: [{ id: `response-section-${index}`, title: "Prueba", items,
        rows: items.map((item, i) => ({ type: "item", sourceItemIndex: i, quantity: item.quantity, description: item.description, cells: item.sourceCells })) }],
      sourceImport: { sheet: `Cuadro ${index}`, block: index, fileName: "Escala sintética.xlsx", sha256: "b".repeat(64), sourceCells,
        metadata: { place: "Sede de prueba", client: `Cliente de prueba ${index}`, parsedDate: `2026-12-0${day}` },
        schedule: { setupAt: `2026-12-0${day}T08:00` } } };
  });
  return { payload: { mode: "plan", format: "json", events, routeEstimates: [{ fromPlace: "Sede de prueba", toPlace: "Sede de prueba", travelMinutes: 0, handlingMinutes: 30 }] },
    inventory: { savedAt: "2026-12-03T12:00:00Z", state: { items: stock, movements: [] } } };
}

function rowDecisions(rows) {
  return rows.map(row => ({ id: row.id, quantity: row.quantity, demand: row.demand, eventQuantities: row.eventQuantities,
    capacity: row.capacity, available: row.available, required: row.required, baselineRequired: row.baselineRequired,
    shortage: row.shortage, reusedUnits: row.reusedUnits, rental: row.rental, purchase: row.purchase, action: row.action,
    pendingIdentification: row.pendingIdentification, pendingClassification: row.pendingClassification, pending: row.pending,
    selectedTransferIds: row.selectedTransferIds }));
}

test("el plan JSON de 681 líneas reduce copias de cálculo y conserva origen, decisiones y recomendaciones", () => {
  const { payload, inventory } = fixture();
  const model = Reporting.createEquipmentReportModel(payload, inventory);
  assert.equal(model.counts.equipmentRows, 681);
  assert.equal(model.counts.zeroQuantityRows, 6);
  const sourceBefore = JSON.stringify({ payload, inventory, model });
  const full = model.draftLogistics, projected = createEquipmentPlanResponse(full);
  const wire = JSON.parse(JSON.stringify(projected));

  assert.deepEqual(wire.events, full.events, "Every original source cell and note remains available");
  assert.deepEqual(rowDecisions(wire.rows), rowDecisions(full.rows));
  assert.deepEqual(rowDecisions(wire.rental), rowDecisions(full.rental));
  assert.deepEqual(rowDecisions(wire.rent), rowDecisions(full.rent));
  assert.deepEqual(rowDecisions(wire.purchase), rowDecisions(full.purchase));
  for (const name of ["candidates", "selectedTransfers", "selectedTransferIds", "actualTransfers", "invalidSelections", "snapshotId", "routeBundles", "routePolicy", "pending"]) {
    assert.deepEqual(wire[name], JSON.parse(JSON.stringify(full[name])), name);
  }
  assert.deepEqual(Presentation.build(wire), Presentation.build(full));
  assert.equal(JSON.stringify({ payload, inventory, model }), sourceBefore, "Projection never modifies the full report model or current stock");
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) < Buffer.byteLength(JSON.stringify(full)) * 0.45,
    "The transport no longer repeats each full allocation in rows and both rental aliases");
});

test("la proyección de una selección conserva renta, compra y snapshot sin cambiar las exportaciones nativas", () => {
  const { payload, inventory } = fixture();
  const initial = Reporting.createEquipmentReportModel(payload, inventory);
  const selectedTransferIds = [...new Set(initial.draftLogistics.routeBundles.filter(bundle => bundle.recommended && bundle.status === "ready")
    .flatMap(bundle => bundle.recommendedTransferIds))];
  assert.ok(selectedTransferIds.length > 0);
  const model = Reporting.createEquipmentReportModel({ ...payload, selectedTransferIds }, inventory);
  const htmlBefore = Reporting.renderEquipmentReportHtml(model, "summary");
  const full = model.draftLogistics;
  const projected = JSON.parse(JSON.stringify(createEquipmentPlanResponse(full)));
  assert.deepEqual(Presentation.build(projected), Presentation.build(full));
  assert.deepEqual(projected.selectedTransfers, full.selectedTransfers);
  assert.deepEqual(rowDecisions(projected.rows), rowDecisions(full.rows));
  assert.equal(projected.snapshotId, full.snapshotId);
  assert.equal(Reporting.renderEquipmentReportHtml(model, "summary"), htmlBefore);
  assert.equal(model.counts.equipmentRows, 681);
  assert.equal(model.events.length, 6);
  assert.equal(model.productionMutations, 0);
});
