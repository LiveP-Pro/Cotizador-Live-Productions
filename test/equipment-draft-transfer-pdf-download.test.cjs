"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Draft = require("../equipment-draft-logistics.js");
const { documentHarness, fixtureEvents, fixtureInventory, deferred, flush, copy } = require("./helpers/equipment-draft-transfer-harness.cjs");

function harness(options = {}) {
  const document = documentHarness(), requests = [], downloads = [], updates = [], responses = [], viewers = [];
  const query = document.querySelector;
  document.querySelector = selector => selector.startsWith("#") ? null : query(selector);
  const events = copy(options.events || fixtureEvents()), stock = fixtureInventory(), before = JSON.stringify({ events, stock });
  let permission = true, api;
  const estimates = options.estimates || [{ fromPlace: "Sede sintética", toPlace: "Sede sintética", travelMinutes: 0, handlingMinutes: 120 }];
  const createElement = document.createElement;
  document.createElement = tag => { const element = createElement(tag); if (tag === "a") element.click = () => downloads.push(element.download); return element; };
  const binary = (body = "%PDF-synthetic", type = "application/pdf", filename = "") => ({ ok: true, status: 200, blob: async () => new Blob([body]),
    headers: { get: name => name === "Content-Type" ? type : name === "Content-Disposition" ? filename : null } });
  const context = vm.createContext({ console, Intl, Date, Set, Map, Blob, AbortController, document, setTimeout() {},
    URL: { createObjectURL: () => "blob:synthetic-report", revokeObjectURL() {} },
    EquipmentIdentity: require("../equipment-identity.js"), EquipmentTransferPresentation: require("../equipment-transfer-presentation.js"),
    EquipmentLocation: require("../equipment-location.js"), EquipmentDraftSubstitutions: require("../equipment-draft-substitutions.js"),
    window: { LIVE_SESSION: { id: "synthetic" }, LiveAccess: { can: () => permission } },
    fetch: async (url, init) => {
      const request = { url, init, body: JSON.parse(init.body) }; requests.push(request);
      if (responses.length) return responses.shift()(request);
      if (request.body.mode !== "plan") return binary();
      const result = Draft.analyze(request.body.events, stock, { now: Date.parse("2026-11-23T12:00:00Z"), routeEstimates: request.body.routeEstimates,
        selectedTransferIds: request.body.selectedTransferIds, transferEdits: request.body.transferEdits, splitAuthorizedOrigins: request.body.splitAuthorizedOrigins });
      return { ok: true, status: 200, json: async () => result };
    } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "equipment-draft-transfers.js"), "utf8"), context);
  const create = context.EquipmentDraftTransfers.create;
  context.EquipmentDraftTransfers.create = options => { api = create(options); return api; };
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "equipment-planner.js"), "utf8"), context);
  const planner = context.EquipmentPlanner.create({ events: () => events, inventory: () => stock, range: () => ({ from: "2026-11-23", to: "2026-11-29" }),
    transferOptions: () => ({ routeEstimates: estimates }), updateEventDetails(patches) { updates.push(copy(patches)); },
    reportViewer: { open() { viewers.push("open"); }, close() {}, isOpen() { return false; } } });
  let topTransferButton;
  if (options.topTransfer) {
    const host = document.createElement("div"); host.innerHTML = '<button data-planner-download="transfer">Ver reporte de trasiegos</button>'; document.body.append(host);
    topTransferButton = host.querySelector("button"); planner.init();
  }
  const get = selector => document.querySelector(".equipment-draft-overlay")?.querySelector(selector);
  const click = async selector => { assert.ok(get(selector), selector); await get(selector).emit("click"); await flush(); };
  return { planner, get, click, topTransferButton, api: () => api, requests, downloads, updates, responses, viewers, binary, events, stock,
    setPermission: value => { permission = value; }, unchanged: () => assert.equal(JSON.stringify({ events, stock }), before) };
}

test("el acceso superior a reportes de trasiego abre las tarjetas individuales y no genera un documento combinado", async () => {
  const h = harness({ topTransfer: true }); await h.topTransferButton.emit("click"); await flush();
  assert.ok(h.get("[data-draft-routes]")); assert.ok(h.get('[data-draft-download="transfer"][data-draft-report-pair]'));
  assert.ok(h.requests.every(request => request.body.mode === "plan")); assert.equal(h.downloads.length, 0); assert.equal(h.viewers.length, 0); h.unchanged();
});

test("cada tarjeta descarga sus PDF con el borrador global exacto, sin abrir vistas ni aplicar trasiegos", async () => {
  const h = harness(); await h.planner.openTransfers();
  assert.match(h.get('[data-draft-download="transfer"]').textContent, /PDF de este trasiego/);
  assert.match(h.get('[data-draft-download="completion"]').textContent, /PDF de equipo pendiente/);
  assert.equal(h.get('[data-draft-download="used"]'), null, 'el equipo que viaja ya está en el PDF de trasiego');
  assert.match(h.get('[data-draft-download="unused"]').textContent, /PDF de equipo no utilizado/);
  for (const kind of ["transfer", "unused", "completion"]) {
    const mode = ["used", "unused"].includes(kind) ? "transfer" : kind;
    await h.click(`[data-draft-download="${kind}"]`);
    const request = h.requests.at(-1), calculated = h.requests.at(-2);
    assert.equal(request.body.mode, mode); assert.equal(request.body.format, "pdf");
    assert.equal(request.body.transferReportView, ["used", "unused"].includes(kind) ? kind : undefined);
    assert.equal(calculated.body.mode, "plan"); assert.equal(request.init.credentials, "same-origin");
    for (const field of ["events", "selectedTransferIds", "transferEdits", "routeEstimates", "splitAuthorizedOrigins"])
      assert.deepEqual(request.body[field], calculated.body[field]);
    assert.deepEqual(copy(request.body.transferReportPair), { fromEventId: "event-0", toEventId: "event-1" });
    assert.match(request.body.reportSnapshotId, /^draft-snapshot-/);
    assert.equal(request.body.selectedTransferIds.length, 2);
    assert.deepEqual(copy(h.api().selection().selectedTransferIds), []);
  }
  assert.equal(new Set(h.downloads).size, 3);
  assert.ok(h.downloads.every(name => /\.pdf$/.test(name)));
  assert.deepEqual(h.viewers, []); assert.deepEqual(h.updates, []); h.unchanged();
  assert.match(h.get("[data-draft-status]").textContent, /No se aplicaron cambios/);
});

test("las recomendaciones sin tiempos confirmados se pueden exportar sin convertirlas en trasiegos elegidos", async () => {
  const events = fixtureEvents(); events.forEach((event, index) => { event.place = `Sede ${index}`; });
  const h = harness({ events, estimates: [] }); await h.planner.openTransfers();
  assert.equal(h.get("[data-draft-apply]").textContent, "Guardar y aplicar trasiego");
  assert.match(h.get("[data-draft-routes]").textContent, /verificar traslado/i);
  await h.click('[data-draft-download="transfer"]'); await h.click('[data-draft-download="completion"]');
  assert.ok(h.requests.filter(request => request.body.format === "pdf").every(request => request.body.selectedTransferIds.length === 0));
  assert.equal(h.downloads.length, 2); assert.deepEqual(h.updates, []); h.unchanged();
});

test("descargar recoge cantidad, nota y tiempo editados sin pulsar Revisar cambio", async () => {
  const h = harness(); await h.planner.openTransfers(); await h.click("[data-draft-toggle-editor]");
  h.get('[data-draft-quantity="0"]').value = "1";
  h.get('[data-draft-note="0"]').value = "Primero en el camión";
  h.get('[data-draft-travel="0"]').value = "10";
  await h.click('[data-draft-download="completion"]');
  const request = h.requests.at(-1).body;
  assert.equal(request.mode, "completion"); assert.equal(request.transferEdits[0].quantity, 1);
  assert.equal(request.transferEdits[0].note, "Primero en el camión"); assert.equal(request.routeEstimates[0].travelMinutes, 10);
  assert.equal(h.downloads.length, 1); assert.deepEqual(h.updates, []); h.unchanged();
  await h.click("[data-draft-close]"); assert.equal(h.api().isOpen(), false); assert.deepEqual(copy(h.api().selection().selectedTransferIds), []);
});

test("errores de cantidad, permisos o fuente cambiada bloquean la descarga y conservan los datos", async () => {
  for (const scenario of ["quantity", "permission", "source"]) {
    const h = harness(); await h.planner.openTransfers(); await h.click("[data-draft-toggle-editor]");
    const before = h.requests.length;
    if (scenario === "quantity") h.get('[data-draft-quantity="0"]').value = "99";
    if (scenario === "permission") h.setPermission(false);
    if (scenario === "source") h.events[0].place = "Cambio externo";
    await h.click('[data-draft-download="transfer"]');
    assert.equal(h.requests.length, before); assert.equal(h.downloads.length, 0); assert.deepEqual(h.updates, []);
    assert.equal(h.get('[data-draft-download="transfer"]').disabled, false);
  }
});

test("cerrar durante recálculo o descarga impide exportar una respuesta descartada", async () => {
  for (const stage of ["calculate", "download"]) {
    const h = harness(); await h.planner.openTransfers();
    const gate = deferred();
    h.responses.push(request => {
      if (stage === "calculate") return gate.promise;
      const result = Draft.analyze(request.body.events, h.stock, { now: Date.parse("2026-11-23T12:00:00Z"), routeEstimates: request.body.routeEstimates,
        selectedTransferIds: request.body.selectedTransferIds, transferEdits: request.body.transferEdits });
      h.responses.push(() => gate.promise); return { ok: true, status: 200, json: async () => result };
    });
    const pending = h.click('[data-draft-download="transfer"]'); await flush();
    const last = h.requests.at(-1);
    assert.equal(last.body.mode, stage === "calculate" ? "plan" : "transfer");
    assert.equal(h.get('[data-draft-download="completion"]').disabled, true);
    h.api().close();
    if (stage === "download") assert.equal(last.init.signal.aborted, true);
    gate.resolve(stage === "calculate" ? { ok: false, status: 503, json: async () => ({ error: "Descartado" }) } : h.binary());
    await pending;
    assert.equal(h.downloads.length, 0); assert.deepEqual(h.updates, []); assert.equal(h.api().isOpen(), false); h.unchanged();
  }
});

test("un error HTTP, un HTML o un PDF inválido no se descarga y se puede reintentar", async () => {
  for (const kind of ["gateway", "html", "invalid", "conflict"]) {
    const h = harness(); await h.planner.openTransfers();
    h.responses.push(request => {
      const result = Draft.analyze(request.body.events, h.stock, { now: Date.parse("2026-11-23T12:00:00Z"), routeEstimates: request.body.routeEstimates,
        selectedTransferIds: request.body.selectedTransferIds, transferEdits: request.body.transferEdits });
      h.responses.push(() => kind === "gateway" || kind === "conflict"
        ? { ok: false, status: kind === "conflict" ? 409 : 502, json: async () => ({ error: "Plan cambió; vuelva a descargar" }) }
        : h.binary("<html>Error</html>", kind === "html" ? "text/html" : "application/pdf"));
      return { ok: true, status: 200, json: async () => result };
    });
    await h.click('[data-draft-download="transfer"]'); assert.equal(h.downloads.length, 0);
    assert.equal(h.get('[data-draft-download="transfer"]').disabled, false);
    assert.match(h.get("[data-draft-status]").textContent, /Plan cambió|archivo esperado|PDF válido/);
    await h.click('[data-draft-download="transfer"]'); assert.equal(h.downloads.length, 1); h.unchanged();
  }
});

test("reiniciar o cambiar datos o permisos durante la exportación descarta el archivo anterior", async () => {
  for (const scenario of ["reset", "source", "permission"]) {
    const h = harness(); await h.planner.openTransfers();
    const gate = deferred();
    h.responses.push(request => {
      const result = Draft.analyze(request.body.events, h.stock, { now: Date.parse("2026-11-23T12:00:00Z"), routeEstimates: request.body.routeEstimates,
        selectedTransferIds: request.body.selectedTransferIds, transferEdits: request.body.transferEdits });
      h.responses.push(() => gate.promise); return { ok: true, status: 200, json: async () => result };
    });
    const pending = h.click('[data-draft-download="completion"]'); await flush();
    const request = h.requests.at(-1); assert.equal(request.body.mode, "completion");
    const before = h.requests.length;
    if (scenario === "reset") { h.planner.reset(); assert.equal(request.init.signal.aborted, true); }
    if (scenario === "source") h.events[0].place = "Otro lugar";
    if (scenario === "permission") h.setPermission(false);
    gate.resolve(h.binary()); await pending;
    assert.equal(h.downloads.length, 0); assert.equal(h.requests.length, before); assert.deepEqual(h.updates, []);
    if (scenario !== "reset") assert.match(h.get("[data-draft-status]").textContent, /cambió/);
  }
});

test("los nombres de archivo inválidos o mal codificados usan un nombre PDF seguro", async () => {
  for (const filename of ["attachment; filename*=UTF-8''%ZZ", 'attachment; filename="error.html"', 'attachment; filename="../trasiego.pdf"']) {
    const h = harness(); await h.planner.openTransfers();
    h.responses.push(request => {
      const result = Draft.analyze(request.body.events, h.stock, { now: Date.parse("2026-11-23T12:00:00Z"), routeEstimates: request.body.routeEstimates,
        selectedTransferIds: request.body.selectedTransferIds, transferEdits: request.body.transferEdits });
      h.responses.push(() => h.binary("%PDF-synthetic", "application/pdf", filename));
      return { ok: true, status: 200, json: async () => result };
    });
    await h.click('[data-draft-download="transfer"]'); assert.equal(h.downloads.length, 1);
    assert.match(h.downloads[0], /\.pdf$/); assert.doesNotMatch(h.downloads[0], /[\\/]/); h.unchanged();
  }
});


test("los tres PDF de cada par se descargan separados y el pie no ofrece reportes combinados", async () => {
  const h = harness(); await h.planner.openTransfers();
  const overlay = h.get('.equipment-draft-dialog');
  const cards = overlay.querySelectorAll('[data-draft-recommendation]');
  assert.equal(cards.length, 2);
  assert.equal(overlay.querySelector('footer').querySelectorAll('[data-draft-download]').length, 0);
  for (let pair = 0; pair < cards.length; pair++) {
    for (const mode of ['transfer', 'completion', 'unused']) {
      await h.click(`[data-draft-download="${mode}"][data-draft-report-pair="${pair}"]`);
      const request = h.requests.at(-1).body;
      assert.equal(request.mode, mode === 'unused' ? 'transfer' : mode);
      assert.equal(request.transferReportView, mode === 'unused' ? 'unused' : undefined);
      assert.equal(request.format, 'pdf');
      assert.deepEqual(copy(request.transferReportPair), { fromEventId: `event-${pair}`, toEventId: `event-${pair+1}` });
      assert.equal(request.selectedTransferIds.length, 2);
      assert.match(request.reportSnapshotId, /^draft-snapshot-/);
    }
  }
  assert.equal(h.downloads.length, 6);
  assert.equal(new Set(h.downloads).size, 6, 'cada tipo y tramo debe tener un nombre independiente');
  assert.deepEqual(h.updates, []); assert.deepEqual(h.viewers, []); h.unchanged();
});
