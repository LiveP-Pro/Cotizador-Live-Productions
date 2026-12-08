"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transformAsset } = require("./frontend.cjs");
const root = path.resolve(__dirname, "..");
const read = (file, product = "equipo") => fs.readFileSync(path.join(root, product === "luxury" ? "luxury/public" : "", file), "utf8");
const transformed = (file, product = "equipo") => transformAsset(file, read(file, product), product);
const app = transformed("app.js");
const equipment = transformed("equipment.js");
const equipoScripts = ["app.js", "equipment.js", "equipment-planner.js", "equipment-draft-transfers.js", "equipment-workspace.js", "inventory.js", "equipment-service-import.js", "equipment-draft-logistics.js", "equipment-batch-events.js", "equipment-handoffs.js", "equipment-extras-library.js", "equipment-event-personalizer.js"];
function between(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing function boundary ${start}`);
  return source.slice(a, b);
}
function context(values = {}) {
  return vm.createContext({ URL, TextEncoder, Uint8Array, AbortController, setTimeout, clearTimeout, ...values });
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function fakeClasses() {
  const values = new Set();
  return { values, toggle(name, active) { if (active) values.add(name); else values.delete(name); }, add(name) { values.add(name); }, remove(name) { values.delete(name); }, contains(name) { return values.has(name); } };
}

test("stage transforms valid scripts, keeps source untouched and passes binary assets unchanged", () => {
  for (const product of ["equipo", "luxury"]) {
    const files = product === "equipo" ? equipoScripts : ["app.js"];
    for (const file of files) {
      const original = read(file, product), output = transformAsset(file, Buffer.from(original), product);
      assert.ok(Buffer.isBuffer(output));
      new vm.Script(output.toString());
      assert.equal(read(file, product), original);
    }
  }
  const asset = Buffer.from([0, 255, 4, 5]);
  assert.equal(transformAsset("assets/logo.png", asset, "equipo"), asset);
  assert.throws(() => transformAsset("index.html", "changed source", "equipo"), /no longer matches/);
  assert.throws(() => transformAsset("app.js", "", "unknown"), /Unknown desktop product/);
});

test("Windows CRLF checkouts produce the same transformed bundle as LF for both products", () => {
  for (const product of ["equipo", "luxury"]) {
    const files = product === "equipo" ? ["index.html", ...equipoScripts] : ["index.html", "app.js"];
    for (const file of files) {
      const lf = read(file, product).replace(/\r\n/g, "\n");
      const crlf = lf.replace(/\n/g, "\r\n");
      assert.equal(transformAsset(file, crlf, product), transformAsset(file, lf, product), `${product}/${file} string`);
      assert.deepEqual(transformAsset(file, Buffer.from(crlf), product), transformAsset(file, Buffer.from(lf), product), `${product}/${file} Buffer`);
    }
  }
  const binary = Buffer.from([0, 13, 10, 255, 13, 10]);
  assert.equal(transformAsset("assets/logo.png", binary, "equipo"), binary);
  const untouchedText = "body {\r\n  color: black;\r\n}\r\n";
  assert.equal(transformAsset("styles.css", untouchedText, "luxury"), untouchedText);
});

test("Equipo navigation contains only its two modules, retaining hidden DOM dependencies", () => {
  const html = transformed("index.html");
  const nav = between(html, '<nav class="site-menu">', "</nav>");
  assert.deepEqual([...nav.matchAll(/data-page-link="([^"]+)"/g)].map((item) => item[1]), ["requerimiento-equipo", "contabilidad-equipo"]);
  assert.doesNotMatch(html, /href="\/luxury\//);
  assert.match(html, /id="cotizadorPage"/);
  assert.doesNotMatch(html, /id="loginForm"|id="logoutButton"|type="password"/);
  assert.doesNotMatch(html, /id="liveCurrentUser"|id="liveDeveloperNotice"/);
  assert.match(html, /id="loginView" class="is-hidden" hidden><\/section>/);
  assert.match(html, /Datos guardados en esta computadora/);
  assert.match(html, /Abriendo datos locales/);
  assert.match(html, /\[data-page\]:not\(\[data-page="requerimiento-equipo"\]\)/);
});

test("page router cannot open another module and cannot bypass permissions", () => {
  const pages = ["inicio", "cotizador", "requerimiento-equipo", "contabilidad-equipo"].map(page => ({ dataset: { page }, classList: fakeClasses() }));
  const notice = { hidden: true }, permissions = new Set(["contabilidad-equipo"]), history = [];
  const ctx = context({
    elements: { sitePages: pages, siteMenuButtons: [] },
    document: { querySelector: () => notice }, setMenuOpen() {},
    window: { LIVE_SESSION: { authenticated: true }, LiveAccess: { canPage: (_session, page) => permissions.has(page) }, location: { hash: "#cotizador" }, history: { replaceState: (_a, _b, hash) => history.push(hash) } }
  });
  vm.runInContext(between(app, "function setActivePage(page)", "function liveCan(permission)"), ctx);
  ctx.setActivePage("cotizador");
  assert.deepEqual(pages.filter(page => page.classList.contains("is-active")).map(page => page.dataset.page), ["contabilidad-equipo"]);
  assert.equal(history.at(-1), "#contabilidad-equipo");
  permissions.clear(); ctx.setActivePage("requerimiento-equipo");
  assert.equal(pages.some(page => page.classList.contains("is-active")), false);
  assert.equal(notice.hidden, false);
  assert.equal(history.at(-1), "#sin-acceso");
  permissions.add("requerimiento-equipo"); ctx.window.LIVE_SESSION.authenticated = false;
  ctx.setActivePage("requerimiento-equipo");
  assert.equal(pages.some(page => page.classList.contains("is-active")), false);
});

test("Equipo opens its local modules directly without credential submission or unrelated bootstrap", async () => {
  const pages = [], requests = [];
  let ready = false, errors = 0;
  const ctx = context({
    elements: { loginView: { classList: fakeClasses() }, siteApp: { classList: fakeClasses() } },
    window: { location: { hash: "" }, LiveDesktopUi: { ready() { ready = true; }, showStartupError() { errors++; } } },
    setActivePage: (page) => pages.push(page), bindSiteEvents() {}, updateLiveSession() {},
    fetch: async (...args) => { requests.push(args); return { ok: true, json: async () => ({ authenticated: true, permissions: ["equipment.read"] }) }; },
    readApiJson: response => response.json()
  });
  vm.runInContext(between(app, "function showLogin()", "function selectedExtrasForQuote()"), ctx);
  vm.runInContext(between(app, "function startQuoteApp()", "async function initializeAccess()"), ctx);
  vm.runInContext(between(app, "async function initializeAccess()", "initializeAccess();"), ctx);
  await ctx.initializeAccess();
  assert.deepEqual(pages, ["requerimiento-equipo"]);
  assert.equal(ready, true); assert.equal(errors, 0);
  assert.deepEqual(requests.map(request => request[0]), ["/api/sesion"]);
  assert.doesNotMatch(app, /fetch\("\/api\/(?:login|logout)"/);
  assert.doesNotMatch(between(app, "function bindSiteEvents()", "function startQuoteApp()"), /bindRequirementsEvents\(\)|loginForm|logoutButton/);
  ctx.fetch = async () => { throw new Error("Local service unavailable"); };
  await ctx.initializeAccess();
  assert.equal(errors, 1); assert.equal(pages.length, 1);
  assert.equal(ctx.elements.loginView.classList.contains("is-hidden"), true);
});

test("Luxury preserves current modules but removes account UI, PWA and main-site escape", () => {
  const html = transformed("index.html", "luxury"), js = transformed("app.js", "luxury");
  assert.doesNotMatch(html, /id="(?:live-home-link|install-button)"|rel="manifest"/);
  const init = js.slice(js.indexOf("async function init()"));
  assert.doesNotMatch(init, /setupPwa\(\)/);
  assert.match(init, /api\("\/api\/session"\)/);
  assert.match(js, /const visibleModuleIds = new Set\(\["dashboard", "quotes"\]\)/);
  assert.match(js, /credentials: "same-origin"/);
  assert.doesNotMatch(html, /offline-banner|requieren internet|Rutas y tarifas automáticas/);
  assert.doesNotMatch(js, /navigator\.onLine|serviceWorker|beforeinstallprompt|requiere.*internet/);
  assert.doesNotMatch(html, /id="(?:login-form|logout-button|sidebar-user-name|sidebar-user-role)"|type="password"/);
  assert.match(html, /id="login-view" hidden><\/main>/);
  assert.match(html, /Abriendo datos locales/);
  assert.doesNotMatch(init, /restoreRememberedLoginUsername|login-form|logout-button/);
  assert.doesNotMatch(js, /api\("\/api\/(?:login|logout)"/);
});

test("Luxury bootstrap loads local business data and opens immediately without a login form", async () => {
  const js = transformed("app.js", "luxury"), calls = [], nodes = new Map();
  const node = selector => {
    if (["#live-home-link", "#login-form", "#logout-button", "#login-password"].includes(selector)) return null;
    if (!nodes.has(selector)) nodes.set(selector, { hidden: true, textContent: "", classList: fakeClasses(), addEventListener() {} });
    return nodes.get(selector);
  };
  let loaded = false, ready = false, error = false;
  const ctx = context({
    URLSearchParams, Intl, APP_BASE_PATH: "/luxury", state: {}, $: node,
    window: { location: { hostname: "localhost", search: "" }, LiveDesktopUi: { ready() { ready = true; }, showStartupError() { error = true; } } },
    document: { addEventListener() {} }, api: async route => { calls.push(route); return { user: { name: "Local app", role: "administrador" }, permissions: ["quotes"] }; },
    loadData: async () => { loaded = true; }, renderNav() {}, navigate() {}, canOpenModule: () => false, defaultModuleId: () => "dashboard", openSidebar() {}, closeSidebar() {}, closeModal() {}
  });
  vm.runInContext(between(js, "function showLogin()", "function renderNav()"), ctx);
  vm.runInContext(between(js, "async function init()", "init();"), ctx);
  await ctx.init();
  assert.deepEqual(calls, ["/api/session"]); assert.equal(loaded, true); assert.equal(ready, true);
  assert.equal(node("#app-shell").hidden, false); assert.equal(node("#login-view").hidden, true);
  ctx.api = async () => { throw new Error("Storage unavailable"); };
  await ctx.init();
  assert.equal(error, true); assert.equal(node("#login-view").hidden, true);
  assert.equal(node("#app-shell").hidden, false, "An already open draft is not discarded on storage failure");
});

test("startup errors offer retry only before opening and keep edited screens intact afterward", () => {
  const nodes = new Map(), listeners = new Map(); let reloads = 0;
  const ctx = context({
    document: { querySelector: selector => {
      if (!nodes.has(selector)) nodes.set(selector, { hidden: false, addEventListener: (name, callback) => listeners.set(selector + name, callback) });
      return nodes.get(selector);
    } }, window: { location: { reload() { reloads++; } } }
  });
  vm.runInContext(app.slice(0, app.indexOf("})();") + 5), ctx);
  ctx.window.LiveDesktopUi.showStartupError();
  assert.equal(nodes.get("#desktopStartupRetry").hidden, false);
  listeners.get("#desktopStartupRetryclick")(); assert.equal(reloads, 1);
  ctx.window.LiveDesktopUi.ready(); assert.equal(nodes.get("#desktopStartup").hidden, true);
  ctx.window.LiveDesktopUi.showStartupError();
  assert.equal(nodes.get("#desktopStartupRetry").hidden, true);
  listeners.get("#desktopStartupRetryclick")(); assert.equal(reloads, 1);
  assert.match(nodes.get("#desktopStartupMessage").textContent, /contenido abierto se conserva/);
  assert.doesNotMatch(nodes.get("#desktopStartupMessage").textContent, /usuario|contrase|sesión/);
});

function copyContext(options = {}) {
  const saves = [], requests = [], payload = { nested: { value: "original" } };
  const ctx = context({
    window: { location: { origin: options.origin || "http://localhost" }, setTimeout, clearTimeout, LiveDesktopUi: { saveFiles: async files => { saves.push(files); return options.result || { saved: true, canceled: false, fileNames: files.map(file => file.name) }; } } },
    cleanEquipmentFilePart: value => value, cleanEquipmentJsonFilePart: value => value,
    equipmentEditableJsonFileName: value => value.replace(/\.pdf$/, ".json"),
    fetch: async (...args) => { requests.push(args); return options.response ? await options.response : new Response("%PDF-1.7 test", { headers: { "Content-Type": "application/pdf" } }); }
  });
  vm.runInContext(between(equipment, "async function desktopEquipmentCopy(", "async function saveEquipmentPdfCopyToComputer("), ctx);
  return { ctx, saves, requests, payload, record: { fileName: "Test.pdf", jsonFileName: "Test.json", pdfUrl: "/cuadros-equipo/test.pdf" } };
}

test("native PDF + JSON save makes one request and one file operation from an immutable snapshot", async () => {
  const response = deferred();
  const { ctx, saves, requests, payload, record } = copyContext({ response: response.promise });
  const saving = ctx.desktopEquipmentCopy(record, "Cuadro guardado", payload);
  payload.nested.value = "changed while loading";
  response.resolve(new Response("%PDF-1.7 test", { headers: { "Content-Type": "application/pdf" } }));
  const message = await saving;
  assert.equal(requests.length, 1); assert.equal(saves.length, 1);
  assert.deepEqual(Array.from(saves[0], file => file.name), ["Test.pdf", "Test.json"]);
  assert.equal(JSON.parse(Buffer.from(saves[0][1].bytes).toString()).nested.value, "original");
  assert.equal(Buffer.from(saves[0][0].bytes).toString(), "%PDF-1.7 test");
  assert.match(message, /carpeta seleccionada/);
  assert.equal(requests[0][1].credentials, "same-origin");
  assert.equal(requests[0][0], "http://localhost/cuadros-equipo/test.pdf");
});

test("native save cancel preserves app-local success and never claims exported files were updated", async () => {
  const { ctx, payload, record, saves } = copyContext({ result: { saved: false, canceled: true, fileNames: [] } });
  const result = await ctx.desktopEquipmentCopy(record, "Cuadro guardado", payload);
  assert.match(result, /guardado en esta aplicación/); assert.match(result, /Exportación cancelada/); assert.match(result, /carpeta de destino no se actualizaron/);
  assert.equal(saves.length, 1);
});

for (const [label, response] of [
  ["unauthorized", () => new Response("login", { status: 401 })],
  ["HTML", () => new Response("<html>Login</html>", { headers: { "Content-Type": "text/html" } })],
  ["invalid PDF", () => new Response("invalid", { headers: { "Content-Type": "application/pdf" } })]
]) test(`rejects ${label} before opening a save dialog`, async () => {
  const { ctx, payload, record, saves } = copyContext({ response: response() });
  await assert.rejects(ctx.desktopEquipmentCopy(record, "Guardado", payload));
  assert.equal(saves.length, 0);
});

test("rejects a different host or unrelated file URL without making a request", async () => {
  const { ctx, payload, record, saves, requests } = copyContext();
  for (const url of ["https://other.example/cuadros-equipo/a.pdf", "/api/private.pdf", "file:///tmp/x.pdf"]) {
    await assert.rejects(ctx.desktopEquipmentCopy({ ...record, pdfUrl: url }, "Guardado", payload), /dirección/);
  }
  assert.equal(saves.length, 0); assert.equal(requests.length, 0);
});

test("a stalled PDF fetch is aborted and cannot start a native save", async () => {
  const { ctx, payload, record, saves } = copyContext();
  let expire;
  ctx.window.setTimeout = callback => { expire = callback; return 1; };
  ctx.window.clearTimeout = () => {};
  ctx.fetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const saving = ctx.desktopEquipmentCopy(record, "Guardado", payload);
  expire();
  await assert.rejects(saving, /tardó demasiado/);
  assert.equal(saves.length, 0);
});

test("native runtime distinguishes cancellation, partial failure and confirmed success", async () => {
  const indicator = {};
  const ctx = context({ document: { querySelector: () => indicator }, navigator: { onLine: true }, window: { addEventListener() {}, LiveDesktop: { saveFiles: async () => ({ saved: true, fileNames: ["a.pdf"] }) } } });
  vm.runInContext(app.slice(0, app.indexOf("const packages")), ctx);
  const files = [{ name: "a.pdf" }, { name: "a.json" }];
  await assert.rejects(ctx.window.LiveDesktopUi.saveFiles(files), /guardado completo/);
  ctx.window.LiveDesktop.saveFiles = async () => ({ canceled: true });
  assert.equal((await ctx.window.LiveDesktopUi.saveFiles(files)).canceled, true);
  ctx.window.LiveDesktop.saveFiles = async () => ({ saved: true, fileNames: ["a.pdf", "a.json"] });
  assert.equal((await ctx.window.LiveDesktopUi.saveFiles(files)).saved, true);
  assert.equal(indicator.textContent, "Datos guardados en esta computadora");
});

test("offline browser state never disables native saving or changes the local data indicator", async () => {
  for (const product of ["equipo", "luxury"]) {
    const listeners = [], indicator = {};
    const ctx = context({
      document: { querySelector: () => indicator }, navigator: { onLine: false },
      window: { addEventListener: name => listeners.push(name), LiveDesktop: { saveFiles: async files => ({ saved: true, fileNames: files.map(file => file.name) }) } }
    });
    const js = transformed("app.js", product);
    vm.runInContext(js.slice(0, js.indexOf("})();") + 5), ctx);
    assert.equal(indicator.textContent, "Datos guardados en esta computadora");
    assert.equal((await ctx.window.LiveDesktopUi.saveFiles([{ name: "test.pdf" }])).saved, true);
    assert.deepEqual(listeners, []);
  }
});

test("PDF retrieval uses the actual local origin, including an adjustable fixture port", async () => {
  const origin = "http://127.0.0.1:43819";
  const { ctx, record, payload, requests } = copyContext({ origin });
  await ctx.desktopEquipmentCopy({ ...record, pdfUrl: `${origin}${record.pdfUrl}` }, "Guardado", payload);
  assert.equal(requests[0][0], `${origin}${record.pdfUrl}`);
  await assert.rejects(ctx.desktopEquipmentCopy({ ...record, pdfUrl: "http://localhost/cuadros-equipo/test.pdf" }, "Guardado", payload), /dirección/);
  assert.equal(requests.length, 1);
});

test("offline transfer locations render escaped text, with no Maps navigation or guessed travel time", () => {
  const source = transformed("equipment-draft-transfers.js");
  const ctx = context({
    workEvents: [{ id: "from", place: '<img src=x onerror="bad()">' }, { id: "to", name: "Lugar B" }],
    esc: value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    location: () => { throw new Error("External directions must never be called"); }
  });
  vm.runInContext(between(source, "function navigationLink(route)", "    function operationLabel(bundle)"), ctx);
  const html = ctx.navigationLink({ fromEventId: "from", toEventId: "to" });
  assert.match(html, /&lt;img/); assert.match(html, /Destino: Lugar B/);
  assert.match(html, /manualmente los minutos/); assert.doesNotMatch(html, /<a|href=|<img|https:/);
  assert.match(ctx.navigationLink({}), /Ubicación pendiente/);
  assert.doesNotMatch(source, /directionsUrl|Ver ruta en Google Maps|!event\.mapUrl/);
  assert.match(source, /Los enlaces guardados son referencias; no se consultan mapas ni tráfico/);
});

test("Luxury route action asks for manual values without API calls or overwriting current values", async () => {
  const js = transformed("app.js", "luxury"), status = {}, button = { disabled: true };
  const form = { elements: { kilometers: { value: "42" }, minutes: { value: "50" } } };
  const ctx = context({ $: selector => selector === "[data-route-status]" ? status : button, api: () => { throw new Error("Remote route calculation is forbidden"); } });
  vm.runInContext(between(js, "async function calculateRouteForForm(form)", "function quoteMissingInformation(body)"), ctx);
  await ctx.calculateRouteForForm(form);
  assert.match(status.textContent, /manualmente/); assert.equal(button.disabled, false);
  assert.equal(form.elements.kilometers.value, "42"); assert.equal(form.elements.minutes.value, "50");
  ctx.$ = () => null;
  await ctx.calculateRouteForForm({});
  assert.doesNotMatch(js, /\/api\/routes\/calculate/);
});

test("missing local inventory stays unavailable instead of enabling edits or using cached data", async () => {
  const source = transformed("inventory.js"), messages = [];
  const ctx = context({
    isHttpPage: () => true, loadServerState: async () => { throw new Error("Missing inventory"); },
    setStatus: value => messages.push(value), readLocalState: () => { throw new Error("Must not substitute stale cached inventory"); }
  });
  vm.runInContext('let serverSavedAt="old", persistenceMode="server", state={items:[{id:"stale"}]};\n' + between(source, "  async function loadState()", "  async function saveState(options"), ctx);
  assert.equal(await ctx.loadState(), false);
  assert.equal(vm.runInContext("persistenceMode", ctx), "unavailable");
  assert.equal(vm.runInContext("state.items.length", ctx), 0);
  assert.match(messages[0], /importación inicial de datos/);
  assert.match(messages[0], /desactivadas hasta verificarlo/);
  assert.doesNotMatch(messages[0], /internet|conexión/);
  assert.doesNotMatch(source, /addEventListener\("online"/);
});

test("double click cannot generate twice and native failure releases controls", async () => {
  const operation = deferred(), status = {}, buttons = [{ disabled: false }, { disabled: true }];
  let calls = 0;
  const ctx = context({
    document: { querySelectorAll: () => buttons }, equipmentQuery: () => status,
    window: { LiveAccess: { applyUi() {} } },
    desktopSaveEquipmentPdfFlow: () => { calls++; return operation.promise; }
  });
  vm.runInContext(between(equipment, "let desktopEquipmentSaveBusy", "async function desktopSaveEquipmentPdfFlow("), ctx);
  const saving = ctx.saveEquipmentPdf();
  await ctx.saveEquipmentPdf();
  assert.equal(calls, 1); assert.equal(buttons[0].disabled, true);
  operation.reject(new Error("disk full"));
  await assert.rejects(saving, /disk full/);
  assert.deepEqual(buttons.map(button => button.disabled), [false, true]);
  assert.match(status.textContent, /Espere/);
});

test("full save uses the same snapshot for server editable data and later native copy", async () => {
  const data = { nested: { value: "before" } }, posts = [], copies = [], status = {};
  const ctx = context({
    equipmentQuery: () => status, equipmentHasTransferDrafts: () => false, equipmentExtraEntryBusy: false,
    resolveEquipmentPendingExtraChoices: async () => [], equipmentSharedWorkspace: { enabled: false },
    currentEquipmentService: () => ({}), renderEquipmentPdfPreview() {},
    equipmentPdfFileName: () => "Example.pdf", equipmentEditablePayload: () => data,
    equipmentPdfHtml: async () => { data.nested.value = "after"; return "<html>before</html>"; },
    fetch: async (_url, options) => { posts.push(JSON.parse(options.body)); return new Response(JSON.stringify({ fileName: "Example.pdf", jsonFileName: "Example.json" }), { status: 200 }); },
    saveEquipmentPdfCopyToComputer: async (_record, _label, snapshot) => { copies.push(snapshot); return "Saved"; },
    window: {}
  });
  vm.runInContext(between(equipment, "async function desktopSaveEquipmentPdfFlow(", "function equipmentSimpleEntriesToMap("), ctx);
  await ctx.desktopSaveEquipmentPdfFlow("full");
  assert.equal(posts.length, 1); assert.equal(copies.length, 1);
  assert.equal(posts[0].editableData.nested.value, "before");
  assert.equal(copies[0].nested.value, "before");
  assert.equal(data.nested.value, "after");
});

test("PDF DOM is captured before stylesheet and logo network operations", async () => {
  const response = deferred(); let markup = "<section>before</section>";
  const ctx = context({
    fetch: () => response.promise, equipmentPdfLogoSource: async () => "logo",
    equipmentQuery: () => ({ cloneNode: () => ({ outerHTML: markup, querySelectorAll: () => [] }) }),
    equipmentHtmlWithPdfAssets: html => html, escapeEquipmentHtml: value => value
  });
  vm.runInContext(between(equipment, "async function equipmentPdfHtml(", "async function equipmentUsagePdfHtml("), ctx);
  const rendering = ctx.equipmentPdfHtml();
  markup = "<section>after</section>";
  response.resolve(new Response("body{}"));
  const html = await rendering;
  assert.match(html, /<section>before<\/section>/); assert.doesNotMatch(html, /<section>after<\/section>/);
});
