const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const flush = () => new Promise(setImmediate);
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function sourceBetween(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `Real application source block is present: ${start}`);
  return source.slice(from, to);
}
function fakeClock() {
  let now = 0, nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms = 0) { const id = nextId++; timers.set(id, { at: now + Number(ms), fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn(); await flush();
      }
      now = end; await flush();
    },
    get size() { return timers.size; }
  };
}
function fileSystem() {
  const events = [];
  const blobs = new Map();
  const handle = {
    name: 'Cotizaciones liveproductionsgt',
    async queryPermission() { events.push('queryPermission'); return 'granted'; },
    async requestPermission() { events.push('requestPermission'); return 'granted'; },
    async getFileHandle(name) {
      events.push(`get:${name}`);
      return { async createWritable() {
        events.push(`create:${name}`);
        return {
          async write(blob) { events.push(`write:${name}`); blobs.set(name, blob); },
          async close() { events.push(`close:${name}`); },
          async abort() { events.push(`abort:${name}`); }
        };
      } };
    }
  };
  return { handle, events, blobs };
}
function harness(options = {}) {
  const clock = fakeClock();
  const files = fileSystem();
  const statuses = [], requests = [], rendered = [], actionGuards = [], opened = [], stored = [];
  const state = { history: 0, confirmations: 0, picked: 0, login: 0, form: {
    quoteNumber: '10760', clientName: 'Cliente inicial', clientPhone: '55550000', packageName: 'Paquete inicial',
    packageId: 'synthetic', packageItems: [[1, 'Equipo inicial', 100]], totals: { grandTotal: 100 }
  } };
  const saved = { id: 41, fileName: 'Coti-10760.pdf', pdfUrl: '/cotizaciones-generadas/Coti-10760.pdf', nextNumber: '10761' };
  const element = () => ({ textContent: '', disabled: false, classList: { add() {}, remove() {}, toggle() {} } });
  const elements = { topSaveButton: element(), driveSaveStatus: element(), localFolderStatus: element(), lastSavedActions: element(), fields: { quoteNumber: { get value() { return state.form.quoteNumber; } } } };
  const h = {
    AbortController, DOMException, Response, Blob, URL, URLSearchParams, console,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    editingQuoteId: null, quoteContextVersion: 0, quoteSaveOperation: null, lastSavedQuoteSnapshot: null,
    batchState: { saving: false },
    elements, isLocalServerAvailable: () => true,
    showLogin() { state.login++; },
    setDriveStatus(message, type = '') { statuses.push({ message, type }); elements.driveSaveStatus.textContent = message; },
    setLocalFolderStatus(message, type = '') { elements.localFolderStatus.textContent = message; },
    normalizedSearchText: text => String(text).toLowerCase().trim(),
    isPreferredLocalPdfFolderName: name => name === 'Cotizaciones liveproductionsgt',
    absoluteAppUrl: url => new URL(url, 'https://cotizador.example').href,
    cleanFilePart: (value, fallback) => String(value || fallback),
    quoteCode: () => state.form.quoteNumber,
    quoteNumberValue: () => state.form.quoteNumber,
    buildPdfFileName: () => `Coti-${state.form.quoteNumber}-${state.form.clientName}.pdf`,
    buildQuoteData: () => ({ ...state.form }),
    cloneQuoteData: data => JSON.parse(JSON.stringify(data)),
    parseStoredNumber: value => /^\d+$/.test(value || '') ? BigInt(value) : null,
    quoteStorageKeys: { currentNumber: 'number', currentDate: 'date' },
    todayIso: () => '2026-11-30',
    writeStoredValue: (key, value) => stored.push({ key, value }),
    clearLastSavedActions() { rendered.length = 0; actionGuards.length = 0; },
    renderLastSavedActions(record, isCurrent) { rendered.push(record); actionGuards.push(isCurrent); },
    openPdf(record) { opened.push(record); },
    setEditingQuote(record) { h.editingQuoteId = Number(record.id) || null; },
    fetchHistory: async () => { state.history++; },
    readCssText: () => '',
    imageToDataUri: async () => 'data:image/png;base64,c3ludGhldGlj',
    document: {
      querySelector(selector) {
        assert.equal(selector, '#quoteDocument');
        return { cloneNode() {
          const html = `<div id="quoteDocument" class="quote-document">${state.form.clientName}:${state.form.packageItems[0][1]}:${state.form.totals.grandTotal}</div>`;
          return { outerHTML: html, querySelectorAll: () => [] };
        } };
      },
      querySelectorAll: () => [{ closest: () => null }]
    },
    window: {
      location: { origin: 'https://cotizador.example', protocol: 'https:' },
      confirm() { state.confirmations++; return true; },
      showDirectoryPicker: async () => { state.picked++; return files.handle; },
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout
    },
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init });
      if (String(url).startsWith('/api/')) return new Response(JSON.stringify(saved));
      return { ok: true, blob: async () => new Blob(['synthetic PDF'], { type: 'application/pdf' }) };
    }
  };
  vm.createContext(h);
  vm.runInContext([
    sourceBetween('function clearEditingQuote(', 'async function startFreshQuoteSequence('),
    sourceBetween('const localPdfFolderDbName', 'async function findQuoteRecordByNumber('),
    sourceBetween('async function buildPdfHtml(', 'function resetPrintFit('),
    sourceBetween('async function readApiJson(', 'function setActivePage('),
    sourceBetween('async function saveBatchPdfsOnConfiguredComputer(', 'async function sendBatchWhatsappPdfs('),
    sourceBetween('async function saveBatchQuotes(', 'async function saveQuoteToFolder('),
    sourceBetween('async function saveQuoteToFolder(', 'function currentPackage(')
  ].join('\n'), h);
  h.readLocalPdfFolderHandle = async () => files.handle;
  h.writeLocalPdfFolderHandle = async () => {};
  Object.assign(h, options.context || {});
  return { h, clock, files, statuses, requests, rendered, actionGuards, opened, stored, state, saved };
}
function record(harness) {
  return { ...harness.saved, quoteNumber: '10760', quoteData: JSON.parse(JSON.stringify(harness.state.form)) };
}
const mutations = h => h.requests.filter(({ init }) => ['POST', 'PUT', 'DELETE'].includes(init.method));

// These tests exercise the application functions, keeping only the browser,
// network, and filesystem boundaries synthetic. No production data is opened.

test('a confirmed web save releases Guardar and refreshes history while the local PDF request is pending', async () => {
  const a = harness();
  const pdf = deferred();
  const fetch = a.h.fetch;
  a.h.fetch = (url, options) => String(url).startsWith('/api/') ? fetch(url, options) : pdf.promise;
  let completed = false;
  const saving = a.h.saveQuoteToFolder().then(() => { completed = true; });
  await flush(); await a.clock.advance(0);
  assert.equal(completed, true, 'web success must not await local copying');
  assert.equal(a.h.elements.topSaveButton.disabled, false);
  assert.equal(a.state.history, 1);
  assert.equal(a.rendered[0].id, 41);
  assert.equal(a.opened.length, 1);
  assert.equal(a.h.editingQuoteId, 41);
  assert.equal(mutations(a).length, 1);
  await saving;
  await a.clock.advance(30000);
  assert.ok(a.statuses.some(s => /web/i.test(s.message) && /local|computadora|carpeta/i.test(s.message)));
});

test('a local copy timeout aborts a stuck PDF fetch and a later retry creates no second quote', async () => {
  const a = harness();
  let signal, downloads = 0;
  const fetch = a.h.fetch;
  a.h.fetch = (url, options) => {
    if (String(url).startsWith('/api/')) return fetch(url, options);
    downloads++; signal = options.signal;
    if (downloads === 1) return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Fetch aborted', 'AbortError')), { once: true }));
    return new Response(new Blob(['synthetic PDF']));
  };
  const first = a.h.runLocalPdfCopy(record(a), { timeoutMs: 25, setStatus: a.h.setDriveStatus });
  await flush(); await a.clock.advance(25);
  assert.equal(await first, false);
  assert.equal(signal.aborted, true);
  const button = { disabled: false, textContent: 'Reintentar copia' };
  assert.equal(await a.h.savePdfOnThisComputer(record(a), a.h.setDriveStatus, button), true);
  assert.equal(button.disabled, false);
  assert.equal(downloads, 2);
  assert.equal(mutations(a).length, 0);
  assert.equal(a.files.blobs.size, 2, 'the retry writes the PDF and its editable JSON');
});

test('a stuck folder lookup expires and resolving it later cannot start writing', async () => {
  const a = harness();
  const lookup = deferred();
  a.h.readLocalPdfFolderHandle = () => lookup.promise;
  const copying = a.h.runLocalPdfCopy(record(a), { timeoutMs: 25, setStatus: a.h.setDriveStatus });
  await flush(); await a.clock.advance(25);
  assert.equal(await copying, false);
  lookup.resolve(a.files.handle); await flush();
  assert.equal(a.files.events.some(event => /^(get|write|close):/.test(event)), false);
  assert.equal(a.requests.length, 0);
});

test('a stuck folder picker expires, releases its button, and ignores a late folder selection', async () => {
  const a = harness();
  const picker = deferred();
  a.h.readLocalPdfFolderHandle = async () => null;
  a.h.window.showDirectoryPicker = () => picker.promise;
  const button = { disabled: false, textContent: 'Guardar en computadora' };
  const copying = a.h.savePdfOnThisComputer(record(a), a.h.setDriveStatus, button);
  await flush();
  assert.equal(button.disabled, true);
  await a.clock.advance(30000);
  assert.equal(await copying, false);
  assert.equal(button.disabled, false);
  picker.resolve(a.files.handle); await flush();
  assert.equal(a.files.events.some(event => /^(get|write|close):/.test(event)), false);
});

for (const stage of ['getFileHandle', 'createWritable', 'write']) {
  test(`a stalled ${stage} expires without committing a late PDF or starting its editable copy`, async () => {
    const a = harness();
    const pending = deferred();
    const calls = [];
    const writer = {
      async write() { calls.push('write'); if (stage === 'write') await pending.promise; },
      async close() { calls.push('close'); },
      async abort() { calls.push('abort'); }
    };
    const file = { async createWritable() { calls.push('createWritable'); return stage === 'createWritable' ? pending.promise : writer; } };
    a.files.handle.getFileHandle = async () => { calls.push('getFileHandle'); return stage === 'getFileHandle' ? pending.promise : file; };
    const copying = a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 });
    await flush(); await a.clock.advance(25);
    assert.equal(await copying, false);
    pending.resolve(stage === 'getFileHandle' ? file : stage === 'createWritable' ? writer : undefined);
    await flush();
    assert.equal(calls.includes('close'), false, 'an expired operation must not commit the file');
    assert.equal(calls.filter(call => call === 'getFileHandle').length, 1, 'editable JSON must not start after expiry');
    if (stage !== 'write') assert.equal(calls.includes('write'), false);
    if (stage !== 'getFileHandle') assert.ok(calls.includes('abort'), 'an acquired writer is aborted');
  });
}

test('a double click sends one POST, an unchanged repeat does not resend, and later edits update the same ID', async () => {
  const a = harness();
  const image = deferred();
  a.h.imageToDataUri = () => image.promise;
  const first = a.h.saveQuoteToFolder();
  const second = a.h.saveQuoteToFolder();
  await flush();
  assert.equal(a.state.confirmations, 1);
  image.resolve('data:image/png;base64,c3ludGhldGlj');
  await Promise.all([first, second]); await flush();
  assert.deepEqual(mutations(a).map(r => r.init.method), ['POST']);
  await a.h.saveQuoteToFolder(); await flush();
  assert.equal(mutations(a).length, 1, 'an unchanged repeat must not create or update a duplicate version');
  a.state.form.totals.grandTotal = 150;
  await a.h.saveQuoteToFolder(); await flush();
  assert.deepEqual(mutations(a).map(r => [r.url, r.init.method]), [['/api/cotizaciones', 'POST'], ['/api/cotizaciones/41', 'PUT']]);
});

test('PDF HTML, filename, and editable data preserve the same snapshot during asynchronous image loading', async () => {
  const a = harness();
  const image = deferred();
  a.h.imageToDataUri = () => image.promise;
  const saving = a.h.saveQuoteToFolder();
  await flush();
  a.state.form.clientName = 'Cliente posterior';
  a.state.form.packageItems[0][1] = 'Equipo posterior';
  a.state.form.totals.grandTotal = 999;
  image.resolve('data:image/png;base64,c3ludGhldGlj');
  await saving; await flush();
  const payload = JSON.parse(mutations(a)[0].init.body);
  assert.equal(payload.quoteData.clientName, 'Cliente inicial');
  assert.equal(payload.quoteData.packageItems[0][1], 'Equipo inicial');
  assert.equal(payload.quoteData.totals.grandTotal, 100);
  assert.match(payload.fileName, /Cliente inicial/);
  assert.match(payload.html, /Cliente inicial:Equipo inicial:100/);
  assert.doesNotMatch(payload.html, /posterior|999/);
  assert.equal(a.rendered[0].quoteData.clientName, 'Cliente inicial');
});

test('opening another quote while PDF preparation is pending cancels the obsolete save before sending it', async () => {
  const a = harness();
  const image = deferred();
  a.h.editingQuoteId = 12;
  a.h.imageToDataUri = () => image.promise;
  const saving = a.h.saveQuoteToFolder();
  await flush();
  a.h.editingQuoteId = 99;
  a.h.quoteContextVersion++;
  a.state.form.quoteNumber = '10999';
  image.resolve('data:image/png;base64,c3ludGhldGlj');
  await saving; await flush();
  assert.equal(mutations(a).length, 0);
  assert.equal(a.h.editingQuoteId, 99, 'late success must preserve the newly opened quote');
  assert.equal(a.h.elements.topSaveButton.disabled, false);
});

test('an already sent update preserves its target ID and cannot replace a newly opened quote on completion', async () => {
  const a = harness();
  const response = deferred();
  a.h.editingQuoteId = 12;
  a.h.fetch = (url, init) => { a.requests.push({ url, init }); return response.promise; };
  const saving = a.h.saveQuoteToFolder();
  await flush();
  assert.equal(mutations(a)[0].url, '/api/cotizaciones/12');
  assert.equal(mutations(a)[0].init.method, 'PUT');
  a.h.editingQuoteId = 99;
  a.h.quoteContextVersion++;
  a.state.form.quoteNumber = '10999';
  a.h.setDriveStatus('Otra cotización abierta');
  response.resolve(new Response(JSON.stringify({ ...a.saved, id: 12 })));
  await saving; await flush();
  assert.equal(mutations(a).length, 1);
  assert.equal(a.h.editingQuoteId, 99);
  assert.equal(a.rendered.length, 0);
  assert.equal(a.opened.length, 0);
  assert.equal(a.h.elements.driveSaveStatus.textContent, 'Otra cotización abierta');
  assert.equal(a.h.elements.topSaveButton.disabled, false);
});

for (const response of [
  { label: 'server error', body: JSON.stringify({ error: 'Guardado rechazado' }), status: 500 },
  { label: 'incomplete success', body: JSON.stringify({ id: 41 }), status: 200 },
  { label: 'invalid JSON success', body: '<html>gateway</html>', status: 200 }
]) {
  test(`${response.label} never confirms a saved quote or starts a local copy`, async () => {
    const a = harness();
    a.h.fetch = async (url, init) => { a.requests.push({ url, init }); return new Response(response.body, { status: response.status }); };
    await a.h.saveQuoteToFolder(); await flush();
    assert.equal(a.statuses.some(s => s.type === 'success'), false);
    assert.equal(a.statuses.at(-1).type, 'error');
    assert.equal(a.h.elements.topSaveButton.disabled, false);
    assert.equal(a.h.editingQuoteId, null);
    assert.equal(a.rendered.length, 0);
    assert.equal(a.opened.length, 0);
    assert.equal(a.files.blobs.size, 0);
    assert.equal(mutations(a).length, 1);
  });
}

test('concurrent local-copy attempts for the same saved record do not duplicate the download or file pair', async () => {
  const a = harness();
  const download = deferred();
  let downloads = 0;
  a.h.fetch = () => { downloads++; return download.promise; };
  const savedRecord = record(a);
  const first = a.h.runLocalPdfCopy(savedRecord, { timeoutMs: 25 });
  const second = a.h.runLocalPdfCopy(savedRecord, { timeoutMs: 25 });
  await flush();
  assert.equal(downloads, 1);
  download.resolve(new Response(new Blob(['synthetic PDF'])));
  assert.deepEqual(await Promise.all([first, second]), [true, false]);
  assert.equal(a.files.events.filter(event => event.startsWith('close:')).length, 2);
});

test('cancelling the directory picker leaves the saved quote intact and releases the retry button', async () => {
  const a = harness();
  a.h.readLocalPdfFolderHandle = async () => null;
  a.h.window.showDirectoryPicker = async () => { throw new DOMException('Cancelled by user', 'AbortError'); };
  const button = { disabled: false, textContent: 'Guardar en computadora' };
  assert.equal(await a.h.savePdfOnThisComputer(record(a), a.h.setDriveStatus, button), false);
  assert.equal(button.disabled, false);
  assert.equal(a.files.blobs.size, 0);
  assert.equal(mutations(a).length, 0);
  assert.ok(a.statuses.some(status => /cancel|historial|web/i.test(status.message)));
});

test('an expired background copy cannot overwrite the status of a newly opened quote', async () => {
  const a = harness();
  const fetch = a.h.fetch;
  a.h.fetch = (url, options) => String(url).startsWith('/api/') ? fetch(url, options) : new Promise(() => {});
  await a.h.saveQuoteToFolder(); await flush(); await a.clock.advance(0);
  a.h.quoteContextVersion++;
  a.state.form.quoteNumber = '10999';
  a.h.setDriveStatus('Otra cotización abierta');
  const statusCount = a.statuses.length;
  await a.clock.advance(30000);
  assert.equal(a.statuses.length, statusCount);
  assert.equal(a.h.elements.driveSaveStatus.textContent, 'Otra cotización abierta');
  assert.equal(a.h.elements.topSaveButton.disabled, false);
});

test('automatic copying never prompts for a directory or permission; an explicit retry can authorize it', async () => {
  const a = harness();
  a.files.handle.queryPermission = async () => 'prompt';
  let permissionRequests = 0;
  a.files.handle.requestPermission = async () => { permissionRequests++; return 'granted'; };
  assert.equal(await a.h.savePdfOnConfiguredComputer(record(a), a.h.setDriveStatus), false);
  assert.equal(permissionRequests, 0);
  assert.equal(a.state.picked, 0);
  assert.equal(a.files.blobs.size, 0);
  assert.equal(await a.h.savePdfOnThisComputer(record(a), a.h.setDriveStatus), true);
  assert.equal(permissionRequests, 1);
  assert.equal(a.files.blobs.size, 2);
});

test('an editable JSON write failure reports a partial local copy while preserving the successful PDF', async () => {
  const a = harness();
  const getFileHandle = a.files.handle.getFileHandle;
  a.files.handle.getFileHandle = async name => {
    if (name.endsWith('.json')) throw new Error('JSON disk failure');
    return getFileHandle(name);
  };
  assert.equal(await a.h.runLocalPdfCopy(record(a), { setStatus: a.h.setDriveStatus }), false);
  assert.equal(a.files.events.filter(event => event.startsWith('close:')).length, 1);
  assert.match(a.statuses.at(-1).message, /PDF se copió.*editable JSON/);
  assert.equal(a.statuses.at(-1).type, 'error');
  assert.equal(a.statuses.some(status => /PDF y editable copiados/.test(status.message)), false);
  assert.equal(mutations(a).length, 0);
});

test('an explicit local retry copies the saved snapshot even when the open form has newer unsaved edits', async () => {
  const a = harness();
  a.files.handle.queryPermission = async () => 'prompt';
  await a.h.saveQuoteToFolder(); await flush();
  assert.equal(a.files.blobs.size, 0);
  a.state.form.totals.grandTotal = 999;
  const button = { disabled: false, textContent: 'Guardar en computadora' };
  assert.equal(await a.h.savePdfOnThisComputer(a.rendered[0], a.h.setDriveStatus, button, a.actionGuards[0]), true);
  assert.equal(mutations(a).length, 1, 'retry must not POST or PUT the unsaved draft');
  const json = [...a.files.blobs].find(([name]) => name.endsWith('.json'))[1];
  assert.equal(JSON.parse(await json.text()).quoteData.totals.grandTotal, 100);
  assert.equal(a.state.form.totals.grandTotal, 999, 'the newer draft remains unchanged');
  assert.equal(button.disabled, false);
  assert.match(a.statuses.at(-1).message, /PDF y editable copiados/);
});

test('after a folder lookup timeout a retry works, and the old lookup cannot unlock or overwrite it', async () => {
  const a = harness();
  const oldLookup = deferred(), newDownload = deferred();
  a.h.readLocalPdfFolderHandle = () => oldLookup.promise;
  const first = a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 });
  await flush(); await a.clock.advance(25);
  assert.equal(await first, false);
  a.h.readLocalPdfFolderHandle = async () => a.files.handle;
  let downloads = 0;
  a.h.fetch = () => { downloads++; return newDownload.promise; };
  const retry = a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 });
  await flush();
  assert.equal(downloads, 1);
  oldLookup.resolve(a.files.handle); await flush();
  assert.equal(await a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 }), false, 'the old completion must not delete the newer copy lock');
  assert.equal(downloads, 1);
  newDownload.resolve({ ok: true, blob: async () => new Blob(['new PDF']) });
  assert.equal(await retry, true);
  assert.equal(a.files.events.filter(event => event.startsWith('close:')).length, 2);
});

test('saving version two cancels an older pending copy and late version-one data cannot replace the new files', async () => {
  const a = harness();
  const oldDownload = deferred();
  const fetch = a.h.fetch;
  let downloads = 0, oldSignal;
  a.h.fetch = (url, init) => {
    if (String(url).startsWith('/api/')) return fetch(url, init);
    if (++downloads === 1) { oldSignal = init.signal; return oldDownload.promise; }
    return { ok: true, blob: async () => new Blob(['version two PDF']) };
  };
  await a.h.saveQuoteToFolder(); await flush();
  assert.equal(downloads, 1);
  a.state.form.totals.grandTotal = 200;
  await a.h.saveQuoteToFolder(); await flush();
  assert.equal(oldSignal.aborted, true);
  assert.deepEqual(mutations(a).map(request => request.init.method), ['POST', 'PUT']);
  assert.equal(downloads, 2);
  const status = a.h.elements.driveSaveStatus.textContent;
  oldDownload.resolve({ ok: true, blob: async () => new Blob(['version one PDF']) });
  await flush();
  assert.equal(a.files.events.filter(event => event.startsWith('close:')).length, 2);
  assert.equal(await a.files.blobs.get('Coti-10760.pdf').text(), 'version two PDF');
  const json = [...a.files.blobs].find(([name]) => name.endsWith('.json'))[1];
  assert.equal(JSON.parse(await json.text()).quoteData.totals.grandTotal, 200);
  assert.equal(a.h.elements.driveSaveStatus.textContent, status);
  assert.equal(a.h.elements.topSaveButton.disabled, false);
});

test('a pending file close keeps the same-file retry locked until the stream settles', async () => {
  const a = harness();
  const closing = deferred();
  const getFileHandle = a.files.handle.getFileHandle;
  let aborts = 0, handles = 0;
  a.files.handle.getFileHandle = async () => {
    handles++;
    return { async createWritable() { return {
      async write() {}, async close() { await closing.promise; }, async abort() { aborts++; }
    }; } };
  };
  const first = a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 });
  await flush(); await a.clock.advance(25);
  assert.equal(await first, false);
  assert.ok(aborts > 0);
  assert.equal(await a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 }), false);
  assert.equal(handles, 1, 'retry must not race a still-pending disk commit');
  closing.resolve(); await flush();
  assert.equal(handles, 1, 'the expired operation must not start the JSON file');
  a.files.handle.getFileHandle = getFileHandle;
  assert.equal(await a.h.runLocalPdfCopy(record(a), { timeoutMs: 25 }), true);
  assert.equal(a.files.blobs.size, 2);
});

test('a confirmed batch releases its controls and remains saved when background local copying times out or fails', async () => {
  const a = harness();
  const batchStatuses = [];
  const second = { ...JSON.parse(JSON.stringify(a.state.form)), quoteNumber: '10761', clientName: 'Segundo cliente' };
  Object.assign(a.h.batchState, { started: true, activeIndex: 0, saved: false, results: [], drafts: [
    { data: JSON.parse(JSON.stringify(a.state.form)) }, { data: second }
  ] });
  Object.assign(a.h.elements, {
    batchExitButton: { disabled: false }, batchCloseButton: { disabled: false },
    batchServiceSelect: { value: 'synthetic' }, packageSelect: { value: 'synthetic' }
  });
  Object.assign(a.h, {
    captureActiveBatchDraft() {},
    cleanManualQuoteNumber: value => String(value || '').replace(/\D/g, ''),
    applyQuoteData(data) { a.state.form = JSON.parse(JSON.stringify(data)); a.h.quoteContextVersion++; },
    setBatchStatus(message, type) { batchStatuses.push({ message, type }); },
    renderBatchHeaderState() {}, renderBatchSavedResults() {}, renderBatchDraftList() {}
  });
  let downloads = 0;
  a.h.fetch = (url, init) => {
    a.requests.push({ url: String(url), init });
    if (String(url).startsWith('/api/')) return new Response(JSON.stringify({
      quotes: [a.saved, { ...a.saved, id: 42, fileName: 'Coti-10761.pdf', pdfUrl: '/cotizaciones-generadas/Coti-10761.pdf' }], nextNumber: '10762'
    }));
    if (++downloads === 1) return new Promise(() => {});
    return Promise.reject(new Error('Synthetic second PDF failure'));
  };
  let finished = false;
  const saving = a.h.saveBatchQuotes().then(() => { finished = true; });
  await flush();
  assert.equal(finished, true, 'batch web save must not await local-copy completion');
  assert.equal(a.h.batchState.saving, false);
  assert.equal(a.h.batchState.saved, true);
  assert.equal(a.h.batchState.results.length, 2);
  assert.equal(a.h.elements.batchExitButton.disabled, false);
  assert.equal(a.h.elements.batchCloseButton.disabled, false);
  assert.equal(a.state.history, 1);
  await saving; await a.clock.advance(30000);
  assert.equal(downloads, 2);
  assert.equal(a.h.batchState.saved, true, 'local-copy failure must not erase confirmed web success');
  assert.equal(batchStatuses.at(-1).type, 'error');
  assert.match(batchStatuses.at(-1).message, /guardadas en la web.*0 de 2 copias locales completas/);
  assert.deepEqual(mutations(a).map(request => [request.url, request.init.method]), [['/api/cotizaciones/lote', 'POST']]);
});

test('clearing a saved-record identity invalidates the old saved snapshot so the same form can be saved as new', async () => {
  const a = harness();
  await a.h.saveQuoteToFolder(); await flush();
  assert.equal(a.h.editingQuoteId, 41);
  a.h.clearEditingQuote();
  assert.equal(a.h.editingQuoteId, null);
  await a.h.saveQuoteToFolder(); await flush();
  assert.deepEqual(mutations(a).map(request => [request.url, request.init.method]), [
    ['/api/cotizaciones', 'POST'], ['/api/cotizaciones', 'POST']
  ]);
});

test('changing quote context during a directory operation stops the copy before acquiring a writable stream', async () => {
  const a = harness();
  const fileHandle = deferred();
  let current = true, created = 0;
  a.files.handle.getFileHandle = () => fileHandle.promise;
  const copying = a.h.runLocalPdfCopy(record(a), { isCurrent: () => current });
  await flush();
  current = false;
  fileHandle.resolve({ async createWritable() { created++; throw new Error('Obsolete operation acquired a writer'); } });
  assert.equal(await copying, false);
  assert.equal(created, 0);
  assert.equal(a.files.blobs.size, 0);
});

test('Elegir carpeta accepts the existing local folder even if it has a different name', async () => {
  const a = harness();
  const savedHandles = [];
  a.h.writeLocalPdfFolderHandle = async handle => { savedHandles.push(handle); };
  a.files.handle.name = 'Cotizaciones de Diana';
  const picked = await a.h.chooseLocalPdfFolder(a.h.setDriveStatus);
  assert.equal(picked, a.files.handle);
  assert.equal(savedHandles.length, 1);
  assert.match(a.statuses.at(-1).message, /Cotizaciones de Diana/);
  assert.equal(a.statuses.at(-1).type, 'success');
});

test('saving requests stored folder permission during the click gesture and copies the PDF locally automatically', async () => {
  const a = harness();
  let firstFetch = true;
  const originalFetch = a.h.fetch;
  a.h.fetch = (url, init) => {
    if (firstFetch && String(url) === '/api/cotizaciones') {
      firstFetch = false;
      a.files.events.push('webSaveStarted');
    }
    return originalFetch(url, init);
  };
  await a.h.saveQuoteToFolder();
  await flush();
  const permissionIndex = a.files.events.indexOf('requestPermission');
  const webSaveIndex = a.files.events.indexOf('webSaveStarted');
  assert.ok(permissionIndex >= 0 && webSaveIndex >= 0 && permissionIndex < webSaveIndex,
    'permission must be requested during the user click before the web save');
  assert.equal(a.files.blobs.size, 2, 'PDF and editable JSON are copied to the chosen local folder');
  assert.equal(mutations(a).length, 1);
});
