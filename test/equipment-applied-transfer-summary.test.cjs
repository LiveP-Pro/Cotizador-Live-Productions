"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const Draft = require("../equipment-draft-logistics.js");
const { documentHarness, flush, copy } = require("./helpers/equipment-draft-transfer-harness.cjs");

function fixture() {
  const stock = { savedAt: "fresh-applied-summary-test", state: { items: [
    { id: "current-applied-unit", name: "Equipo de prueba vigente", category: "Prueba actual", itemType: "equipo", quantity: 3 },
    { id: "current-applied-supply", name: "Consumible de prueba vigente", category: "Prueba actual", itemType: "consumible", quantity: 1 }
  ], movements: [] } };
  const event = (id, day, extra = {}) => ({ id, name: `Cliente ${id}`, place: `Sede ${id}`, status: "draft", date: `2026-12-0${day}`, snapshotLocked: true,
    setupApplies: true, setupAt: `2026-12-0${day}T08:00`, startAt: `2026-12-0${day}T12:00`, endAt: `2026-12-0${day}T18:00`, equipmentInAt: "2026-12-08T22:00",
    sections: [{ title: "Prueba actual", notes: ["Nota original intacta"], items: [
      { quantity: 3, description: stock.state.items[0].name, warehouseInventoryId: stock.state.items[0].id },
      { quantity: 0, description: stock.state.items[0].name, warehouseInventoryId: stock.state.items[0].id, sourceCells: [{ address: "A2", value: 0 }] },
      { quantity: 1, description: stock.state.items[1].name, warehouseInventoryId: stock.state.items[1].id }
    ] }], ...extra });
  const events = [event("origen", 4), event("destino", 6, { setupAt: "2026-12-05T08:00" })];
  return { stock, events, estimates: [{ fromPlace: events[0].place, toPlace: events[1].place, travelMinutes: 30, handlingMinutes: 30 }] };
}

async function browser(input) {
  const document = documentHarness(), nodes = new Map();
  const prototype = Object.getPrototypeOf(document.body);
  prototype.setAttribute = function (name, value) { this.attributes[name] = String(value); };
  prototype.removeAttribute = function (name) { delete this.attributes[name]; };
  prototype.closest = function () { return null; };
  const baseQuery = document.querySelector.bind(document), baseQueryAll = document.querySelectorAll.bind(document);
  const suffixes = ["InventoryTable", "SummaryTransferNotice", "PlannerOverview", "PlannerPending", "PlannerSummary", "PlannerStatus", "EventPlace", "EventName", "EventType", "EventDate", "EventSetupAt", "EventSetupApplies", "EventStartAt", "EventEndAt", "EventInAt", "EventResponsible", "Notes"];
  suffixes.forEach(suffix => nodes.set(`#equipment${suffix}`, document.createElement("div")));
  document.querySelector = selector => nodes.get(selector) || (/^#/.test(selector) ? null : baseQuery(selector));
  document.querySelectorAll = selector => /^#/.test(selector) ? [] : baseQueryAll(selector);
  document.addEventListener = () => {}; document.dispatchEvent = () => {};
  const calls = [], context = vm.createContext({ console, document, URL, Blob, Intl, Date, Map, Set, JSON, Math, Number, String, Object, Array, RegExp, Promise,
    setTimeout() {}, setInterval() {}, clearInterval() {}, clearTimeout() {}, addEventListener() {}, requestAnimationFrame(callback) { callback(); },
    location: { protocol: "http:", hash: "#requerimiento-equipo" }, requerimientoEquipoCatalog: { services: {}, groups: [] }, requerimientoEquipoInventory: { categories: [] },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body); calls.push(body);
      const plan = Draft.analyze(body.events, input.stock, { ...body, now: Date.parse("2026-12-03T12:00:00Z") });
      return { ok: true, status: 200, json: async () => copy(plan) };
    } });
  context.window = context;
  const run = source => vm.runInContext(source, context);
  for (const file of ["equipment-identity.js", "equipment-document-audit.js", "equipment-location.js", "equipment-transfer-presentation.js", "equipment-draft-transfers.js", "equipment-planner.js", "equipment.js"]) run(fs.readFileSync(require.resolve(`../${file}`), "utf8"));
  context.fixture = copy(input);
  run(`applyEquipmentWarehouseInventoryPayload(fixture.stock);equipmentState.events=fixture.events;equipmentPlanEventIds=new Set(fixture.events.map(event=>event.id));
    equipmentState.summaryTransferEnabled=false;equipmentSharedWorkspace.state={routeEstimates:fixture.estimates};
    equipmentState.selectedEventId=equipmentState.events[0].id;restoreEquipmentEventSnapshot(equipmentState.events[0]);populateEquipmentEventFields(equipmentState.events[0]);initEquipmentPlannerBridge();`);
  await flush();
  const modal = () => baseQuery(".equipment-draft-overlay");
  const click = async selector => { const element = modal()?.querySelector(selector); assert.ok(element, selector); await element.emit("click"); await flush(); };
  return { input, calls, run, nodes, modal, click,
    open: async () => { await run("equipmentPlannerInstance.openTransfers()"); await flush(); },
    apply: async () => { await click("[data-draft-apply]"); if (modal()?.querySelector("[data-draft-confirm-accept]")) await click("[data-draft-confirm-accept]"); },
    notice: () => nodes.get("#equipmentSummaryTransferNotice").textContent,
    html: () => nodes.get("#equipmentInventoryTable").innerHTML,
    plan: () => copy(run("equipmentPlannerInstance.planningResult(activeEquipmentEvents())")) };
}

test("aplicar desde el modal actualiza los nombres arriba y ambos encabezados de un cuadro importado", async () => {
  const input = fixture(), original = JSON.stringify(input), ui = await browser(input);
  assert.equal(ui.notice(), ""); assert.equal(ui.plan().selectedTransfers.length, 0);
  await ui.open(); assert.equal(ui.plan().selectedTransfers.length, 0, "abrir recomendaciones no aplica ni descuenta equipo");
  await ui.apply();
  assert.equal(ui.modal(), null); assert.equal(ui.run("equipmentState.summaryTransferEnabled"), false, "el aviso no depende del selector antiguo");
  const applied = ui.plan(); assert.ok(applied.selectedTransfers.length);
  assert.match(ui.notice(), /Trasiegos aplicados al plan/); assert.match(ui.notice(), /Cliente origen · Sede origen/);
  assert.match(ui.notice(), /Montaje · Cliente destino · Sede destino/); assert.match(ui.notice(), /05\/12\/2026/);
  assert.match(ui.html(), /data-summary-transfer="outgoing"/); assert.match(ui.html(), /data-summary-transfer="incoming"/);
  assert.equal(applied.rows.find(row => row.warehouseInventoryId === "current-applied-unit").shortage, 0);
  assert.equal(applied.rows.find(row => row.warehouseInventoryId === "current-applied-supply").purchase, 1);
  assert.equal(JSON.stringify(input), original, "las fuentes sintéticas, cantidades cero y notas se conservan");
});

test("cancelar un modal no anuncia ni aplica la recomendación", async () => {
  const ui = await browser(fixture()); await ui.open(); await ui.click("[data-draft-close]");
  assert.equal(ui.notice(), ""); assert.equal(ui.plan().selectedTransfers.length, 0); assert.doesNotMatch(ui.html(), /data-summary-transfer=/);
});

test("quitar todos y aplicar retira el aviso y los dos encabezados sin conservar un trasiego fantasma", async () => {
  const ui = await browser(fixture()); await ui.open(); await ui.apply(); assert.match(ui.notice(), /Trasiegos aplicados/);
  await ui.open(); await ui.click("[data-draft-toggle-editor]"); await ui.click("[data-draft-select-none]"); await ui.apply();
  assert.equal(ui.plan().selectedTransfers.length, 0); assert.equal(ui.notice(), ""); assert.doesNotMatch(ui.html(), /data-summary-transfer=/);
});

test("un plan obsoleto o una coincidencia condicional no aparece como trasiego aplicado", async () => {
  const conditional = fixture(); conditional.estimates = [];
  const ui = await browser(conditional); await ui.open();
  assert.equal(ui.plan().selectedTransfers.length, 0); assert.equal(ui.notice(), "");
  await ui.click("[data-draft-close]");
  ui.nodes.get("#equipmentEventStartAt").value = "2026-12-05T12:00";
  ui.run("renderEquipmentSummaryTransferNotice();document.querySelector('#equipmentInventoryTable').innerHTML=tableForEquipmentInventory(equipmentRowsSummary());");
  assert.equal(ui.notice(), ""); assert.doesNotMatch(ui.html(), /data-summary-transfer=/);
});
