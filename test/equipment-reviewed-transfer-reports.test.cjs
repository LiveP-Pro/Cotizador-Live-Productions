"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const Reporting = require("../equipment-reporting.cjs"), Presentation = require("../equipment-transfer-presentation.js");

// All events, stock and source cells in this test are new synthetic fixtures.
function fixture() {
  const events = ["uno", "dos", "tres", "cuatro"].map((id, index) => {
    const day = index % 2 === 0 ? 3 : 4, reference = index < 2 ? "audio" : "luces";
    return { id, name: `Evento ${id}`, place: `Sede ${id}`, date: `2026-12-0${day}`,
      setupApplies: true, setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`,
      endAt: `2026-12-0${day}T20:00`, equipmentInAt: "2026-12-06T12:00",
      sections: [{ title: "Prueba", items: [{ warehouseInventoryId: reference, description: `Unidad ${reference}`, quantity: 2 }] }] };
  });
  const inventory = { savedAt: "synthetic-current", state: { items: ["audio", "luces"].map(id => ({ id, name: `Unidad ${id}`, quantity: 2, itemType: "equipo" })), movements: [] } };
  const routeEstimates = events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  return { payload: { events, routeEstimates }, inventory, options: { now: Date.parse("2026-12-01T12:00Z") } };
}
test("los reportes conservan descartes de la vista sin alterar renta ni perder recomendaciones de orígenes nuevos", async () => {
  const { payload, inventory, options } = fixture();
  const proposed = Reporting.createEquipmentPlanningReportModel(payload, inventory, options);
  const route = proposed.draftLogistics.candidates.find(route => route.fromEventId === "uno" && route.toEventId === "dos");
  const selected = { ...payload, selectedTransferIds: [route.id] };
  const ordinary = Reporting.createEquipmentPlanningReportModel(selected, inventory, options);
  assert.equal(Presentation.build(ordinary).cards.length, 2);
  const original = JSON.stringify({ payload, inventory });
  const reviewed = Reporting.createEquipmentPlanningReportModel({ ...selected, reviewedOriginEventIds: ["tres", "tres", "fuera-del-reporte"] }, inventory, options);
  assert.deepEqual(reviewed.draftLogistics.reviewedOriginEventIds, ["tres"]);
  assert.deepEqual(Presentation.build(reviewed).cards.map(card => [card.fromEventId, card.toEventId]), [["uno", "dos"]]);
  assert.deepEqual(reviewed.rows, ordinary.rows);
  assert.deepEqual(reviewed.rental, ordinary.rental);
  assert.deepEqual(reviewed.purchase, ordinary.purchase);
  assert.deepEqual(reviewed.draftLogistics.selectedTransfers, ordinary.draftLogistics.selectedTransfers);
  assert.equal(reviewed.draftLogistics.snapshotId, ordinary.draftLogistics.snapshotId);
  const markup = Reporting.renderEquipmentPlanningReportHtml(reviewed, "transfer");
  assert.equal((markup.match(/class="transfer-card"/g) || []).length, 1);
  const book = await Reporting.createEquipmentMasterWorkbook(reviewed);
  const manifest = book.getWorksheet("Preparar camión");
  assert.ok(manifest, "el manifiesto del máster sigue disponible");
  const values = []; manifest.eachRow(row => values.push(row.values.slice(1)));
  assert.ok(!values.some(row => row[0] === "Sede tres" && row[1] === "Sede cuatro"));
  assert.equal(JSON.stringify({ payload, inventory }), original);
});
test("los descartes nunca ocultan trasiegos ya elegidos ni aceptan una estructura de control libre", () => {
  const { payload, inventory, options } = fixture();
  const initial = Reporting.createEquipmentReportModel(payload, inventory, options);
  const selectedTransferIds = initial.draftLogistics.candidates.filter(route => route.status === "ready").map(route => route.id);
  const selected = Reporting.createEquipmentReportModel({ ...payload, selectedTransferIds, reviewedOriginEventIds: payload.events.map(event => event.id) }, inventory, options);
  assert.equal(Presentation.build(selected).cards.length, 2);
  for (const invalid of [null, {}, "uno", [1], [""], ["a".repeat(241)], Array(10001).fill("uno")]) {
    assert.throws(() => Reporting.createEquipmentReportModel({ ...payload, reviewedOriginEventIds: invalid }, inventory, options), /eventos revisados/);
  }
});
