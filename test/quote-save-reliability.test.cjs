const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../app.js'), 'utf8');
function harness(extra = {}) {
  const context = { AbortController, Response, Blob, setTimeout, clearTimeout, console,
    isLocalServerAvailable: () => true, showLogin() {}, document: { createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,synthetic' }) }, ...extra };
  vm.createContext(context);
  vm.runInContext('const pdfImageDataUriCache = new Map();\n' + source.slice(source.indexOf('function blobToDataUri('), source.indexOf('function warmPdfAssets(')) + '\n' + source.slice(source.indexOf('async function readApiJson('), source.indexOf('function setActivePage(')), context);
  return context;
}
const image = () => ({ src: '/synthetic-photo.jpeg', complete: false, naturalWidth: 0 });

test('displayed images are embedded as PNG without a second network request', async () => {
  let downloads = 0;
  const h = harness({ fetch: async () => { downloads++; throw new Error('Must use loaded image'); } });
  const result = await h.imageToDataUri({ ...image(), complete: true, naturalWidth: 100, naturalHeight: 80 });
  assert.match(result, /^data:image\/png/); assert.equal(downloads, 0);
});

test('large PNG exports preserve aspect ratio and small logos are not enlarged', () => {
  const canvases = [];
  const h = harness({ document: { createElement: () => { const canvas = { getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,synthetic' }; canvases.push(canvas); return canvas; } } });
  h.pdfImagePng({ naturalWidth: 2560, naturalHeight: 1704 });
  assert.equal(canvases[0].width, 1280); assert.equal(canvases[0].height, 852);
  h.pdfImagePng({ naturalWidth: 742, naturalHeight: 386 });
  assert.equal(canvases[1].width, 742); assert.equal(canvases[1].height, 386);
});

test('a pending image expires and a later attempt can fetch it again', async () => {
  let requests = 0;
  const h = harness({ setTimeout: (fn) => setTimeout(fn, 10), createImageBitmap: async () => ({ width: 50, height: 40, close() {} }), fetch: async (url, options) => {
    if (++requests > 1) return new Response(new Blob(['synthetic bytes']));
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted'))));
  } });
  await assert.rejects(h.imageToDataUri(image()), /cotización sigue abierta/);
  assert.match(await h.imageToDataUri(image()), /^data:image\/png/); assert.equal(requests, 2);
});

test('invalid or empty successful API responses are rejected instead of becoming a false success', async () => {
  const h = harness();
  for (const text of ['<html>gateway</html>', '', 'null']) await assert.rejects(h.readApiJson(new Response(text)), /inválida|incompleta/);
  const valid = await h.readApiJson(new Response('{"id":1}')); assert.equal(valid.id, 1);
});

test('warmup and save share one pending image and both receive an actionable error', async () => {
  let requests = 0;
  const h = harness({ setTimeout: fn => setTimeout(fn, 10), fetch: (url, options) => {
    requests++;
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted'))));
  } });
  const results = await Promise.allSettled([h.imageToDataUri(image()), h.imageToDataUri(image())]);
  assert.equal(requests, 1);
  for (const result of results) { assert.equal(result.status, 'rejected'); assert.match(result.reason.message, /cotización sigue abierta/); }
});

test('a save request times out once and warns to check history without retrying the mutation', async () => {
  let requests = 0;
  const h = harness({ fetch: (url, options) => { requests++; return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted')))); } });
  await assert.rejects(h.apiRequest('/api/cotizaciones', { method: 'POST', body: '{}', timeoutMs: 10 }), /Historial/);
  assert.equal(requests, 1);
});

test('caller cancellation is preserved and successful JSON responses finish normally', async () => {
  const controller = new AbortController(); controller.abort();
  const h = harness({ fetch: async (url, options) => {
    if (options.signal.aborted) throw new Error('Caller cancelled');
    return new Response('{"id":2}');
  } });
  await assert.rejects(h.apiRequest('/api/cotizaciones', { signal: controller.signal }), /Caller cancelled/);
  assert.equal((await h.apiRequest('/api/cotizaciones')).id, 2);
});

test('transient non-JSON 500 during a save is retried and succeeds when the server returns', async () => {
  let requests = 0;
  const retries = [];
  const h = harness({ fetch: async () => {
    requests++;
    if (requests === 1) return new Response('<html>updating</html>', { status: 500 });
    return new Response('{"id":7,"fileName":"Coti-11395.pdf","pdfUrl":"/pdf"}', { status: 201 });
  } });
  const result = await h.apiRequest('/api/cotizaciones/lote', {
    method: 'POST',
    body: '{"quotes":[]}',
    retryTransient: true,
    retryDelaysMs: [1, 1],
    onRetry: (attempt) => retries.push(attempt)
  });
  assert.equal(result.id, 7);
  assert.equal(requests, 2);
  assert.deepEqual(retries, [1]);
});

test('network failure during a save is retried only when retryTransient is enabled', async () => {
  let requests = 0;
  const h = harness({ fetch: async () => {
    requests++;
    if (requests === 1) throw new TypeError('Failed to fetch');
    return new Response('{"id":8}', { status: 201 });
  } });
  const result = await h.apiRequest('/api/cotizaciones', {
    method: 'POST',
    body: '{}',
    retryTransient: true,
    retryDelaysMs: [1, 1]
  });
  assert.equal(result.id, 8);
  assert.equal(requests, 2);
  let plainRequests = 0;
  const h2 = harness({ fetch: async () => { plainRequests++; throw new TypeError('Failed to fetch'); } });
  await assert.rejects(h2.apiRequest('/api/cotizaciones', { method: 'POST', body: '{}' }), /Failed to fetch/);
  assert.equal(plainRequests, 1);
});

test('recovered saves are confirmed from history by quote number instead of duplicating', async () => {
  const calls = [];
  const h = harness({ fetch: async (url) => {
    calls.push(String(url));
    if (String(url).startsWith('/api/cotizaciones?search=')) {
      return new Response(JSON.stringify({ records: [
        { id: 9, quoteNumber: '11395', clientName: 'Cliente Prueba', total: 15000, fileName: 'Coti-11395.pdf', pdfUrl: '/cotizaciones-generadas/Coti-11395.pdf' }
      ] }));
    }
    if (String(url) === '/api/secuencia') return new Response('{"nextNumber":"11396"}');
    return new Response('{}');
  } });
  const recovered = await h.recoverSingleSavedQuote('11395', { clientName: 'Cliente Prueba', totals: { grandTotal: 15000 } });
  assert.equal(recovered.id, 9);
  assert.equal(recovered.nextNumber, '11396');
  assert.equal(recovered.recovered, true);
  assert.equal(calls.length, 2);
  const batch = await h.recoverBatchSavedQuotes([{ quoteData: { quoteNumber: '11395', clientName: 'Cliente Prueba', totals: { grandTotal: 15000 } } }]);
  assert.equal(batch.quotes.length, 1);
  assert.equal(batch.quotes[0].quoteNumber, '11395');
});
