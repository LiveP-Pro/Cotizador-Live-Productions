"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), vm = require("node:vm");
const Reporting = require("../equipment-reporting.cjs");
const Presentation = require("../equipment-transfer-presentation.js");
const { createHarness } = require("./helpers/equipment-server-harness.cjs");

// All events, locations, source cells and inventory below are new QA inputs.
function fixture() {
  const names = { audio: "Consola <sintética>", light: "Luminaria de prueba", extra: 'Base "literal"', cable: "Cable de prueba", tape: "Cinta consumible" };
  const inventory = { savedAt: "2026-12-07T10:00:00Z", state: { datasetId: "unused-transfer-current-synthetic", movements: [], items:
    Object.entries(names).map(([id, name]) => ({ id, name, quantity: 30, itemType: id === "tape" ? "consumible" : "equipo" })) } };
  const event = (id, day, amounts) => ({ id, name: `Cliente ${id}`, place: `Sede ${id}`, date: `2026-12-${day}`,
    setupAt: `2026-12-${day}T08:00`, startAt: `2026-12-${day}T12:00`, endAt: `2026-12-${day}T20:00`, equipmentInAt: "2026-12-15T10:00",
    sourceCells: [{ sheet: id, ref: "A1", value: 0 }, { sheet: id, ref: "B1", value: "Nota original literal" }],
    sections: [{ title: "Categoría original", items: Object.entries(amounts).map(([id, quantity]) => ({ warehouseInventoryId: id, description: names[id], quantity })) }] });
  const events = [event("a1", 10, { audio: 4, extra: 2, tape: 2 }), event("b1", 10, { light: 3, cable: 4 }),
    event("a2", 11, { audio: 3, extra: 1, tape: 1 }), event("b2", 11, { light: 2, cable: 2 }),
    event("a3", 12, { audio: 2 }), event("b3", 12, { light: 2 })];
  const routeEstimates = events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  return { events, inventory, routeEstimates, event };
}
function payload(input, extra = {}) { return { events: input.events, routeEstimates: input.routeEstimates, transferReportView: "unused", ...extra }; }
function model(input, extra = {}, planning = false) { return Reporting[planning ? "createEquipmentPlanningReportModel" : "createEquipmentTransferReportModel"](payload(input, extra), input.inventory); }
function chosen(input, pairs = [["a1", "a2"], ["b1", "b2"], ["a2", "a3"], ["b2", "b3"]]) {
  return model(input).draftLogistics.candidates.filter(route => pairs.some(([from, to]) => route.fromEventId === from && route.toEventId === to)).map(route => route.id);
}
function tableFor(markup, source) { return [...markup.matchAll(/<table class="unused-items">([\s\S]*?)<\/table>/g)].find(match => match[1].includes(`Sede ${source}`))?.[1] || ""; }

test("seis eventos exportan los cuatro tramos elegidos por días consecutivos y el saldo editado del origen", () => {
  const input = fixture(), before = JSON.stringify(input), ids = chosen(input);
  const first = model(input).draftLogistics.candidates.find(route => ids.includes(route.id) && route.fromEventId === "a1" && route.warehouseInventoryId === "audio");
  assert.ok(first); assert.ok(ids.length >= 4);
  const changes = { selectedTransferIds: ids, transferEdits: [{ id: first.id, quantity: 1, note: "Cantidad editada" }] };
  for (const planning of [false, true]) {
    const report = model(input, changes, planning), saved = JSON.stringify(report);
    const markup = Reporting.renderEquipmentReportHtml(report, "transfer");
    assert.match(markup, /Equipo que no se utilizará en el trasiego/); assert.match(markup, /6 eventos analizados · 4 trasiegos mostrados/);
    assert.equal((markup.match(/class="unused-card"/g) || []).length, 4);
    assert.match(tableFor(markup, "a1"), /<td class="number">3<\/td><td>Consola &lt;sintética&gt;/);
    assert.match(tableFor(markup, "a1"), /<td class="number">1<\/td><td>Base &quot;literal&quot;/);
    assert.doesNotMatch(markup, /Cinta consumible|Equipo que se utilizará|Resumen final|<sintética>|-1<\/td>/);
    assert.match(markup, /10\/12\/2026/); assert.match(markup, /11\/12\/2026/); assert.match(markup, /12\/12\/2026/);
    assert.equal(Reporting.renderEquipmentPlanningReportHtml(report, "transfer"), markup);
    assert.equal(JSON.stringify(report), saved);
  }
  assert.equal(JSON.stringify(input), before);
});

test("la descarga por un par utiliza ese cuadro vigente, conserva etiquetas y no mezcla los otros orígenes", () => {
  const input = fixture(), report = model(input, { selectedTransferIds: chosen(input), transferReportPair: { fromEventId: "a1", toEventId: "a2" } });
  const markup = Reporting.renderEquipmentUnusedTransferReportHtml(report);
  assert.equal((markup.match(/class="unused-card"/g) || []).length, 1);
  assert.match(markup, /Sede a1/); assert.match(markup, /Sede a2/); assert.doesNotMatch(markup, /Sede b1|Sede b2/);
  assert.match(tableFor(markup, "a1"), /<td class="number">1<\/td><td>Consola &lt;sintética&gt;/);
  assert.equal(report.productionMutations, 0);
});

test("una propuesta y sus alternativas no se suman como salidas ni modifican renta o fuentes", () => {
  const input = fixture(), report = model(input), before = JSON.stringify(report), view = Presentation.build(report);
  assert.equal(report.draftLogistics.selectedTransfers.length, 0);
  const markup = Reporting.renderEquipmentUnusedTransferReportHtml(report);
  assert.equal((markup.match(/class="unused-card"/g) || []).length, new Set(view.cards.map(card => card.fromEventId)).size);
  assert.match(markup, /provisional|Propuesta|si se realiza/i);
  assert.equal(JSON.stringify(report), before);
  const regular = Reporting.createEquipmentTransferReportModel({ events: input.events, routeEstimates: input.routeEstimates }, input.inventory);
  assert.deepEqual(report.rental, regular.rental); assert.deepEqual(report.purchase, regular.purchase); assert.deepEqual(report.sourceCells, regular.sourceCells);
  assert.match(Reporting.renderEquipmentReportHtml(regular, "transfer"), /Equipo que se utilizará/);
});

test("un origen repartido conserva un único sobrante, sin descontar la misma referencia dos veces", () => {
  const input = fixture();
  input.events = [input.event("a1", 10, { audio: 10, extra: 2 }), input.event("a2", 11, { audio: 3 }), input.event("b2", 11, { audio: 4 })];
  input.routeEstimates = input.events.flatMap(from => input.events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  const preview = model(input), ids = preview.draftLogistics.candidates.filter(route => route.fromEventId === "a1").map(route => route.id);
  assert.equal(ids.length, 2);
  const report = model(input, { selectedTransferIds: ids, splitAuthorizedOrigins: ["a1"] });
  assert.equal(report.draftLogistics.selectedTransfers.length, 2);
  const markup = Reporting.renderEquipmentUnusedTransferReportHtml(report);
  assert.equal((markup.match(/class="unused-card"/g) || []).length, 1);
  assert.match(markup, /Sede a2/); assert.match(markup, /Sede b2/);
  assert.match(tableFor(markup, "a1"), /<td class="number">3<\/td><td>Consola &lt;sintética&gt;/);
  assert.match(tableFor(markup, "a1"), /<td class="number">2<\/td><td>Base &quot;literal&quot;/);
  const ordinary = { ...report, transferReportView: "" };
  const ordinaryMarkup = Reporting.renderEquipmentTransferReportHtml(ordinary);
  assert.equal((ordinaryMarkup.match(/<h3>Equipo que no se utilizará en el destino<\/h3>/g) || []).length, 1, "el PDF habitual tampoco duplica el sobrante del camión repartido");
  const individual = model(input, { selectedTransferIds: ids, splitAuthorizedOrigins: ["a1"], transferReportPair: { fromEventId: "a1", toEventId: "b2" } });
  assert.match(tableFor(Reporting.renderEquipmentUnusedTransferReportHtml(individual), "a1"), /<td class="number">3<\/td><td>Consola/);
});

test("el reporte rechaza pares inexistentes, saltos de día y una vista inválida antes de emitir información", () => {
  const input = fixture();
  for (const extra of [{ transferReportView: "otro" }, { transferReportPair: null }, { transferReportPair: { fromEventId: "a1", toEventId: "inexistente" } },
    { transferReportPair: { fromEventId: "a1", toEventId: "a1" } }, { transferReportPair: { fromEventId: {}, toEventId: "a2" } }]) {
    assert.throws(() => model(input, extra), error => error.statusCode === 400);
  }
  assert.throws(() => Reporting.renderEquipmentUnusedTransferReportHtml(model(input, { transferReportPair: { fromEventId: "a1", toEventId: "a3" } })), error => error.statusCode === 400);
});

function serverFunction(name) {
  const source = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8"), start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m")), end = source.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start); return source.slice(start, end + 2);
}
test("el endpoint entrega PDF y HTML separados con el mismo snapshot sin guardar inventario ni agenda", async t => {
  const h = createHarness(t), input = fixture(); h.write("warehouseInventoryPath", input.inventory);
  const printed = [];
  Object.assign(h.api, Reporting, { os, async generatePdf(markup, target) { printed.push(markup); await fs.promises.writeFile(target, "%PDF-unused-synthetic"); },
    equipmentEventStore: { readEvents: () => ({ events: [], transfers: [], revision: 0 }) } });
  vm.runInContext(serverFunction("downloadProvisionalEquipmentReport"), h.api);
  const request = payload(input, { selectedTransferIds: chosen(input) });
  const snapshot = model(input, { selectedTransferIds: request.selectedTransferIds }).draftLogistics.snapshotId;
  const before = fs.readFileSync(h.paths.warehouseInventoryPath), files = fs.readdirSync(h.dir).sort();
  for (const format of ["html", "pdf"]) {
    const response = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...request, mode: "transfer", format, reportSnapshotId: snapshot });
    assert.equal(response.statusCode, 200, response.body.toString()); assert.equal(response.headers["Cache-Control"], "no-store");
    if (format === "html") { assert.match(response.body.toString(), /Equipo que no se utilizará en el trasiego/); assert.match(response.body.toString(), /4 trasiegos mostrados/); }
    else { assert.equal(response.headers["Content-Type"], "application/pdf"); assert.match(response.body.toString(), /^%PDF/); }
  }
  assert.equal(printed.length, 1); assert.match(printed[0], /Equipo que no se utilizará en el trasiego/);
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), before); assert.deepEqual(fs.readdirSync(h.dir).sort(), files);
  const changed = JSON.parse(JSON.stringify(input.inventory)); changed.state.items[0].quantity = 1; h.write("warehouseInventoryPath", changed);
  const stale = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...request, mode: "transfer", format: "pdf", reportSnapshotId: snapshot });
  assert.equal(stale.statusCode, 409); assert.equal(printed.length, 1);
  assert.equal((await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...request, mode: "transfer", format: "pdf" }, { auth: false })).statusCode, 401);
});

module.exports = { fixture, payload, model, chosen };
