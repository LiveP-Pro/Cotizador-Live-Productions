"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const Draft = require("../equipment-draft-logistics.js");
const copy = value => JSON.parse(JSON.stringify(value));
const flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };
const falseScheduleRequest = /(?:complete|corrija|revise|faltan?).{0,90}(?:horarios|montaje|finalizaci[oó]n|regreso a bodega)/i;

// Fresh synthetic input only: no production workbook, previous catalog,
// saved inventory, real account or event session is loaded by these tests.
function fixture(itemType = "equipo", quantity = 2) {
  const item = { id: "reason-current-unit", name: "Unidad portátil para observaciones", category: "Prueba actual", itemType, quantity };
  const inventory = { savedAt: "fresh-observation-audit", state: { items: [item], movements: [] } };
  const event = (id = "reason-event", day = "05", amount = 5) => ({ id, status: "draft", snapshotLocked: true, name: `Evento sintético ${id}`, place: `Ubicación sintética ${id}`, date: `2026-12-${day}`,
    setupApplies: true, setupAt: `2026-12-${day}T08:00`, startAt: `2026-12-${day}T12:00`, endAt: `2026-12-${day}T18:00`, teardownAt: `2026-12-${day}T19:00`, equipmentInAt: `2026-12-${day}T22:00`,
    sourceCells: [{ ref: `${id}!A1`, value: amount }, { ref: `${id}!B1`, value: item.name }, { ref: `${id}!A2`, value: 0 }],
    sections: [{ title: item.category, notes: ["  Nota original que debe permanecer  "], items: [
      { warehouseInventoryId: item.id, description: item.name, quantity: amount },
      { description: "Referencia cero literal sin solicitar", quantity: 0, sourceCells: [{ ref: `${id}!A2`, value: 0 }] }
    ] }] });
  return { inventory, events: [event()], event };
}

// Exercise the current bridge, current summary renderer and real engine. The
// delayed HTTP boundary lets us distinguish a pending request from bad hours.
function browser(input) {
  const pending = [], calls = [], nodes = new Map();
  const element = () => ({ value: "", textContent: "", innerHTML: "", disabled: false, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, setAttribute() {}, removeAttribute() {}, querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; } });
  for (const suffix of ["InventoryTable", "SummaryTransferNotice", "PlannerOverview", "PlannerPending", "PlannerSummary", "PlannerStatus", "EventPlace", "EventName", "EventType", "EventDate", "EventSetupAt", "EventSetupApplies", "EventStartAt", "EventEndAt", "EventInAt", "EventResponsible", "Notes"]) nodes.set(`#equipment${suffix}`, element());
  const context = vm.createContext({ console, URL, Blob, Intl, Date, Map, Set, JSON, Math, Number, String, Object, Array, RegExp, Promise,
    setTimeout() {}, setInterval() {}, clearInterval() {}, clearTimeout() {}, addEventListener() {}, requestAnimationFrame(callback) { callback(); },
    location: { protocol: "http:", hash: "#requerimiento-equipo" }, requerimientoEquipoCatalog: { services: {}, groups: [] }, requerimientoEquipoInventory: { categories: [] },
    document: { querySelector: selector => nodes.get(selector) || null, querySelectorAll: () => [], addEventListener() {}, dispatchEvent() {} },
    fetch: async (url, init) => new Promise(resolve => { const body = JSON.parse(init.body); calls.push(body); pending.push({ body, resolve }); }) });
  context.window = context;
  const run = source => vm.runInContext(source, context);
  for (const file of ["equipment-identity.js", "equipment-document-audit.js", "equipment-transfer-presentation.js", "equipment-draft-transfers.js", "equipment-planner.js", "equipment.js"]) run(fs.readFileSync(require.resolve(`../${file}`), "utf8"));
  context.fixture = copy({ inventory: input.inventory, events: input.events });
  run(`applyEquipmentWarehouseInventoryPayload(fixture.inventory); equipmentState.events=fixture.events; equipmentPlanEventIds=new Set(fixture.events.map(event=>event.id)); equipmentSharedWorkspace.enabled=true; equipmentSharedWorkspace.dirty=true;
    equipmentState.selectedEventId=equipmentState.events[0].id; restoreEquipmentEventSnapshot(equipmentState.events[0]); populateEquipmentEventFields(equipmentState.events[0]); initEquipmentPlannerBridge();
    document.querySelector('#equipmentInventoryTable').innerHTML=tableForEquipmentInventory(equipmentRowsSummary());`);
  return { run, calls, nodes, context, html: () => nodes.get("#equipmentInventoryTable").innerHTML,
    observations: () => copy(run(`equipmentRowsSummary().filter(row=>row.type==='item').map(row=>({description:row.description,quantity:row.quantity,eventQuantities:[...row.eventQuantities],pending:equipmentSharedPlanningPending(row.sharedPlanning),plan:row.sharedPlanning||null,automatic:equipmentInventoryAutomaticObservationFor(row),combined:equipmentInventoryCombinedObservationFor(row)}))`)),
    async finish(options = {}, transform = plan => plan) { assert.ok(pending.length); const request = pending.shift(); const plan = Draft.analyze(request.body.events, input.inventory, { ...request.body, ...options, now: Date.parse("2026-12-04T12:00:00Z") }); request.resolve({ ok: true, status: 200, json: async () => copy(transform(plan)) }); await flush(); return plan; },
    async fail() { assert.ok(pending.length); pending.shift().resolve({ ok: false, status: 503, json: async () => ({ error: "No se pudo consultar el inventario de prueba." }) }); await flush(); } };
}
const requested = ui => ui.observations().find(row => row.eventQuantities.some(([, amount]) => amount > 0));

test("observaciones: horarios completos con identidad ambigua piden identificar la referencia, no volver a llenar horas", async () => {
  const input = fixture(); input.inventory.state.items.push({ ...input.inventory.state.items[0], id: "reason-another-physical-unit" });
  delete input.events[0].sections[0].items[0].warehouseInventoryId;
  const ui = browser(input), plan = await ui.finish(), row = requested(ui);
  assert.equal(plan.rows.find(entry => entry.demand > 0).pendingIdentification, true);
  assert.match(row.automatic, /identif|vincul|referencia.*(?:inventario|contabilidad)|ambig/i);
  assert.doesNotMatch(row.automatic, falseScheduleRequest); assert.equal(row.plan.rental, null); assert.equal(row.plan.purchase, null);
});

test("observaciones: un tipo sospechoso con horarios completos explica la clasificación en Contabilidad", async () => {
  const input = fixture("consumible"); input.inventory.state.items[0].name = "Consola digital de prueba para clasificación";
  input.events[0].sections[0].items[0].description = input.inventory.state.items[0].name;
  const ui = browser(input), plan = await ui.finish(), row = requested(ui);
  assert.equal(plan.rows.find(entry => entry.demand > 0).pendingClassification, true);
  assert.match(row.automatic, /clasific|tipo|consumible|reutiliz/i); assert.doesNotMatch(row.automatic, falseScheduleRequest);
  assert.equal(row.plan.rental, null); assert.equal(row.plan.purchase, null);
});

test("observaciones: una selección anterior inválida señala el trasiego y conserva el faltante pendiente", async () => {
  const ui = browser(fixture()), plan = await ui.finish({ selectedTransferIds: ["draft-transfer-00000000000000000000000000000000"] }), row = requested(ui);
  assert.equal(plan.invalidSelections[0].code, "proposal_unavailable"); assert.equal(row.pending, true);
  assert.match(row.automatic, /selecci[oó]n|trasiego|ruta/i); assert.doesNotMatch(row.automatic, falseScheduleRequest);
  assert.equal(row.plan.rental, null); assert.equal(row.plan.purchase, null);
});

test("observaciones: rutas físicas incompatibles explican las existencias y no inventan una falta de horario", async () => {
  const input = fixture("equipo", 1); input.events = [input.event("first", "05", 1), input.event("next", "06", 1), input.event("parallel", "05", 1), input.event("next-parallel", "06", 1)];
  input.events.forEach(event => { event.equipmentInAt = "2026-12-09T22:00"; });
  const transfer = (id, fromEventId, toEventId) => ({ id, fromEventId, toEventId, status: "confirmed", travelMinutes: 30, handlingMinutes: 30, items: [{ warehouseInventoryId: input.inventory.state.items[0].id, quantity: 1 }] });
  const ui = browser(input), plan = await ui.finish({ transfers: [transfer("first-next", "first", "next"), transfer("parallel-next", "parallel", "next-parallel")] }), row = requested(ui);
  assert.equal(plan.rows[0].planning.physicalConflict, true); assert.equal(row.pending, true);
  assert.match(row.automatic, /f[ií]sic|existencia|movimiento|salida/i); assert.doesNotMatch(row.automatic, falseScheduleRequest);
  assert.equal(row.plan.rental, null); assert.equal(row.plan.purchase, null);
});

test("observaciones: bloqueo actual del inventario transmite su causa real sin pedir horarios ya completos", async () => {
  const input = fixture(), ui = browser(input);
  await ui.finish({ inventoryBlockReasons: [{ warehouseInventoryId: input.inventory.state.items[0].id, reason: "La devolución física del lote de prueba debe comprobarse en Contabilidad." }] });
  const row = requested(ui); assert.equal(row.pending, true);
  assert.match(row.automatic, /devoluci[oó]n f[ií]sica/i); assert.doesNotMatch(row.automatic, falseScheduleRequest);
});

test("observaciones: esperar el cálculo o recibir un fallo HTTP no significa que falten horarios", async () => {
  const ui = browser(fixture());
  const waiting = requested(ui); assert.equal(waiting.pending, true); assert.match(waiting.automatic, /calcul|plan|consult|verific/i); assert.doesNotMatch(waiting.automatic, falseScheduleRequest);
  await ui.fail(); const failed = requested(ui); assert.equal(failed.pending, true);
  assert.match(failed.automatic, /calcul|plan|consult|verific/i); assert.doesNotMatch(failed.automatic, falseScheduleRequest);
  assert.doesNotMatch(ui.html(), />RENTA<|>COMPRA</);
});

test("observaciones: una respuesta sin correspondencia única del equipo queda por verificar, no por falta de fechas", async () => {
  const ui = browser(fixture()); await ui.finish({}, plan => ({ ...plan, rows: [...plan.rows, copy(plan.rows.find(row => row.demand > 0))] }));
  const row = requested(ui); assert.equal(row.pending, true);
  assert.match(row.automatic, /c[aá]lcul|plan|verific|correspond|coincid|ambig|asociar/i);
  assert.doesNotMatch(row.automatic, falseScheduleRequest); assert.doesNotMatch(ui.html(), />RENTA<|>COMPRA</);
});

test("observaciones: el faltante reutilizable verificado indica Renta con su cantidad real", async () => {
  const ui = browser(fixture()), plan = await ui.finish(), row = requested(ui);
  assert.equal(plan.rows[0].rental, 3); assert.equal(plan.rows[0].purchase, 0); assert.equal(row.pending, false);
  assert.match(row.automatic, /^RENTA: faltan 3\b/); assert.doesNotMatch(row.automatic, /compra/i);
  assert.match(ui.html(), />RENTA</);
});

test("observaciones: consumibles de fechas separadas acumulan compra y nunca muestran renta", async () => {
  const input = fixture("consumible"); input.events.push(input.event("second-consumption", "07", 5));
  input.events.forEach(event => { event.sections[0].items[0].procurementChoice = "rent"; });
  const ui = browser(input), plan = await ui.finish(), row = requested(ui);
  assert.equal(plan.rows.find(entry => entry.demand > 0).purchase, 8); assert.equal(plan.rows.find(entry => entry.demand > 0).rental, 0); assert.equal(row.pending, false);
  assert.match(row.automatic, /^COMPRA: faltan 8\b/); assert.doesNotMatch(row.automatic, /renta|rentar/i);
  assert.match(ui.html(), />COMPRA</); assert.doesNotMatch(ui.html(), />RENTA</);
});

test("observaciones: horarios realmente incompletos explican la causa y la renta permanece provisional", async () => {
  const input = fixture(); input.events[0].equipmentInAt = "";
  const ui = browser(input), plan = await ui.finish(), row = requested(ui), planned = plan.rows.find(entry => entry.demand > 0);
  assert.equal(planned.rentalProvisional, true); assert.equal(planned.pendingLogistics, true); assert.equal(row.pending, true);
  assert.match(row.automatic, /provisional|pendiente/i); assert.match(row.automatic, /horario|regreso|montaje|finalizaci[oó]n/i);
  assert.equal(planned.rental, 3); assert.equal(planned.reusedUnits, 0); assert.equal(plan.selectedTransfers.length, 0);
});

test("observaciones: notas manuales, celdas originales y cantidad cero se conservan sin sumar otra demanda", async () => {
  const input = fixture(), original = JSON.stringify({ inventory: input.inventory, events: input.events }), ui = browser(input);
  ui.run(`equipmentState.observations.set(equipmentRowsSummary().find(row=>row.type==='item'&&row.eventQuantities.get('reason-event')>0).key,'  Nota manual de carga <íntegra>  ');`);
  await ui.finish(); const row = requested(ui);
  assert.match(row.combined, /Nota manual de carga <íntegra>/); assert.match(row.combined, /\brenta\b/i);
  assert.equal(ui.run("[...equipmentState.observations.values()][0]"), "  Nota manual de carga <íntegra>  ");
  assert.equal(JSON.stringify({ inventory: input.inventory, events: input.events }), original);
  assert.equal(ui.run("equipmentState.events[0].sections[0].items[1].quantity"), 0);
  assert.equal(ui.run("equipmentState.events[0].sourceCells[2].value"), 0);
  assert.equal(ui.run("equipmentState.events[0].sections[0].notes[0]"), "  Nota original que debe permanecer  ");
  const zero = ui.observations().find(entry => entry.description === "Referencia cero literal sin solicitar");
  assert.ok(zero); assert.equal(zero.quantity, 0); assert.equal(zero.pending, false); assert.doesNotMatch(zero.automatic, /renta|compra|complete|corrija/i);
});
