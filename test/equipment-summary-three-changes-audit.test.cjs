"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const Reporting = require("../equipment-reporting.cjs");
const Presentation = require("../equipment-transfer-presentation.js");

// Fresh synthetic inputs. These labels, dates, stock and cells do not come
// from a production workbook, cached inventory, account or previous session.
const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
function fixture() {
  const inventory = { savedAt: "2026-12-03T15:00:00Z", state: { datasetId: "audit-three-new-summary-rules", movements: [], items: [
    { id: "audit-reusable", name: "Consola de auditoría <actual>", category: "Audio sintético", itemType: "equipo", quantity: 3 },
    { id: "audit-supply", name: "Insumo de auditoría nuevo", category: "Consumibles sintéticos", itemType: "consumible", quantity: 3 },
    { id: "audit-zero", name: "Referencia cero de auditoría", category: "Audio sintético", itemType: "equipo", quantity: 0 }
  ] } };
  const event = (id, day, quantity = 3, extra = {}) => {
    const cells = [{ ref: `${id}!A1`, sheet: id, address: "A1", value: quantity }, { ref: `${id}!B1`, sheet: id, address: "B1", value: inventory.state.items[0].name },
      { ref: `${id}!A2`, sheet: id, address: "A2", value: 0 }, { ref: `${id}!B2`, sheet: id, address: "B2", value: inventory.state.items[2].name }];
    const items = [{ quantity, description: inventory.state.items[0].name, warehouseInventoryId: "audit-reusable", sourceRefs: cells.slice(0, 2).map(cell => cell.ref) },
      { quantity: 0, description: inventory.state.items[2].name, warehouseInventoryId: "audit-zero", sourceRefs: cells.slice(2).map(cell => cell.ref) }];
    return { id, status: "draft", name: `Evento auditado ${id}`, client: `Cliente auditado ${id}`, place: `Sede auditada ${id}`, type: "Ejercicio sintético", date: at(day, 12).slice(0, 10), setupApplies: true,
      setupAt: at(day, 8), startAt: at(day, 12), endAt: at(day, 18), equipmentInAt: at(day, 22), sourceCells: cells,
      sections: [{ title: "Categoría original de auditoría", notes: ["Nota original que no cambia"], items, rows: [
        { type: "header", description: "Encabezado original de auditoría" },
        ...items.map((item, index) => ({ type: "item", ...item, sourceItemIndex: index, cells: cells.slice(index * 2, index * 2 + 2) }))
      ] }], ...extra };
  };
  return { inventory, event };
}
const estimates = events => events.flatMap(from => events.filter(to => from.id !== to.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
const report = (events, inventory, extra = {}, options = {}) => Reporting.createEquipmentReportModel({ events, routeEstimates: estimates(events), ...extra }, inventory, { now: Date.parse("2026-12-03T12:00:00Z"), ...options });
const gear = model => model.rows.find(row => row.warehouseInventoryId === "audit-reusable");
const headers = model => {
  assert.equal(typeof Presentation.summaryHeaders, "function", "web, PDF y máster necesitan el mismo encabezado validado");
  return Presentation.summaryHeaders(model);
};

test("auditoría: día 1 y día 3 conservan el total solicitado, pero no suman renta si hubo regreso y preparación", () => {
  const { inventory, event } = fixture(), events = [event("uno", 4), event("tres", 6)];
  const original = JSON.stringify({ events, inventory }), model = report(events, inventory), row = gear(model);
  assert.equal(row.demand, 6); assert.equal(row.required, 3); assert.equal(row.rental, 0); assert.equal(row.shortage, 0);
  assert.equal(model.rental.length, 0); assert.equal(model.draftLogistics.candidates.length, 0, "reutilizar por bodega no inventa un trasiego día 1 → día 3");
  assert.equal(model.counts.events, 2); assert.equal(model.counts.zeroQuantityRows, 2); assert.equal(model.sourceCells.length, 8);
  assert.equal(JSON.stringify({ events, inventory }), original);
});

test("auditoría: el montaje del día 2 ocupa el equipo de un evento del día 3 sin duplicar el evento", () => {
  const { inventory, event } = fixture(), events = [event("origen", 4, 3, { equipmentInAt: at(7, 22) }), event("montaje", 6, 3, { setupAt: at(5, 8) })];
  const model = report(events, inventory), row = gear(model), unchosen = headers(model);
  assert.equal(row.demand, 6); assert.equal(row.required, 6); assert.equal(row.rental, 3);
  const mounted = unchosen.find(header => header.eventId === "montaje");
  assert.equal(mounted.eventDay, "2026-12-06"); assert.equal(mounted.setupDay, "2026-12-05");
  assert.match(mounted.setupNotice, /montaje/i); assert.match(mounted.setupNotice, /05\/12\/2026|2026-12-05/);
  assert.equal(unchosen.flatMap(header => header.transfers).length, 0, "las recomendaciones no se marcan como trasiegos aplicados");
  const proposal = model.draftLogistics.candidates.find(route => route.fromEventId === "origen" && route.toEventId === "montaje");
  assert.ok(proposal); assert.equal(proposal.status, "ready");
  const applied = report(events, inventory, { selectedTransferIds: [proposal.id] }), relations = headers(applied);
  assert.equal(gear(applied).required, 3); assert.equal(gear(applied).rental, 0);
  assert.equal(applied.events.length, 2); assert.equal(gear(applied).demand, 6);
  assert.deepEqual(relations.find(header => header.eventId === "origen").transfers.map(link => [link.direction, link.otherEventId]), [["outgoing", "montaje"]]);
  assert.deepEqual(relations.find(header => header.eventId === "montaje").transfers.map(link => [link.direction, link.otherEventId]), [["incoming", "origen"]]);
});

test("auditoría: la renta simultánea y el margen de preparación son independientes de sumar días", () => {
  const { inventory, event } = fixture();
  const events = [event("libera", 4), event("prepara", 5, 3, { setupAt: at(5, 0), startAt: at(5, 8) })];
  assert.equal(gear(report(events, inventory)).rental, 0, "dos horas completas desde regreso sí permiten preparar");
  events[0].equipmentInAt = at(4, 23);
  assert.equal(gear(report(events, inventory)).rental, 3, "una hora no basta para volver a preparar el mismo equipo");
  const simultaneous = [event("celebracion", 5, 3), event("montaje-futuro", 6, 2, { setupAt: at(5, 8) })];
  const row = gear(report(simultaneous, inventory));
  assert.equal(row.required, 5); assert.equal(row.rental, 2); assert.equal(row.demand, 5);
});

test("auditoría: una salida física no devuelta no queda disponible por vencer la fecha prevista", () => {
  const { inventory, event } = fixture();
  const previous = event("custodia", 4, 3, { warehouseDispatchId: "audit-current-dispatch" });
  inventory.state.movements.push({ id: "audit-current-exit", type: "salida", itemId: "audit-reusable", quantity: 3, sourceDocumentId: previous.warehouseDispatchId, sourceEventId: previous.id, dateTime: previous.setupAt });
  const model = report([previous, event("posterior", 6)], inventory, {}, { now: Date.parse("2026-12-06T15:00:00Z") });
  assert.ok(gear(model).rental > 0 || gear(model).shortage === null, "no se inventa disponibilidad con un retorno físico pendiente");
  assert.equal(model.draftLogistics.selectedTransfers.length, 0);
});

test("auditoría: consumibles se acumulan entre días 1 y 3 y una antigua elección de renta nunca genera renta", () => {
  const { inventory, event } = fixture(), events = [event("consume-uno", 4, 0), event("consume-tres", 6, 0)];
  for (const entry of events) entry.sections[0].items.push({ quantity: 4, description: "Insumo de auditoría nuevo", warehouseInventoryId: "audit-supply", procurementChoice: "rent" });
  const original = JSON.stringify({ events, inventory }), model = report(events, inventory), row = model.rows.find(row => row.description === "Insumo de auditoría nuevo");
  assert.equal(row.itemType, "consumible"); assert.equal(row.demand, 8); assert.equal(row.rental, 0); assert.equal(row.purchase, 5);
  assert.equal(row.action, "COMPRA"); assert.equal(model.rental.length, 0); assert.equal(model.purchase.length, 1);
  assert.equal(model.draftLogistics.candidates.some(route => route.warehouseInventoryId === "audit-supply"), false);
  assert.equal(headers(model).flatMap(header => header.transfers).length, 0);
  assert.equal(JSON.stringify({ events, inventory }), original);
});

test("auditoría: consumo ya registrado no vuelve a comprarse y compra no descuenta dos veces existencias", () => {
  const { inventory, event } = fixture(), events = [event("consumido", 4, 0, { warehouseDispatchId: "audit-consumed-document" }), event("pendiente", 6, 0)];
  inventory.state.items.find(item => item.id === "audit-supply").quantity = 7;
  inventory.state.movements.push({ id: "audit-consumption", type: "consumo", itemId: "audit-supply", quantity: 4, sourceDocumentId: "audit-consumed-document", sourceEventId: "consumido" });
  for (const entry of events) entry.sections[0].items.push({ quantity: 4, description: "Insumo de auditoría nuevo", warehouseInventoryId: "audit-supply" });
  const model = report(events, inventory), row = model.rows.find(row => row.warehouseInventoryId === "audit-supply");
  assert.equal(row.demand, 8); assert.equal(row.alreadyConsumed, 4); assert.equal(row.remainingDemand, 4);
  assert.equal(row.available, 3); assert.equal(row.purchase, 1); assert.equal(row.rental, 0);
});

test("auditoría: PDF y máster muestran solo las relaciones aplicadas y las eliminan al deseleccionar", async () => {
  const { inventory, event } = fixture(), events = [event("origen-pdf", 4, 3, { equipmentInAt: at(7, 22) }), event("destino-pdf", 6, 3, { setupAt: at(5, 8) })];
  const initial = report(events, inventory), candidate = initial.draftLogistics.candidates[0]; assert.ok(candidate);
  const applied = report(events, inventory, { selectedTransferIds: [candidate.id] }), original = JSON.stringify({ events, inventory });
  const summary = Reporting.renderEquipmentReportHtml(applied, "summary");
  assert.match(summary, /Trasega al|Trasega a|Trasegar a/); assert.match(summary, /Recibe trasiego/);
  assert.match(summary, /Sede auditada destino-pdf/); assert.match(summary, /montaje/i);
  assert.ok(!summary.includes("<actual>"));
  const workbook = await Reporting.createEquipmentMasterWorkbook(applied), sheet = workbook.getWorksheet("Resumen de equipo");
  const sourceHeader = String(sheet.getCell(4, 4).value), destinationHeader = String(sheet.getCell(4, 5).value);
  assert.match(sourceHeader, /Trasega al|Trasega a|Trasegar a/); assert.match(destinationHeader, /Recibe trasiego/);
  assert.match(destinationHeader, /montaje/i); assert.match(destinationHeader, /05\/12\/2026|2026-12-05/);
  const cleared = Reporting.renderEquipmentReportHtml(initial, "summary");
  assert.doesNotMatch(cleared, /Trasega al|Trasega a|Trasegar a|Recibe trasiego/);
  assert.equal(workbook.getWorksheet("Celdas fuente").rowCount - 4, 8);
  assert.equal(applied.counts.zeroQuantityRows, 2); assert.equal(JSON.stringify({ events, inventory }), original);
});

test("auditoría: editar montaje a día 3 invalida la relación día 1 a día 3 del encabezado", () => {
  const { inventory, event } = fixture(), events = [event("origen-obsoleto", 4, 3, { equipmentInAt: at(7, 22) }), event("destino-obsoleto", 6, 3, { setupAt: at(5, 8) })];
  const initial = report(events, inventory), candidate = initial.draftLogistics.candidates[0]; assert.ok(candidate);
  const selected = report(events, inventory, { selectedTransferIds: [candidate.id] });
  selected.events[1].setupAt = at(6, 8);
  assert.equal(headers(selected).flatMap(header => header.transfers).length, 0);
});
