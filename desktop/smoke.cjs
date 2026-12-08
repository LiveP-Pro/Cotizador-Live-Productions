"use strict";

// Run with Electron, never Node alone. Every API response below is synthetic;
// no HTTP request is forwarded to the production service or any other host.
const { app, BrowserWindow, session, ipcMain } = require("electron");
app.disableHardwareAcceleration();
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const https = require("node:https");
const { X509Certificate } = require("node:crypto");
// Public, disposable TLS fixture. This key never belongs to a deployed service.
const TEST_TLS_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDiW2xIx/ByzQ/i\nmJg6qO8stZNna4WFyZp/b8/5MvAQd0xoIPYHeJ3VfAyBwJa4TEeV6/MlbUmcYgwD\nXTFY0JkC0GOsOeU8zqL+YGMdDG1ik9Feq7mgp5HOx4FFfLVluujYVn622M3vLAff\nTnlAY+ffQSXXMnp6//Sz9mrs9xHMdULUl9QEA6WoBxceUmIb5k+QhuXF57rkpQRX\n47AWq5kOs9QmrYCnse9Q70oZc1bjVOgz+MhdmXrxXMjO0YwIRWQ02v5k4VKm7AZV\ntnEfE09mnBVFrKV7ORDRNi8JcvvphuTMnwHYSWIOUVT3Y2Tn17xfHd3fxpzWruPF\nUoEF6qC5AgMBAAECggEAcNIyiaAmJ4Iv7bgy/+HdvEIQY1bDKWjPub7oQQPzhbGA\ngtIS7qxett5qeW2dceSLNZ1yBnCPZQO1iyOzCdqGuVFWrKv6pzEzKmiuXfcouh6F\nF5OuJPYAhbkIpLLA0yCzF8kcxVQQaKpgjhvV8ZMaKjuVecouJApZVC15I/0NgQLt\nGaEL/QhMXHQC3lpkpv8GGx59Jv2og1HUFA6Z8lmfVIq8RZXEApY9BtjVtjrSWIBC\nVy5CqTZOFKBSKbLL6WQSw+acO39UCEW00hGMgeeE2iFdqpIH5i2T2PfG+NAckMNl\nDawfDk8Au7pXeI0/jVDjbvs/Ee6Gk7O5NSfic01uVQKBgQD5oQXJeaRpMEgqlvUq\nAqOgc6Avy35d4tyfXh9sDYbxqxmAohXwHLcfU4JXgw8otNu0DfUTFdahDelv8tva\nVj0UbthvKN866EyY8tH+tnSZtFRq5pnTwGFslIJ7ZHKjxVAPiKrmv38TX80BA6oC\nCwYJM9vDLsbUSOF3/+QaA0JvfwKBgQDoIlnkH0yAmxKbOTXOX2fGwaQV0pOwDqgS\nK1zQyH9/IOCAXAjag8yJho2RuFBpH0G/14tcwZTyXUiU3jWV40f4r/wVwgrTtq2O\nkgumzeAi1M0CE8bVpZOTahL2a43zVVhyrn18MA7pzeFqdgzRyvRxoMdPx1yWNtbX\niGMYs0SLxwKBgAZ9kVDzwLqbbsTst+MnvmllmDyl5ds7EtFx+Q8uKtwNvtQBYuCj\nXn+KBFGSLsq4KR49XqnoX3RAkFlAz0aWB3CIkUgSn/tAHv27Eoq048M7VRaSeF1x\nGxdfpSTgL7riXnqI6yikwgEW9JWaKslyz+1dU9F3XeQXIQWluaCThR6xAoGAFd1u\ndCNSlGaG6SIJZGfuIXWJ3BhamuG2iQeWlX/dKn9RRiXlG5gAgw+udARVZqFwEv7d\nfJ4rRmzs8kC/8V9YHx+Mcgw18t0pGd29xTdtHjrHGKP+PY98CA2cvaNB2qK2Uw8G\neNUaAoHG8r0t1fD092L6gxQ3L1r4/5I0K1ZvZW8CgYEAkqZuCl5egKA8kkvNrRaC\nI0TvY3a7vumW8sD9k1XGRph/BBxYbxEI7+GbVV9tq4OiKsmHMkrs21hK66KJBOTs\nX7ud8UAkhd/3/MQSme1W94RWYiaIiGVntzAsNeluxRgt8Eilk5hq4RKN8EEnUAmA\naJiam4FuqM5Mynlu7286m6c=\n-----END PRIVATE KEY-----\n";
const TEST_TLS_CERT = "-----BEGIN CERTIFICATE-----\nMIICyTCCAbGgAwIBAgIJAKy4QWUNwcXVMA0GCSqGSIb3DQEBCwUAMBQxEjAQBgNV\nBAMMCWxvY2FsaG9zdDAeFw0yNjEyMDgxNjI3MTFaFw0zNjEyMDUxNjI3MTFaMBQx\nEjAQBgNVBAMMCWxvY2FsaG9zdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoC\nggEBAOJbbEjH8HLND+KYmDqo7yy1k2drhYXJmn9vz/ky8BB3TGgg9gd4ndV8DIHA\nlrhMR5Xr8yVtSZxiDANdMVjQmQLQY6w55TzOov5gYx0MbWKT0V6ruaCnkc7HgUV8\ntWW66NhWfrbYze8sB99OeUBj599BJdcyenr/9LP2auz3Ecx1QtSX1AQDpagHFx5S\nYhvmT5CG5cXnuuSlBFfjsBarmQ6z1CatgKex71DvShlzVuNU6DP4yF2ZevFcyM7R\njAhFZDTa/mThUqbsBlW2cR8TT2acFUWspXs5ENE2Lwly++mG5MyfAdhJYg5RVPdj\nZOfXvF8d3d/GnNau48VSgQXqoLkCAwEAAaMeMBwwGgYDVR0RBBMwEYcEfwAAAYIJ\nbG9jYWxob3N0MA0GCSqGSIb3DQEBCwUAA4IBAQAlav9J8W1d4xi/qat2HFAG3Lvq\nAjpQx6ZQcSeZQzSFkbkcHNUDeqYN4+6TCpMpaa02em2JfyQqHEvWlG+1KSIQbSH/\nls4nPJjmcfRUChQXLEXXCM5qYWsD1VYs33GAAzobZKPHGVlZphSHpT9d8YulnlBa\nh78gS5WuloI+v53VdI1ZrNMITIDINCssLmdznysnJd9xcCnONPP30bjkd3HcfAt5\n3UcRs9lXdxOAnMo03ZJkAhKUrXYklY8/UDsiQzAx2v1CLZgDEs4A6hM9/xtsP3jH\nHDcbwSyxBK/AG0ByZ3A36QZr3bgr3cBw6QBMkZlpMbL5IDZWrXX+yjUCFzz8\n-----END CERTIFICATE-----\n";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}
const productId = argument("product");
if (!["equipo", "luxury"].includes(productId)) throw new Error("Use --product equipo|luxury");
const stageDir = path.resolve(argument("stage-dir") || path.join(__dirname, ".stage", productId));
const outputDir = path.join(__dirname, ".smoke");
const failures = [], warnings = [], traffic = [], remoteCalls = [], screenshots = [];
let win, tempProfile, fixtureServer, fixtureOrigin, finished = false;
const recordFailure = message => failures.push(String(message));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
});
const fixtureCookieName = "desktop_smoke_session";
const fixtureCookieValue = `synthetic-${productId}`;
const fixtureUsername = "desktop-smoke@example.invalid";
const fixturePassword = "synthetic-test-only";
const revision = "smoke-revision-1";
const equipmentSession = { authenticated: true, user: fixtureUsername, displayName: "Prueba de escritorio", isDeveloper: false,
  permissions: ["equipment.read", "equipment.reports", "warehouse.read", "warehouse.logs"] };
const luxurySession = { user: { id: "smoke-user", name: "Prueba de escritorio", role: "operador", email: fixtureUsername }, permissions: ["dashboard", "quotes", "clients"] };
const bootstrap = { ...luxurySession, clients: [], quotes: [], drivers: [], vehicles: [], itineraries: [], history: [],
  rates: { pricePerKm: 5, pricePerMinute: 1, minimumFare: 150, taxPercent: 12 },
  settings: { companyName: "Luxury Travel — prueba", currency: "GTQ", quotePrefix: "PRUEBA", defaultPdfTemplate: "noir" } };
const stock = { savedAt: "2026-01-01T00:00:00.000Z", state: {
  version: 3, items: [{ id: "smoke-stock", name: "Equipo de prueba", category: "Pruebas", quantity: 4, itemType: "equipo", unit: "unidad" }],
  movements: [], logs: [], rentalDraft: [], workshopDraft: [], rentalHistory: [], stockReceipts: []
} };

async function fakeRemote(request) {
  const url = new URL(request.url);
  const cookiePresent = (request.headers.get("cookie") || "").split(/;\s*/).includes(`${fixtureCookieName}=${fixtureCookieValue}`);
  remoteCalls.push({ pathname: url.pathname, method: request.method, cookiePresent });
  const sessionPath = productId === "equipo" ? "/api/sesion" : "/luxury/api/session";
  const loginPath = productId === "equipo" ? "/api/login" : "/luxury/api/login";
  if (url.pathname === sessionPath && request.method === "GET") {
    if (!cookiePresent) return productId === "equipo" ? json({ authenticated: false, permissions: [] }) : json({ error: "Sesión de prueba requerida" }, 401);
    return json(productId === "equipo" ? equipmentSession : luxurySession);
  }
  if (url.pathname === loginPath && request.method === "POST") {
    const submitted = await request.json();
    assert.equal(submitted.username || submitted.email, fixtureUsername, "Synthetic login username");
    assert.equal(submitted.password, fixturePassword, "Synthetic login password");
    return json(productId === "equipo" ? equipmentSession : luxurySession, 200, {
      "Set-Cookie": `${fixtureCookieName}=${fixtureCookieValue}; Path=/; HttpOnly; Secure; SameSite=Lax`
    });
  }
  if (!cookiePresent) {
    recordFailure(`Authenticated API reached without session cookie: ${request.method} ${url.pathname}`);
    return json({ error: "Falta la sesión sintética" }, 401);
  }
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
  fixtureServer = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const input = new Request(new URL(request.url, fixtureOrigin), { method: request.method, headers: request.headers,
        ...(!["GET", "HEAD"].includes(request.method) ? { body } : {}) });
      const result = await fakeRemote(input);
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      recordFailure(`Fixture server: ${error.message}`);
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Synthetic fixture failed" }));
    }
  });
  await new Promise((resolve, reject) => { fixtureServer.once("error", reject); fixtureServer.listen(0, "127.0.0.1", resolve); });
  fixtureOrigin = `https://127.0.0.1:${fixtureServer.address().port}`;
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
  await fs.mkdir(outputDir, { recursive: true });
  tempProfile = await fs.mkdtemp(path.join(os.tmpdir(), `live-desktop-smoke-${productId}-`));
  app.setPath("userData", tempProfile);
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-component-update");
  app.commandLine.appendSwitch("disable-sync");
  await app.whenReady();
  console.log(`Smoke ${productId}: Electron ready; staged UI + synthetic API only.`);
  const ses = session.fromPartition(`smoke-${productId}-${Date.now()}`, { cache: false });
  await startFixtureServer();
  const fixtureFingerprint = new X509Certificate(TEST_TLS_CERT).fingerprint256;
  ses.setCertificateVerifyProc((request, callback) => {
    let fixture = false;
    try { fixture = request.hostname === "127.0.0.1" && new X509Certificate(request.certificate.data).fingerprint256 === fixtureFingerprint; } catch {}
    callback(fixture ? 0 : -2);
  });
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  const handler = createHandler({ appRoot: stageDir, product, manifest, fetchRemote: async (request, options) => {
    // Exercise the real Chromium network/cookie implementation, replacing only
    // the upstream origin. A literal loopback URL cannot fall back to production.
    const original = new URL(request.url);
    const local = new URL(original.pathname + original.search, fixtureOrigin);
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
    return ses.fetch(new Request(local, { method: request.method, headers: request.headers, body }), options);
  } });
  ses.protocol.handle("https", async request => {
    const route = classifyRequest(request.url, request.method, product, manifest);
    if (route.kind === "deny") recordFailure(`Denied unexpected request: ${request.method} ${request.url}`);
    const response = await handler(request);
    const url = new URL(request.url);
    traffic.push({ pathname: url.pathname, method: request.method, kind: route.kind, status: response.status });
    const expectedUnauthenticated = productId === "luxury" && url.pathname === "/luxury/api/session" && response.status === 401 && !remoteCalls.some(call => call.method === "POST");
    if (!response.ok && !expectedUnauthenticated) recordFailure(`Unexpected HTTP ${response.status}: ${url.pathname}`);
    return response;
  });
  ses.protocol.handle("http", request => { recordFailure(`Unexpected HTTP network request: ${request.url}`); return json({ error: "Network disabled in smoke" }, 403); });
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
    const expected401 = productId === "luxury" && /401/.test(entry) && /\/luxury\/api\/session/.test(entry);
    if ((details.level === "error" || details.level === 3) && !expected401) recordFailure(`Renderer console: ${entry}`);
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
  await waitFor(visible(login), "login visible");
  await waitFor(`window.LiveDesktop?.product === ${JSON.stringify(productId)} && typeof window.LiveDesktop?.saveFiles === 'function'`, "sandboxed preload bridge");
  assert.equal(await evaluate("typeof window.require"), "undefined", "Node must not be exposed in renderer");
  assert.equal(await evaluate("document.querySelector('#desktopConnectionStatus')?.textContent"), "Datos compartidos · Requiere internet");
  await capture("login");
  console.log(`Smoke ${productId}: login rendered; submitting synthetic credentials.`);
  await evaluate(productId === "equipo"
    ? `document.querySelector('#loginUser').value=${JSON.stringify(fixtureUsername)}; document.querySelector('#loginPassword').value=${JSON.stringify(fixturePassword)}; document.querySelector('#loginForm').requestSubmit();`
    : `document.querySelector('#login-form input[name=email]').value=${JSON.stringify(fixtureUsername)}; document.querySelector('#login-password').value=${JSON.stringify(fixturePassword)}; document.querySelector('#login-form').requestSubmit();`);
  const home = productId === "equipo" ? "#requerimientoEquipoPage.is-active" : "#app-shell";
  await waitFor(visible(home), "authenticated workspace visible");
  const sessionUrl = productId === "equipo" ? "/api/sesion" : "/luxury/api/session";
  const confirmed = await evaluate(`fetch(${JSON.stringify(sessionUrl)}, {credentials:'same-origin',cache:'no-store'}).then(async response => ({status:response.status,payload:await response.json()}))`);
  assert.equal(confirmed.status, 200, "Session endpoint accepts cookie after login");
  assert.ok(productId === "equipo" ? confirmed.payload.authenticated : confirmed.payload.user, "Authenticated session survived another API request");
  assert.ok(remoteCalls.some(call => call.pathname === sessionUrl && call.cookiePresent), "Fixture received Chromium's session cookie");
  assert.ok((await ses.cookies.get({ url: fixtureOrigin, name: fixtureCookieName })).length, "HTTP-only fixture cookie persisted in isolated Chromium session through ses.fetch");
  assert.equal(await evaluate(`document.cookie.includes(${JSON.stringify(fixtureCookieName)})`), false, "HTTP-only session cookie is not exposed to page JavaScript");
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
    assert.ok(!remoteCalls.some(call => /^\/api\/(?:cotizaciones|requerimientos)(?:\/|$)/.test(call.pathname)), "No unrelated module API calls");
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
  assert.ok(!remoteCalls.some(item => /\.(?:js|css|png|jpe?g|svg|html)$/i.test(item.pathname)), "No static asset went to remote fetch");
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
    await fs.writeFile(path.join(outputDir, `${productId}-report.json`), JSON.stringify({ product: productId, passed: !failures.length, upstream: "HTTPS loopback fixture through real Chromium ses.fetch", screenshots, traffic, remoteCalls, warnings, failures }, null, 2));
  } catch (writeError) { recordFailure(writeError.message); }
  if (win && !win.isDestroyed()) win.destroy();
  fixtureServer?.closeAllConnections();
  fixtureServer?.close();
  // Chromium may still hold files until app.exit; do not block termination on cache cleanup.
  if (tempProfile) void fs.rm(tempProfile, { recursive: true, force: true }).catch(() => {});
  console.log(JSON.stringify({ product: productId, passed: !failures.length, assets: traffic.filter(item => item.kind === "asset").length, syntheticApiCalls: remoteCalls.length, screenshots: screenshots.map(name => path.join(outputDir, name)), failures }, null, 2));
  app.exit(failures.length ? 1 : 0);
}
const watchdog = setTimeout(() => { void finish(new Error("Smoke exceeded 60 seconds")); }, 60000);
run().then(() => { clearTimeout(watchdog); return finish(); }, error => { clearTimeout(watchdog); return finish(error); });
