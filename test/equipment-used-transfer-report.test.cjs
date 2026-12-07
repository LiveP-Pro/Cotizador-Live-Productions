"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), vm = require("node:vm");
const Reporting = require("../equipment-reporting.cjs");
const { createHarness } = require("./helpers/equipment-server-harness.cjs");

// Fresh synthetic source. None of these events or quantities are product data.
function fixture() {
  const names = { audio: "Consola <QA>", light: 'Luz "QA"', tape: "Consumible <QA>", extra: "Equipo pendiente QA" };
  const inventory = { savedAt: "used-transfer-qa", state: { datasetId: "used-transfer-fresh-qa", movements: [], items:
    Object.entries(names).map(([id, name]) => ({ id, name, quantity: 40, itemType: id === "tape" ? "consumible" : "equipo" })) } };
  const event = (id, day, quantities) => ({ id, name: `Cliente ${id}`, place: `Sede ${id}`, date: `2026-12-${day}`,
    setupAt: `2026-12-${day}T08:00`, startAt: `2026-12-${day}T12:00`, endAt: `2026-12-${day}T20:00`, equipmentInAt: "2026-12-15T10:00",
    sourceCells: [{ sheet: id, ref: "A1", value: 0 }], sections: [{ title: "Equipo", items:
      Object.entries(quantities).map(([id, quantity]) => ({ warehouseInventoryId: id, description: names[id], quantity })) }] });
  const events = [event("principal", 10, { audio: 4, tape: 3 }), event("complemento", 10, { light: 2 }),
    event("destino", 11, { audio: 3, light: 2, extra: 1, tape: 4 }), event("otro", 11, { audio: 1 })];
  const routeEstimates = events.flatMap(from => events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  const payload = { events, routeEstimates, transferReportView: "used", transferReportPair: { fromEventId: "principal", toEventId: "destino" } };
  const preview = Reporting.createEquipmentTransferReportModel(payload, inventory);
  const route = (from, to, id) => preview.draftLogistics.candidates.find(entry => entry.fromEventId === from && entry.toEventId === to && entry.warehouseInventoryId === id)?.id;
  const principal = route("principal", "destino", "audio"), complemento = route("complemento", "destino", "light"), other = route("principal", "otro", "audio");
  assert.ok(principal && complemento && other);
  Object.assign(payload, { selectedTransferIds: [principal, complemento, other], splitAuthorizedOrigins: ["principal"],
    transferEdits: [{ id: principal, quantity: 2, note: 'Nota <literal> "QA"' }, { id: other, quantity: 1 }] });
  return { payload, inventory };
}
function usedTable(markup) { return markup.match(/<table class="used-items">([\s\S]*?)<\/table>/)?.[1] || ""; }

test("el PDF de equipo utilizado lista solo las unidades editadas del par, sin consumibles ni otros aportes", () => {
  const input = fixture(), before = JSON.stringify(input);
  for (const create of [Reporting.createEquipmentTransferReportModel, Reporting.createEquipmentPlanningReportModel]) {
    const report = create(input.payload, input.inventory), snapshot = JSON.stringify(report);
    const markup = Reporting.renderEquipmentReportHtml(report, "transfer"), table = usedTable(markup);
    assert.equal((markup.match(/class="used-card"/g) || []).length, 1);
    assert.match(markup, /Equipo que se utilizará/); assert.match(markup, /Cliente principal · Sede principal/); assert.match(markup, /Cliente destino · Sede destino/);
    assert.match(table, /<td class="number">2<\/td><td>Consola &lt;QA&gt;/);
    assert.match(table, /Nota &lt;literal&gt; &quot;QA&quot;/);
    assert.doesNotMatch(table, /Luz|Consumible|Equipo pendiente|Cliente complemento|Cliente otro|<literal>/);
    assert.match(markup, /Otros trasiegos seleccionados aportan:/);
    assert.doesNotMatch(markup, /Cliente complemento|Cliente otro|class="unused-items"|class="completion-items"/);
    assert.equal(Reporting.renderEquipmentPlanningReportHtml(report, "transfer"), markup);
    assert.equal(report.productionMutations, 0); assert.equal(JSON.stringify(report), snapshot);
  }
  assert.equal(JSON.stringify(input), before);
});

test("descargar el complemento genera su propio equipo, sin duplicar el principal ni quitarlo del plan", () => {
  const input = fixture(); input.payload.transferReportPair.fromEventId = "complemento";
  const report = Reporting.createEquipmentTransferReportModel(input.payload, input.inventory);
  const markup = Reporting.renderEquipmentUsedTransferReportHtml(report), table = usedTable(markup);
  assert.match(table, /<td class="number">2<\/td><td>Luz &quot;QA&quot;/);
  assert.doesNotMatch(table, /Consola|Consumible|Equipo pendiente/);
  assert.doesNotMatch(markup, /Cliente principal|Cliente otro/);
  assert.equal(report.draftLogistics.selectedTransfers.length, 3);
});

test("una alternativa sin seleccionar se rotula provisional y no cambia disponibilidad ni selección", () => {
  const input = fixture(); input.payload.selectedTransferIds = []; input.payload.transferEdits = [];
  const report = Reporting.createEquipmentTransferReportModel(input.payload, input.inventory), before = JSON.stringify(report);
  const markup = Reporting.renderEquipmentUsedTransferReportHtml(report);
  assert.match(markup, /estas cantidades no se han asignado/);
  assert.equal(report.draftLogistics.selectedTransfers.length, 0); assert.equal(JSON.stringify(report), before);
});

test("equipo al 100% deja vacío su PDF pendiente aunque consumibles sigan pendientes en compra", () => {
  const input = fixture();
  input.inventory.state.items.find(item => item.id === "tape").quantity = 0;
  input.payload.events.find(event => event.id === "destino").sections[0].items.find(item => item.warehouseInventoryId === "extra").quantity = 0;
  input.payload.transferEdits[0].quantity = 3;
  const before = JSON.stringify(input), model = Reporting.createEquipmentPlanningReportModel(input.payload, input.inventory);
  const completion = Reporting.renderEquipmentCompletionReportHtml(model);
  assert.match(completion, /Cubierto: 100%/);
  assert.match(completion, /No hace falta equipo adicional para este evento/);
  assert.doesNotMatch(completion, /class="completion-items"|Consumible &lt;QA&gt;/);
  const purchase = model.consumablePurchases.find(item => item.warehouseInventoryId === "tape" || item.description === "Consumible <QA>");
  assert.ok(purchase); assert.equal(purchase.demand, 7); assert.equal(purchase.purchaseQuantity, 7);
  assert.match(Reporting.renderEquipmentPlanningReportHtml(model, "purchase"), /Consumible &lt;QA&gt;/);
  assert.equal(model.sourceCells.length, 4); assert.ok(model.sourceCells.every(cell => cell.value === 0));
  assert.equal(JSON.stringify(input), before); assert.equal(model.productionMutations, 0);
});

test("used rechaza una vista desconocida y rutas inválidas igual que el resto de reportes", () => {
  const input = fixture();
  for (const view of ["Used", "used-all", null, {}, false]) {
    assert.throws(() => Reporting.createEquipmentTransferReportModel({ ...input.payload, transferReportView: view }, input.inventory), error => error.statusCode === 400);
  }
  for (const pair of [null, { fromEventId: "principal", toEventId: "principal" }, { fromEventId: "principal", toEventId: "missing" }]) {
    assert.throws(() => Reporting.createEquipmentTransferReportModel({ ...input.payload, transferReportPair: pair }, input.inventory), error => error.statusCode === 400);
  }
  const sameDay = Reporting.createEquipmentTransferReportModel({ ...input.payload, transferReportPair: { fromEventId: "principal", toEventId: "complemento" } }, input.inventory);
  assert.throws(() => Reporting.renderEquipmentUsedTransferReportHtml(sameDay), error => error.statusCode === 400);
});

function serverFunction(name) {
  const source = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8"), start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m")), end = source.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start); return source.slice(start, end + 2);
}
test("el endpoint used entrega PDF y HTML propios, conserva snapshot y nunca guarda inventario ni agenda", async t => {
  const h = createHarness(t), input = fixture(), printed = []; h.write("warehouseInventoryPath", input.inventory);
  Object.assign(h.api, Reporting, { os, async generatePdf(markup, target) { printed.push(markup); await fs.promises.writeFile(target, "%PDF-used-synthetic"); },
    equipmentEventStore: { readEvents: () => ({ events: [], transfers: [], revision: 0 }) } });
  vm.runInContext(serverFunction("downloadProvisionalEquipmentReport"), h.api);
  const snapshot = Reporting.createEquipmentTransferReportModel(input.payload, input.inventory).draftLogistics.snapshotId;
  const before = fs.readFileSync(h.paths.warehouseInventoryPath), files = fs.readdirSync(h.dir).sort();
  for (const format of ["html", "pdf"]) {
    const response = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...input.payload, mode: "transfer", format, reportSnapshotId: snapshot });
    assert.equal(response.statusCode, 200, response.body.toString()); assert.equal(response.headers["Cache-Control"], "no-store");
    assert.ok(response.headers["Content-Disposition"].includes(`.${format}`));
    if (format === "html") assert.match(response.body.toString(), /Equipo que se utilizará/);
    else { assert.equal(response.headers["Content-Type"], "application/pdf"); assert.match(response.body.toString(), /^%PDF/); }
  }
  assert.equal(printed.length, 1); assert.doesNotMatch(usedTable(printed[0]), /Luz|Consumible|Equipo pendiente/);
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), before); assert.deepEqual(fs.readdirSync(h.dir).sort(), files);
  const unknown = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...input.payload, mode: "transfer", format: "pdf", transferReportView: "other" });
  assert.equal(unknown.statusCode, 400);
  const stale = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...input.payload, mode: "transfer", format: "pdf", reportSnapshotId: "stale" });
  assert.equal(stale.statusCode, 409); assert.equal(printed.length, 1);
  assert.equal((await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...input.payload, mode: "transfer", format: "pdf" }, { auth: false })).statusCode, 401);
});
