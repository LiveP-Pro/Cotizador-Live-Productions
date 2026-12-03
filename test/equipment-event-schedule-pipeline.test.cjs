"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { parseEventFile, verifyEventImport } = require("../equipment-event-import.cjs");
const Batch = require("../equipment-batch-events.js");
const Planner = require("../equipment-planner.js");
const Draft = require("../equipment-draft-logistics.js");
const Reporting = require("../equipment-reporting.cjs");

// All schedules, equipment, comments and inventory here are synthetic. The test
// crosses the actual reader, batch review, logistics engine and report exports.
const NOW = Date.parse("2026-11-20T12:00:00Z");
const NAME = { gear: "Unidad reutilizable de prueba", supply: "Insumo de prueba", zero: "Unidad sin uso de prueba" };
const definitions = [
  { key: "origen", date: 26, setup: [26, 8], start: [26, 10], end: [26, 20], quantities: [2, 2, 0] },
  { key: "montaje", date: 28, setup: [27, 8], start: [28, 10], end: [28, 20], quantities: [3, 3, 0] },
  { key: "dia-tres", date: 28, setup: [28, 8], start: [28, 10], end: [28, 12], quantities: [1, 1, 0] }
];
const stamp = ([day, hour]) => `2026-11-${day}T${String(hour).padStart(2, "0")}:00`;
const calendarDate = (day) => new Date(Date.UTC(2026, 10, day));
const inventory = () => ({ savedAt: "2026-11-20T12:00:00Z", state: { movements: [], items: [
  { id: "pipeline-gear", name: NAME.gear, category: "Pruebas", itemType: "equipo", quantity: 3 },
  { id: "pipeline-supply", name: NAME.supply, category: "Pruebas", itemType: "consumible", quantity: 2 },
  { id: "pipeline-zero", name: NAME.zero, category: "Pruebas", itemType: "equipo", quantity: 0 }
] } });

async function workbookPreview({ comments = true } = {}) {
  const workbook = new ExcelJS.Workbook();
  for (const definition of definitions) {
    const sheet = workbook.addWorksheet(`Cuadro ${definition.key}`);
    let row = 0;
    function metadata(label, value, extraTime) {
      row++;
      sheet.getCell(row, 1).value = label;
      const valueColumn = comments ? 3 : 2;
      if (comments) sheet.getCell(row, 2).note = `Comentario sin valor ${definition.key} ${label}`;
      const valueCell = sheet.getCell(row, valueColumn);
      valueCell.value = value;
      if (value instanceof Date) valueCell.numFmt = "dd/mm/yyyy";
      if (extraTime !== undefined) {
        if (comments) sheet.getCell(row, valueColumn + 1).note = `Comentario entre fecha y hora ${definition.key} ${label}`;
        const timeCell = sheet.getCell(row, valueColumn + (comments ? 2 : 1));
        timeCell.value = extraTime / 24;
        timeCell.numFmt = "hh:mm";
      }
    }
    metadata("Nombre del cliente", `Cliente sintético ${definition.key}`);
    metadata("Lugar del evento", `Sede sintética ${definition.key}`);
    metadata("Fecha del evento", calendarDate(definition.date));
    metadata("Requiere montaje", "Sí");
    metadata("Fecha y hora del montaje", calendarDate(definition.setup[0]), definition.setup[1]);
    metadata("Fecha y hora del evento", calendarDate(definition.start[0]), definition.start[1]);
    metadata("Fecha y hora de finalización", calendarDate(definition.end[0]), definition.end[1]);
    metadata("Fecha y hora de desmontaje", calendarDate(definition.end[0]), definition.end[1]);
    metadata("Fecha y hora de regreso a bodega", calendarDate(30), 23);
    sheet.getCell(++row, 1).value = "EQUIPO DE PRUEBA";
    sheet.getCell(++row, 1).value = "Cantidad";
    sheet.getCell(row, 2).value = "Descripción";
    [NAME.gear, NAME.supply, NAME.zero].forEach((name, index) => {
      sheet.getCell(++row, 1).value = definition.quantities[index];
      sheet.getCell(row, 2).value = name;
    });
    sheet.getCell(++row, 2).value = "Nota original de prueba: conservar sin cambios";
  }
  return parseEventFile(Buffer.from(await workbook.xlsx.writeBuffer()), { fileName: "agenda-completa-sintetica.xlsx" });
}

function logisticsOptions(events) {
  return { now: NOW, routeEstimates: events.flatMap((from) => events.filter((to) => to.id !== from.id).map((to) => ({
    fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30, distanceKm: 10
  }))) };
}

function verifySchedules(events) {
  assert.equal(events.length, definitions.length);
  assert.equal(new Set(events.map((event) => event.id)).size, definitions.length);
  definitions.forEach((definition, index) => {
    const event = events[index];
    assert.equal(event.date, `2026-11-${definition.date}`);
    assert.equal(event.place, `Sede sintética ${definition.key}`);
    assert.equal(event.setupApplies, true);
    assert.equal(event.setupAt, stamp(definition.setup));
    assert.equal(event.startAt, stamp(definition.start));
    assert.equal(event.endAt, stamp(definition.end));
    assert.equal(event.teardownAt, stamp(definition.end));
    assert.equal(event.equipmentInAt, "2026-11-30T23:00");
    assert.deepEqual(event.sections.flatMap((section) => section.items).map((line) => line.quantity), definition.quantities);
  });
}

test("fechas y horas entre comentarios vacíos llegan intactas del Excel al plan de días consecutivos", async () => {
  const preview = await workbookPreview(), originalPreview = JSON.stringify(preview);
  assert.equal(preview.verification.complete, true, JSON.stringify(preview.verification));
  assert.equal(verifyEventImport(preview).complete, true);
  assert.equal(preview.events.length, 3);
  assert.equal(preview.events.reduce((sum, event) => sum + event.itemCount, 0), 9);
  assert.equal(preview.events.reduce((sum, event) => sum + event.zeroCount, 0), 3);
  assert.ok(preview.sourceCells.some((cell) => JSON.stringify(cell.note || "").includes("Comentario sin valor")));
  assert.ok(preview.sourceCells.some((cell) => JSON.stringify(cell.note || "").includes("Comentario entre fecha y hora")));
  verifySchedules(preview.events);

  const selections = Batch.selectionsFor(preview);
  assert.equal(Batch.selectionError(preview, selections), "");
  assert.deepEqual(Batch.selectionWarnings(preview, selections), []);
  const events = Batch.prepareEvents(preview, selections);
  verifySchedules(events);
  assert.equal(JSON.stringify(preview), originalPreview, "la revisión no altera las celdas de origen");
  const stock = inventory(), originalInputs = JSON.stringify({ events, stock });
  const browserPlan = Planner.analyze(events, stock.state.items.map((item) => ({ id: item.id, available: item.quantity, item })));
  assert.deepEqual(browserPlan.eventPending, []);
  const plan = Draft.analyze(events, stock, logisticsOptions(events));
  assert.equal(plan.pending.length, 0, JSON.stringify(plan.pending));
  const [origin, target, last] = events;
  const recommended = plan.routeBundles.find((bundle) => bundle.fromEventId === origin.id && bundle.toEventId === target.id);
  assert.ok(recommended?.recommended, "el destino elegible es el montaje del día siguiente");
  const candidate = plan.candidates.find((route) => route.fromEventId === origin.id && route.toEventId === target.id);
  assert.ok(candidate);
  assert.equal(candidate.setupAt, "2026-11-27T08:00");
  assert.equal(candidate.departureAt, "2026-11-26T20:00");
  assert.equal(candidate.quantity, 2);
  assert.ok(!plan.candidates.some((route) => route.fromEventId === origin.id && route.toEventId === last.id), "no se salta del día uno al tres");
  const operations = plan.operationalCalendar.flatMap((day) => day.operations.map((operation) => ({ date: day.date, ...operation })));
  assert.equal(operations.filter((operation) => operation.eventId === target.id && operation.kind === "setup" && operation.date === "2026-11-27").length, 1);
  assert.equal(operations.filter((operation) => operation.eventId === target.id && operation.kind === "event" && operation.date === "2026-11-28").length, 1);
  assert.equal(plan.events.length, 3, "el montaje no añade otro evento ni demanda duplicada");
  assert.equal(plan.rows.find((row) => row.warehouseInventoryId === "pipeline-gear").demand, 6);
  assert.equal(JSON.stringify({ events, stock }), originalInputs);

  const control = await workbookPreview({ comments: false });
  verifySchedules(control.events);
  assert.deepEqual(preview.events.map((event) => [event.setupAt, event.startAt, event.endAt, event.teardownAt, event.equipmentInAt]),
    control.events.map((event) => [event.setupAt, event.startAt, event.endAt, event.teardownAt, event.equipmentInAt]));
});

test("los mismos horarios alimentan renta, compra y Excel editable sin duplicar el trasiego ni consumir dos veces", async () => {
  const preview = await workbookPreview(), events = Batch.prepareEvents(preview, Batch.selectionsFor(preview));
  const stock = inventory(), options = logisticsOptions(events);
  const proposed = Draft.analyze(events, stock, options);
  const selectedTransferIds = proposed.routeBundles.filter((bundle) => bundle.recommended).flatMap((bundle) => bundle.recommendedTransferIds);
  assert.equal(selectedTransferIds.length, 1);
  const payload = { events, routeEstimates: options.routeEstimates, selectedTransferIds };
  const originalInputs = JSON.stringify({ payload, stock });
  const model = Reporting.createEquipmentReportModel(payload, stock, { now: NOW, createdAt: "2026-11-20T12:00:00Z" });
  assert.equal(model.counts.events, 3);
  assert.equal(model.counts.equipmentRows, 9);
  assert.equal(model.counts.zeroQuantityRows, 3);
  assert.equal(model.pending.filter((entry) => entry.kind === "HORARIO").length, 0);
  assert.equal(model.draftLogistics.selectedTransfers.length, 1);
  assert.equal(model.draftLogistics.invalidSelections.length, 0);
  const gear = model.rows.find((row) => row.warehouseInventoryId === "pipeline-gear");
  assert.equal(gear.demand, 6);
  assert.equal(gear.requiredBeforeTransfers, 6);
  assert.equal(gear.selectedTransferReduction, 2);
  assert.equal(gear.required, 4);
  assert.equal(gear.shortage, 1);
  assert.deepEqual(model.rental.map((row) => [row.warehouseInventoryId, row.shortage]), [["pipeline-gear", 1]]);
  const supply = model.rows.find((row) => row.warehouseInventoryId === "pipeline-supply");
  assert.equal(supply.demand, 6);
  assert.equal(supply.remainingConsumption, 6);
  assert.equal(supply.alreadyConsumed, 0);
  assert.equal(supply.selectedTransferReduction, 0);
  assert.deepEqual(model.purchase.map((row) => [row.warehouseInventoryId, row.shortage]), [["pipeline-supply", 4]]);
  assert.ok(model.draftLogistics.selectedTransfers.every((route) => route.warehouseInventoryId !== "pipeline-supply"));
  assert.equal(model.productionMutations, 0);

  const html = Reporting.renderEquipmentReportHtml(model, "rent");
  assert.match(html, /2026-11-27T08:00/);
  assert.match(html, /2026-11-28T10:00/);
  const workbook = await Reporting.createEquipmentMasterWorkbook(model), reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(await workbook.xlsx.writeBuffer());
  const eventRows = reopened.getWorksheet("Eventos").getRows(5, 3).map((row) => row.values.slice(1));
  assert.deepEqual(eventRows.map((row) => row[0]), events.map((event) => event.id));
  assert.deepEqual(eventRows.map((row) => row.slice(5, 9)), events.map((event) => [event.setupAt, event.startAt, event.endAt, event.equipmentInAt]));
  const transferRows = reopened.getWorksheet("Trasiegos elegidos").getRows(5, 1);
  assert.equal(transferRows[0].getCell(5).value, 2);
  assert.equal(reopened.getWorksheet("Renta provisional").getCell("F5").value, 1);
  assert.equal(reopened.getWorksheet("Compra provisional").getCell("F5").value, 4);
  assert.equal(JSON.stringify({ payload, stock }), originalInputs, "generar reportes no cambia la fuente ni el inventario");
});
