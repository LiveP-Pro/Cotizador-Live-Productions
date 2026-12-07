"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), vm = require("node:vm");
const Reporting = require("../equipment-reporting.cjs");
const { createHarness } = require("./helpers/equipment-server-harness.cjs");

// Fresh QA input: no production catalog, files, accounts or inventory.
function fixture() {
  const names = { audio: 'Audio <QA>', light: 'Luz "QA"', cable: 'Cable QA', tape: 'Consumible QA' };
  const inventory = { savedAt: 'pair-report-synthetic-current', state: { datasetId: 'pair-report-qa', movements: [],
    items: Object.entries(names).map(([id, name]) => ({ id, name, quantity: 30, itemType: id === 'tape' ? 'consumible' : 'equipo' })) } };
  const event = (id, day, amounts) => ({ id, name: `Cliente ${id}`, place: `Lugar ${id}`, date: `2026-12-${day}`,
    setupAt: `2026-12-${day}T08:00`, startAt: `2026-12-${day}T12:00`, endAt: `2026-12-${day}T20:00`, equipmentInAt: '2026-12-15T12:00',
    sections: [{ title: 'Equipos', items: Object.entries(amounts).map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, quantity, description: names[warehouseInventoryId] })) }] });
  const events = [event('principal', 10, { audio: 4, light: 1 }), event('complemento', 10, { audio: 2, cable: 3 }),
    event('destino', 11, { audio: 5, cable: 3, light: 4, tape: 2 }), event('otro-destino', 11, { audio: 1 })];
  const routeEstimates = events.flatMap(from => events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })));
  const payload = { events, routeEstimates };
  const preview = Reporting.createEquipmentTransferReportModel(payload, inventory);
  const select = (from, to, id) => preview.draftLogistics.candidates.find(route => route.fromEventId === from && route.toEventId === to && route.warehouseInventoryId === id)?.id;
  const routes = [select('principal', 'destino', 'audio'), select('complemento', 'destino', 'audio'), select('complemento', 'destino', 'cable')];
  assert.ok(routes.every(Boolean));
  return { inventory, payload, routes, select };
}
const pair = (from = 'principal', to = 'destino') => ({ fromEventId: from, toEventId: to });
function report(input, scope, patch = {}) {
  return Reporting.createEquipmentTransferReportModel({ ...input.payload, selectedTransferIds: input.routes,
    transferEdits: [{ id: input.routes[0], quantity: 3 }], transferReportPair: scope, ...patch }, input.inventory);
}
function rows(markup, className) { return markup.match(new RegExp(`<table class="${className}">([\\s\\S]*?)<\\/table>`))?.[1] || ''; }

test('cada uno de los cuatro PDF contiene un único par aunque el plan tenga orígenes complementarios', () => {
  const input = fixture(), before = JSON.stringify(input.payload);
  for (const [from, scope] of [['principal', pair()], ['complemento', pair('complemento')]]) {
    const model = report(input, scope), snapshot = JSON.stringify(model);
    for (const [mode, kind] of [['transfer', 'transfer-card'], ['completion', 'completion-card'], ['unused', 'unused-card'], ['used', 'used-card']]) {
      const markup = Reporting.renderEquipmentReportHtml({ ...model, transferReportView: ['unused', 'used'].includes(mode) ? mode : '' }, ['unused', 'used'].includes(mode) ? 'transfer' : mode);
      assert.equal((markup.match(new RegExp(`class="${kind}"`, 'g')) || []).length, 1);
      assert.match(markup, new RegExp(`Cliente ${from} · Lugar ${from}`));
      assert.match(markup, /Cliente destino · Lugar destino/);
      assert.doesNotMatch(markup, new RegExp(`Cliente ${from === 'principal' ? 'complemento' : 'principal'} · Lugar`));
      assert.doesNotMatch(markup, /Cliente otro-destino/);
      if (mode === 'transfer') {
        assert.doesNotMatch(markup, /Equipo adicional para completar|Equipo que no se utilizará/);
        assert.match(rows(markup, 'transfer-items'), new RegExp(`<td class="number">${from === 'principal' ? 3 : 2}<\\/td><td>Audio &lt;QA&gt;`));
      }
      if (mode === 'completion') {
        const pending = rows(markup, 'completion-items');
        assert.doesNotMatch(pending, /Audio &lt;QA&gt;|Cable QA/);
        assert.match(pending, /<td class="number">4<\/td><td>Luz &quot;QA&quot;/);
        assert.doesNotMatch(pending, /Consumible QA/);
      }
    }
    assert.equal(JSON.stringify(model), snapshot);
  }
  assert.equal(JSON.stringify(input.payload), before);
});

test('el sobrante de un par descuenta las otras salidas aceptadas del mismo origen', () => {
  const input = fixture(), other = input.select('principal', 'otro-destino', 'audio');
  assert.ok(other);
  const model = report(input, pair(), { selectedTransferIds: [...input.routes, other], splitAuthorizedOrigins: ['principal'],
    transferEdits: [{ id: input.routes[0], quantity: 2 }, { id: other, quantity: 1 }] });
  const markup = Reporting.renderEquipmentUnusedTransferReportHtml(model), unused = rows(markup, 'unused-items');
  assert.match(unused, /<td class="number">1<\/td><td>Audio &lt;QA&gt;/);
  assert.match(unused, /<td class="number">1<\/td><td>Luz &quot;QA&quot;/);
  assert.doesNotMatch(markup, /Cliente otro-destino/);
  assert.match(markup, /El equipo enviado por otro tramo no se cuenta como sobrante/);
});

test('un PDF de alternativa no elegida conserva el saldo condicional y no inventa llegadas', () => {
  const input = fixture(), model = report(input, pair('principal', 'otro-destino'));
  const before = JSON.stringify(model);
  const markup = Reporting.renderEquipmentCompletionReportHtml(model);
  assert.match(markup, /Adicional si se realiza el trasiego propuesto/);
  assert.doesNotMatch(markup, /Cliente complemento|Cliente destino ·/);
  assert.match(markup, /No hace falta equipo adicional/);
  assert.equal(JSON.stringify(model), before);
  assert.equal(model.draftLogistics.selectedTransfers.some(route => route.toEventId === 'otro-destino'), false);
});

test('todos los tipos de PDF rechazan pares propios, inexistentes o que saltan días', () => {
  const input = fixture();
  for (const scope of [pair('principal', 'principal'), pair(' principal ', 'principal'), pair('principal', 'missing'), { fromEventId: {}, toEventId: 'destino' }]) {
    assert.throws(() => report(input, scope), error => error.statusCode === 400);
  }
  const model = report(input, pair('principal', 'complemento'));
  for (const mode of ['transfer', 'completion', 'unused', 'used']) {
    assert.throws(() => Reporting.renderEquipmentReportHtml({ ...model, transferReportView: ['unused', 'used'].includes(mode) ? mode : '' }, ['unused', 'used'].includes(mode) ? 'transfer' : mode), error => error.statusCode === 400);
  }
});

function serverFunction(name) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm')), end = source.indexOf('\n}', start);
  assert.ok(start >= 0 && end > start); return source.slice(start, end + 2);
}
test('el endpoint exporta los cuatro documentos por separado con snapshot completo y sin movimientos', async t => {
  const h = createHarness(t), input = fixture(), printed = []; h.write('warehouseInventoryPath', input.inventory);
  Object.assign(h.api, Reporting, { os, async generatePdf(markup, target) { printed.push(markup); await fs.promises.writeFile(target, '%PDF-synthetic-pair'); },
    equipmentEventStore: { readEvents: () => ({ events: [], transfers: [], revision: 0 }) } });
  vm.runInContext(serverFunction('downloadProvisionalEquipmentReport'), h.api);
  const before = fs.readFileSync(h.paths.warehouseInventoryPath), files = fs.readdirSync(h.dir).sort();
  for (const from of ['principal', 'complemento']) {
    const model = report(input, pair(from)), request = { ...input.payload, selectedTransferIds: input.routes,
      transferEdits: [{ id: input.routes[0], quantity: 3 }], transferReportPair: pair(from), reportSnapshotId: model.draftLogistics.snapshotId, format: 'pdf' };
    for (const kind of ['transfer', 'completion', 'unused', 'used']) {
      const response = await h.dispatch('POST', '/api/cuadros-equipo/reportes/provisional', { ...request, mode: ['unused', 'used'].includes(kind) ? 'transfer' : kind, ...(['unused', 'used'].includes(kind) ? { transferReportView: kind } : {}) });
      assert.equal(response.statusCode, 200, response.body.toString());
      assert.equal(response.headers['Content-Type'], 'application/pdf');
      assert.match(printed.at(-1), new RegExp(`Cliente ${from} · Lugar ${from}`));
      assert.doesNotMatch(printed.at(-1), new RegExp(`Cliente ${from === 'principal' ? 'complemento' : 'principal'} · Lugar`));
    }
  }
  assert.equal(printed.length, 8);
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), before);
  assert.deepEqual(fs.readdirSync(h.dir).sort(), files);
});
