"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), vm = require("node:vm");
const Reporting = require("../equipment-reporting.cjs"), View = require("../equipment-transfer-presentation.js");
const { createHarness } = require("./helpers/equipment-server-harness.cjs");

// New synthetic input only: no production workbook, inventory or account.
function fixture() {
  const inventory = { savedAt: "2026-12-03T12:00:00Z", state: { datasetId: "completion-current-synthetic", movements: [], items: [
    { id: "audio", name: "Consola <prueba>", itemType: "equipo", quantity: 10 },
    { id: "luces", name: "Luminaria sintética", itemType: "equipo", quantity: 10 },
    { id: "cinta", name: "Cinta sintética", itemType: "consumible", quantity: 20 }
  ] } };
  const event = (id, day, quantities) => ({ id, name: `Evento ${id}`, place: `Sede ${id}`, date: `2026-12-0${day}`,
    setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`, endAt: `2026-12-0${day}T20:00`, equipmentInAt: "2026-12-09T12:00",
    sections: [{ title: "Cuadro de prueba", items: Object.entries(quantities).map(([id, quantity]) => ({ quantity,
      description: inventory.state.items.find(item => item.id === id)?.name || 'Equipo <desconocido> "literal"',
      ...(id === "unknown" ? {} : { warehouseInventoryId: id }) })) }] });
  const events = [event("origen", 5, { audio: 2 }), event("destino", 7, { audio: 5, luces: 2, cinta: 3, unknown: 4 })];
  // The destination is installed the day after the origin, even though the
  // celebration is on day three. Neither demand nor the event is duplicated.
  events[1].setupAt = "2026-12-06T08:00";
  const routeEstimates = events.flatMap(from => events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  return { events, inventory, routeEstimates, event };
}
const model = (input, extra = {}) => Reporting.createEquipmentTransferReportModel({ events: input.events, routeEstimates: input.routeEstimates, ...extra }, input.inventory);
const completionRows = markup => markup.match(/<table class="completion-items">([\s\S]*?)<\/table>/)?.[1] || "";

test("el PDF separado conserva el saldo exacto editado por destino y distingue preparación de renta", () => {
  const input = fixture(), original = JSON.stringify(input), preview = model(input);
  const route = preview.draftLogistics.candidates.find(route => route.fromEventId === "origen" && route.toEventId === "destino");
  assert.ok(route);
  for (const [received, remaining] of [[2, 3], [1, 4]]) {
    const report = model(input, { selectedTransferIds: [route.id], transferEdits: [{ id: route.id, quantity: received }] });
    const before = JSON.stringify(report), markup = Reporting.renderEquipmentReportHtml(report, "completion"), rows = completionRows(markup);
    assert.match(markup, /Equipo pendiente para completar el evento/);
    assert.match(markup, /Montaje · Evento destino · Sede destino/);
    assert.match(markup, /domingo 06\/12\/2026/);
    assert.match(rows, new RegExp(`<td class="number">${remaining}<\\/td><td>Consola &lt;prueba&gt;`));
    assert.match(rows, /<td class="number">2<\/td><td>Luminaria sintética/);
    assert.doesNotMatch(rows, /Cinta sintética/);
    assert.equal(report.details.find(line => line.description === "Cinta sintética").quantity, 3, "los consumibles permanecen en la fuente y el cálculo de compra separado");
    assert.match(rows, /<td class="number">4<\/td><td>Equipo &lt;desconocido&gt; &quot;literal&quot;/);
    assert.match(markup, /no significan automáticamente que deba rentarse/);
    assert.doesNotMatch(markup, /<desconocido>|<prueba>|Adicional si se realiza/);
    assert.equal(report.rental.length, 0, "tener equipo pendiente para preparar no lo convierte en renta");
    assert.equal(report.purchase.length, 0);
    assert.equal(JSON.stringify(report), before);
  }
  assert.equal(JSON.stringify(input), original);
});

test("múltiples llegadas al mismo destino generan un único saldo y las recomendaciones conservan su condición", () => {
  const input = fixture();
  input.events.splice(1, 0, input.event("otro", 5, { audio: 2 }));
  input.routeEstimates = input.events.flatMap(from => input.events.filter(to => to.id !== from.id).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  const preview = model(input), selectedTransferIds = preview.draftLogistics.candidates.filter(route => route.toEventId === "destino").map(route => route.id);
  assert.equal(selectedTransferIds.length, 2);
  const selected = model(input, { selectedTransferIds }), before = JSON.stringify(selected);
  const markup = Reporting.renderEquipmentReportHtml(selected, "completion");
  assert.equal((markup.match(/class="completion-card"/g) || []).length, 1);
  assert.match(completionRows(markup), /<td class="number">1<\/td><td>Consola &lt;prueba&gt;/);
  assert.match(markup, /Evento origen · Sede origen/); assert.match(markup, /Evento otro · Sede otro/);
  assert.equal(JSON.stringify(selected), before);
  const unselected = model(fixture()), conditional = Reporting.renderEquipmentPlanningReportHtml(unselected, "completion");
  assert.match(conditional, /Adicional si se realiza el trasiego propuesto/);
  assert.equal(unselected.draftLogistics.selectedTransfers.length, 0);
});

test("el reporte separado conserva la ley de días consecutivos y no resta una ruta omitida", () => {
  const input = fixture(), report = model(input), route = report.draftLogistics.candidates[0];
  assert.ok(route);
  const selected = model(input, { selectedTransferIds: [route.id] });
  // A legacy/incomplete input must not turn a day-one to day-three jump into
  // arrival credit, even if it reaches the renderer with a prior selection.
  selected.events[1].setupAt = "2026-12-07T08:00";
  const markup = Reporting.renderEquipmentReportHtml(selected, "completion");
  assert.equal(View.build(selected).cards.length, 0);
  assert.doesNotMatch(markup, /class="completion-card"/);
  assert.match(markup, /No hay destinos con un trasiego/);
});

function serverFunctionSource(name) {
  const source = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  const end = source.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start); return source.slice(start, end + 2);
}
function reportHarness(t) {
  const h = createHarness(t), input = fixture(); h.write("warehouseInventoryPath", input.inventory);
  const printCalls = [], directories = [];
  Object.assign(h.api, Reporting, { os,
    async generatePdf(markup, target) { printCalls.push(markup); directories.push(path.dirname(target)); await fs.promises.writeFile(target, "%PDF-synthetic-completion"); },
    equipmentEventStore: new Proxy({}, { get(_target, name) { if (name === "readEvents") return () => ({ events: [], transfers: [], revision: 0 }); throw new Error("A report must not change reservations"); } })
  });
  vm.runInContext(serverFunctionSource("downloadProvisionalEquipmentReport"), h.api);
  const payload = { events: input.events, routeEstimates: input.routeEstimates };
  const report = Reporting.createEquipmentReportModel(payload, h.api.readWarehouseInventory());
  return { ...h, input, payload, snapshotId: report.draftLogistics.snapshotId, printCalls, directories };
}

test("PDF y HTML de trasiego y pendientes usan el mismo plan autorizado sin escribir inventario ni reservas", async t => {
  const h = reportHarness(t), before = fs.readFileSync(h.paths.warehouseInventoryPath), files = fs.readdirSync(h.dir).sort();
  for (const mode of ["transfer", "completion"]) for (const format of ["html", "pdf"]) {
    const response = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...h.payload, mode, format, reportSnapshotId: h.snapshotId });
    assert.equal(response.statusCode, 200, response.body.toString());
    assert.equal(response.headers["Cache-Control"], "no-store");
    assert.equal(response.headers["X-Equipment-Report-Status"], "provisional");
    assert.equal(response.headers["X-Equipment-Report-Events"], "2");
    assert.match(response.headers["Content-Disposition"], mode === "completion" ? /Equipo-pendiente-trasiego/ : /Resumen-trasiego/);
    if (format === "html") {
      assert.equal(response.headers["Content-Type"], "text/html; charset=utf-8");
      assert.match(response.headers["Content-Security-Policy"], /default-src 'none'/);
      assert.match(response.body.toString(), mode === "completion" ? /Equipo pendiente para completar/ : /Trasiego de equipo/);
    } else {
      assert.equal(response.headers["Content-Type"], "application/pdf"); assert.ok(response.body.toString().startsWith("%PDF"));
    }
  }
  assert.equal(h.printCalls.length, 2);
  assert.ok(h.directories.every(directory => !fs.existsSync(directory)), "PDF temporales se limpian");
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), before);
  assert.deepEqual(fs.readdirSync(h.dir).sort(), files);
  assert.equal((await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...h.payload, mode: "completion", format: "pdf" }, { auth: false })).statusCode, 401);
  h.api.authenticatedPrincipal = () => ({ id: "reader", username: "Lector sintético", active: true, permissions: ["equipment.read", "equipment.write"] });
  assert.equal((await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...h.payload, mode: "completion", format: "html" })).statusCode, 403);
  assert.equal(h.printCalls.length, 2);
});

test("si cambia el inventario se rechaza la descarga del cuadro anterior antes de imprimir y sin mutaciones", async t => {
  const h = reportHarness(t), changed = JSON.parse(JSON.stringify(h.input.inventory));
  changed.state.items[0].quantity = 1; changed.savedAt = "2026-12-03T13:00:00Z"; h.write("warehouseInventoryPath", changed);
  const before = fs.readFileSync(h.paths.warehouseInventoryPath);
  for (const mode of ["transfer", "completion"]) for (const format of ["html", "pdf"]) {
    const response = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...h.payload, mode, format, reportSnapshotId: h.snapshotId });
    assert.equal(response.statusCode, 409, response.body.toString());
    assert.match(response.json().error, /El inventario o el plan cambió/);
  }
  assert.equal(h.printCalls.length, 0); assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), before);
  const withoutGuard = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...h.payload, mode: "completion", format: "html" });
  assert.equal(withoutGuard.statusCode, 200, "las descargas previas sin versión opcional siguen disponibles");
});

test("la versión del cuadro sólo admite un identificador de plan para PDF o HTML de trasiego y pendientes", async t => {
  const h = reportHarness(t);
  for (const patch of [{ reportSnapshotId: null }, { reportSnapshotId: {} }, { reportSnapshotId: "" }, { reportSnapshotId: " ".repeat(3) },
    { reportSnapshotId: "a".repeat(241) }, { mode: "rent", reportSnapshotId: h.snapshotId }, { mode: "master", format: "xlsx", reportSnapshotId: h.snapshotId },
    { mode: "completion", format: "json" }, { mode: "completion", format: "xlsx" }]) {
    const response = await h.dispatch("POST", "/api/cuadros-equipo/reportes/provisional", { ...h.payload, mode: "completion", format: "html", ...patch });
    assert.equal(response.statusCode, 400, JSON.stringify(patch)); assert.match(response.headers["Content-Type"], /application\/json/);
  }
  assert.equal(h.printCalls.length, 0);
});
