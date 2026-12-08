"use strict";

// Run with Electron, never Node alone. Every API response below is synthetic;
// no HTTP request is forwarded to the production service or any other host.
const { app, BrowserWindow, session, ipcMain } = require("electron");
app.disableHardwareAcceleration();
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const http = require("node:http");

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}
const productId = argument("product");
if (!["equipo", "luxury"].includes(productId)) throw new Error("Use --product equipo|luxury");
const stageDir = path.resolve(argument("stage-dir") || path.join(__dirname, ".stage", productId));
const outputDir = path.join(__dirname, ".smoke");
const failures = [], warnings = [], traffic = [], backendCalls = [], screenshots = [];
let win, tempProfile, fixtureServer, fixtureOrigin, finished = false;
const fixtureToken = "synthetic-desktop-smoke-token";
const fixtureCatalog = { version: "smoke-current-import", groups: [], services: {} };
const recordFailure = message => failures.push(String(message));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
});
const revision = "smoke-revision-1";
const equipmentSession = { authenticated: true, user: "offline", displayName: "Prueba de escritorio", isDeveloper: false,
  permissions: ["equipment.read", "equipment.reports", "warehouse.read", "warehouse.logs"] };
const luxurySession = { user: { id: "smoke-user", name: "Prueba de escritorio", role: "operador", email: "offline@localhost" }, permissions: ["dashboard", "quotes", "clients"] };
const bootstrap = { ...luxurySession, clients: [], quotes: [], drivers: [], vehicles: [], itineraries: [], history: [],
  rates: { pricePerKm: 5, pricePerMinute: 1, minimumFare: 150, taxPercent: 12 },
  settings: { companyName: "Luxury Travel — prueba", currency: "GTQ", quotePrefix: "PRUEBA", defaultPdfTemplate: "noir" } };
const stock = { savedAt: "2026-01-01T00:00:00.000Z", state: {
  version: 3, items: [{ id: "smoke-stock", name: "Equipo de prueba", category: "Pruebas", quantity: 4, itemType: "equipo", unit: "unidad" }],
  movements: [], logs: [], rentalDraft: [], workshopDraft: [], rentalHistory: [], stockReceipts: []
} };

async function fakeBackend(request) {
  const url = new URL(request.url);
  backendCalls.push({ pathname: url.pathname, method: request.method });
  const sessionPath = productId === "equipo" ? "/api/sesion" : "/luxury/api/session";
  if (url.pathname === sessionPath && request.method === "GET") return json(productId === "equipo" ? equipmentSession : luxurySession);
  if (request.method !== "GET") {
    recordFailure(`Unexpected mutation in smoke: ${request.method} ${url.pathname}`);
    return json({ error: "Operación no prevista en prueba" }, 405);
  }
  if (productId === "luxury" && url.pathname === "/luxury/api/bootstrap") return json(bootstrap);
  if (productId === "equipo") {
    if (url.pathname === "/api/inventario-bodega") return json(stock);
    if (url.pathname === "/api/cuadros-equipo/catalogo") return json({ services: {}, groups: {}, removedServiceIds: [], serviceRevisions: {} });
    if (url.pathname === "/api/cuadros-equipo/eventos") return json({ events: [], transfers: [], revision });
    if (url.pathname === "/api/cuadros-equipo/disponibilidad") return json({ rows: [], revision, from: url.searchParams.get("from"), to: url.searchParams.get("to") });
    if (url.pathname === "/api/cuadros-equipo/extras") return json({ items: [], extras: [], revision });
  }
  recordFailure(`Unexpected API in smoke: ${request.method} ${url.pathname}`);
  return json({ error: "Ruta no prevista en prueba" }, 404);
}

async function startFixtureServer() {
  fixtureServer = http.createServer(async (request, response) => {
    try {
      assert.equal(request.headers["x-live-desktop-token"], fixtureToken, "Private token on backend requests");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const input = new Request(new URL(request.url, fixtureOrigin), { method: request.method, headers: request.headers,
        ...(!["GET", "HEAD"].includes(request.method) ? { body } : {}) });
      const result = await fakeBackend(input);
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      recordFailure(`Fixture server: ${error.message}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Synthetic fixture failed" }));
    }
  });
  await new Promise((resolve, reject) => { fixtureServer.once("error", reject); fixtureServer.listen(0, "127.0.0.1", resolve); });
  fixtureOrigin = `http://127.0.0.1:${fixtureServer.address().port}`;
}

async function evaluate(source) { return win.webContents.executeJavaScript(source, true); }
async function waitFor(source, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(source)) return;
    if (failures.length) throw new Error(`${description}: ${failures.join("; ")}`);
    await pause(75);
  }
  throw new Error(`Timed out: ${description}`);
}
async function capture(label) {
  await Promise.race([evaluate("document.fonts.ready.then(() => true)"), pause(2000)]);
  // Offscreen Chromium may return its previous compositor frame immediately
  // after a DOM navigation. Request and await a fresh paint before capture.
  await pause(150);
  await new Promise(resolve => {
    const timer = setTimeout(done, 2000);
    function done() { clearTimeout(timer); win.webContents.removeListener("paint", done); resolve(); }
    win.webContents.once("paint", done);
    win.webContents.invalidate();
  });
  const image = await Promise.race([win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }), pause(5000).then(() => { throw new Error("Screenshot timed out"); })]);
  assert.ok(!image.isEmpty(), "Screenshot must contain rendered pixels");
  const filename = `${productId}-${label}.png`;
  await fs.writeFile(path.join(outputDir, filename), image.toPNG());
  screenshots.push(filename);
}
function visible(selector) {
  return `(() => { const node = document.querySelector(${JSON.stringify(selector)}); return !!node && !node.hidden && getComputedStyle(node).display !== 'none' && node.getBoundingClientRect().width > 0; })()`;
}

async function run() {
  const product = JSON.parse(await fs.readFile(path.join(stageDir, "product.json"), "utf8"));
  const manifest = JSON.parse(await fs.readFile(path.join(stageDir, "assets-manifest.json"), "utf8"));
  assert.equal(product.id, productId, "Stage product matches requested product");
  const { ORIGIN, classifyRequest } = require(path.join(stageDir, "runtime/policy.cjs"));
  const { createHandler } = require(path.join(stageDir, "runtime/protocol.cjs"));
  assert.equal(product.serverOrigin, ORIGIN);
  assert.equal(product.mode, "offline");
  await fs.mkdir(outputDir, { recursive: true });
  for (const file of await fs.readdir(outputDir)) {
    if (file.startsWith(productId + '-') && (file.endsWith('.png') || file === productId + '-report.json')) await fs.rm(path.join(outputDir, file), { force: true });
  }
  tempProfile = await fs.mkdtemp(path.join(os.tmpdir(), `live-desktop-smoke-${productId}-`));
  app.setPath("userData", tempProfile);
  const dataDir = path.join(tempProfile, "data");
  await fs.mkdir(dataDir);
  if (productId === "equipo") await fs.writeFile(path.join(dataDir, "equipment-catalog.json"), JSON.stringify(fixtureCatalog));
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-component-update");
  app.commandLine.appendSwitch("disable-sync");
  await app.whenReady();
  console.log(`Smoke ${productId}: Electron ready; staged UI + synthetic API only.`);
  const ses = session.fromPartition(`smoke-${productId}-${Date.now()}`, { cache: false });
  await startFixtureServer();
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  const handler = createHandler({ appRoot: stageDir, product, manifest, dataDir, fetchBackend: async (request, options) => {
    // Exercise the real Chromium transport implementation, replacing only
    // the upstream origin. A literal loopback URL cannot fall back to production.
    const original = new URL(request.url);
    const local = new URL(original.pathname + original.search, fixtureOrigin);
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
    const headers = new Headers(request.headers);
    for (const name of ["cookie", "host", "origin", "referer"]) headers.delete(name);
    headers.set("x-live-desktop-token", fixtureToken);
    return ses.fetch(new Request(local, { method: request.method, headers, body }), options);
  } });
  ses.protocol.handle("http", async request => {
    const route = classifyRequest(request.url, request.method, product, manifest);
    if (route.kind === "deny") recordFailure(`Denied unexpected request: ${request.method} ${request.url}`);
    const response = await handler(request);
    const url = new URL(request.url);
    traffic.push({ pathname: url.pathname, method: request.method, kind: route.kind, status: response.status });
    if (!response.ok) recordFailure(`Unexpected HTTP ${response.status}: ${url.pathname}`);
    return response;
  });
  ses.protocol.handle("https", request => { recordFailure(`Unexpected HTTPS network request: ${request.url}`); return json({ error: "Network disabled in smoke" }, 403); });
  ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "file://*/*"] }, (details, callback) => {
    const allowed = details.url.startsWith(`${fixtureOrigin}/`) || details.url.startsWith(`${ORIGIN}/`) && classifyRequest(details.url, details.method, product, manifest).kind !== "deny";
    if (!allowed) recordFailure(`Blocked unexpected network: ${details.method} ${details.url}`);
    callback({ cancel: !allowed });
  });
  ses.webRequest.onErrorOccurred(details => { recordFailure(`Network error ${details.error}: ${details.url}`); });
  ses.on("will-download", (event, item) => { event.preventDefault(); recordFailure(`Unexpected download: ${item.getFilename()}`); });
  ipcMain.handle("live:save-files", () => { recordFailure("Smoke unexpectedly invoked a native save dialog"); throw new Error("No saves in smoke"); });
  console.log(`Smoke ${productId}: creating hidden window.`);
  win = new BrowserWindow({ width: 1440, height: 960, show: false, backgroundColor: "#ffffff",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      backgroundThrottling: false, offscreen: true, session: ses, preload: path.join(stageDir, "runtime/preload.cjs"),
      additionalArguments: [`--live-desktop-config=${JSON.stringify({ product: product.id, version: product.version })}`] } });
  console.log(`Smoke ${productId}: hidden window created.`);
  win.webContents.setWindowOpenHandler(({ url }) => { recordFailure(`Unexpected new window: ${url}`); return { action: "deny" }; });
  win.webContents.on("preload-error", (_event, preload, error) => recordFailure(`Preload ${path.basename(preload)}: ${error.message}`));
  win.webContents.on("render-process-gone", (_event, details) => recordFailure(`Renderer exited: ${details.reason}`));
  win.webContents.on("did-fail-load", (_event, code, message, url) => recordFailure(`Load failed ${code} ${message}: ${url}`));
  win.webContents.on("console-message", details => {
    const entry = `${details.message || ""} (${details.sourceId || ""}:${details.lineNumber || 0})`;
    if (details.level === "error" || details.level === 3) recordFailure(`Renderer console: ${entry}`);
    else if (details.level === "warning" || details.level === 2) warnings.push(entry);
  });
  win.webContents.debugger.attach("1.3");
  win.webContents.debugger.on("message", (_event, method, params) => {
    if (method === "Runtime.exceptionThrown") recordFailure(`Uncaught renderer exception: ${params.exceptionDetails.exception?.description || params.exceptionDetails.text}`);
  });
  console.log(`Smoke ${productId}: loading staged page.`);
  await win.loadURL(new URL(product.startPath, ORIGIN).href);
  await win.webContents.debugger.sendCommand("Runtime.enable");
  console.log(`Smoke ${productId}: document loaded.`);
  const login = productId === "equipo" ? "#loginView" : "#login-view";
  const home = productId === "equipo" ? "#requerimientoEquipoPage.is-active" : "#app-shell";
  await waitFor(visible(home), "workspace opens directly without login");
  assert.equal(await evaluate(visible(login)), false, "No human login form is shown");
  assert.equal(await evaluate("document.querySelectorAll('input[type=password], #loginForm, #login-form').length"), 0, "The bundle contains no human login or password inputs");
  await waitFor(`window.LiveDesktop?.product === ${JSON.stringify(productId)} && typeof window.LiveDesktop?.saveFiles === 'function'`, "sandboxed preload bridge");
  assert.equal(await evaluate("typeof window.require"), "undefined", "Node must not be exposed in renderer");
  assert.equal(await evaluate("document.querySelector('#desktopConnectionStatus')?.textContent"), "Datos guardados en esta computadora");
  await evaluate("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }); window.dispatchEvent(new Event('offline'));");
  assert.equal(await evaluate("document.querySelector('#desktopConnectionStatus')?.textContent"), "Datos guardados en esta computadora", "Offline event preserves local mode");
  assert.equal(await evaluate("navigator.onLine"), false);
  if (productId === "equipo") assert.deepEqual(await evaluate("window.requerimientoEquipoCatalog"), fixtureCatalog, "Catalog comes from the imported synthetic data, never the bundled Git catalog");
  console.log(`Smoke ${productId}: workspace opened without login.`);
  const sessionUrl = productId === "equipo" ? "/api/sesion" : "/luxury/api/session";
  const confirmed = await evaluate(`fetch(${JSON.stringify(sessionUrl)}, {credentials:'same-origin',cache:'no-store'}).then(async response => ({status:response.status,payload:await response.json()}))`);
  assert.equal(confirmed.status, 200, "Local principal is available without a human login");
  assert.ok(productId === "equipo" ? confirmed.payload.authenticated : confirmed.payload.user, "Local principal survives another API request");
  assert.ok(!backendCalls.some(call => /\/api\/login$/.test(call.pathname)), "No login request or password is needed");
  if (productId === "equipo") {
    await waitFor("document.querySelector('#warehouseInventoryModule') !== null || document.querySelector('#warehouseModuleHost')?.textContent.includes('Inventario')", "warehouse HTML loaded");
    await waitFor("window.LIVE_WAREHOUSE_AVAILABILITY?.state?.items?.length > 0 || document.querySelector('#warehouseModuleHost')?.textContent.includes('Equipo de prueba')", "synthetic warehouse inventory loaded");
    await capture("requerimiento");
    await evaluate("document.querySelector('[data-page-link=\"contabilidad-equipo\"]').click()");
    await waitFor(visible("#contabilidadEquipoPage.is-active"), "warehouse navigation");
    await capture("contabilidad");
    await evaluate("window.location.hash = '#cotizador'");
    await waitFor("window.location.hash === '#requerimiento-equipo'", "out-of-product navigation denied");
    assert.equal(await evaluate("document.querySelector('#cotizadorPage').classList.contains('is-active')"), false);
    assert.ok(!backendCalls.some(call => /^\/api\/(?:cotizaciones|requerimientos)(?:\/|$)/.test(call.pathname)), "No unrelated module API calls");
  } else {
    await waitFor("document.querySelector('#app-content')?.textContent.includes('Una vista clara')", "Luxury dashboard finished rendering");
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#main-nav [data-module]')].map(node=>node.dataset.module)"), ["dashboard", "quotes"]);
    await capture("resumen");
    await evaluate("document.querySelector('#main-nav [data-module=quotes]').click()");
    await waitFor("document.querySelector('#page-title')?.textContent === 'Cotizador' && !document.querySelector('#app-content')?.textContent.includes('Cargando información')", "Luxury quotes rendered");
    await capture("cotizador");
    assert.equal(await evaluate("!!document.querySelector('#install-button') || !!document.querySelector('#live-home-link')"), false);
  }
  await pause(300);
  assert.ok(traffic.some(item => item.kind === "asset" && item.pathname.endsWith("app.js")), "Actual staged JS served locally");
  assert.ok(traffic.some(item => item.kind === "asset" && item.pathname.endsWith(".css")), "Actual staged CSS served locally");
  assert.ok(!backendCalls.some(item => /\.(?:js|css|png|jpe?g|svg|html)$/i.test(item.pathname)), "No static asset went to backend fetch");
  assert.equal(await evaluate("navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(items => items.length) : 0"), 0, "No PWA service worker registered");
  if (failures.length) throw new Error(failures.join("\n"));
}

async function finish(error) {
  if (finished) return;
  finished = true;
  if (error) recordFailure(error.stack || error.message || error);
  try {
    if (error && win && !win.isDestroyed()) await capture("failure").catch(() => {});
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(path.join(outputDir, `${productId}-report.json`), JSON.stringify({ product: productId, passed: !failures.length, upstream: "HTTP loopback fixture through real Chromium ses.fetch", mode: "offline", noHumanLogin: true, simulatedBrowserOffline: true, screenshots, traffic, backendCalls, warnings, failures }, null, 2));
  } catch (writeError) { recordFailure(writeError.message); }
  if (win && !win.isDestroyed()) win.destroy();
  fixtureServer?.closeAllConnections();
  fixtureServer?.close();
  // Chromium may still hold files until app.exit; do not block termination on cache cleanup.
  if (tempProfile) void fs.rm(tempProfile, { recursive: true, force: true }).catch(() => {});
  console.log(JSON.stringify({ product: productId, passed: !failures.length, assets: traffic.filter(item => item.kind === "asset").length, syntheticApiCalls: backendCalls.length, screenshots: screenshots.map(name => path.join(outputDir, name)), failures }, null, 2));
  app.exit(failures.length ? 1 : 0);
}
const watchdog = setTimeout(() => { void finish(new Error("Smoke exceeded 60 seconds")); }, 60000);
run().then(() => { clearTimeout(watchdog); return finish(); }, error => { clearTimeout(watchdog); return finish(error); });
