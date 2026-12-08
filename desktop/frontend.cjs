"use strict";

// Applied only while staging the desktop bundle. The web source stays untouched.
function replaceOnce(source, before, after, label) {
  if (source.split(before).length !== 2) throw new Error(`Desktop transform no longer matches ${label}`);
  return source.replace(before, () => after);
}

function replaceFunction(source, start, next, replacement) {
  const from = source.indexOf(start);
  const to = source.indexOf(next, from + start.length);
  if (from < 0 || to < 0 || source.indexOf(start, from + start.length) >= 0) {
    throw new Error(`Desktop transform no longer matches ${start}`);
  }
  return source.slice(0, from) + replacement + "\n\n" + source.slice(to);
}

function desktopUiRuntime() {
  const indicator = document.querySelector("#desktopConnectionStatus");
  // Browser connectivity does not describe the embedded local service.
  if (indicator) indicator.textContent = "Datos guardados en esta computadora";
  let opened = false;
  document.querySelector("#desktopStartupRetry")?.addEventListener?.("click", () => { if (!opened) window.location.reload(); });
  window.LiveDesktopUi = Object.freeze({
    ready() {
      opened = true;
      const startup = document.querySelector("#desktopStartup");
      if (startup) startup.hidden = true;
    },
    showStartupError() {
      const startup = document.querySelector("#desktopStartup"), title = document.querySelector("#desktopStartupTitle"), message = document.querySelector("#desktopStartupMessage"), retry = document.querySelector("#desktopStartupRetry");
      if (startup) startup.hidden = false;
      if (title) title.textContent = "No se pudieron abrir los datos locales";
      if (message) message.textContent = opened
        ? "El contenido abierto se conserva. Vuelva a intentar la operación; si el problema continúa, guarde sus cambios antes de volver a abrir la aplicación."
        : "Vuelva a intentarlo. Si el problema continúa, vuelva a abrir la aplicación o complete la importación inicial de datos.";
      // Retrying a fresh start is safe; never reload an open edited document.
      if (retry) retry.hidden = opened;
    },
    async saveFiles(files) {
      if (typeof window.LiveDesktop?.saveFiles !== "function") {
        throw new Error("No se pudo abrir la exportación de archivos. Cierre y vuelva a abrir la aplicación; sus datos locales se conservan.");
      }
      const result = await window.LiveDesktop.saveFiles(files);
      if (result?.canceled) return result;
      if (!result?.saved || !Array.isArray(result.fileNames) || result.fileNames.length !== files.length) {
        throw new Error("No se confirmó el guardado completo de los archivos en la computadora.");
      }
      return result;
    },
    async saveBlob(name, blob) {
      return this.saveFiles([{ name, type: blob.type.split(";")[0], bytes: new Uint8Array(await blob.arrayBuffer()) }]);
    }
  });
}

function desktopSetActivePage(page) {
  const desktopPages = ["requerimiento-equipo", "contabilidad-equipo"];
  const canOpen = (candidate) => desktopPages.includes(candidate)
    && Boolean(window.LIVE_SESSION?.authenticated)
    && Boolean(window.LiveAccess?.canPage(window.LIVE_SESSION, candidate));
  const validPage = canOpen(page) ? page : desktopPages.find(canOpen);
  elements.sitePages.forEach((section) => {
    section.classList.toggle("is-active", Boolean(validPage) && section.dataset.page === validPage);
  });
  elements.siteMenuButtons.forEach((button) => {
    button.classList.toggle("is-active", Boolean(validPage) && button.dataset.pageLink === validPage);
  });
  const denied = document.querySelector("#desktopAccessNotice");
  if (denied) denied.hidden = Boolean(validPage);
  const hash = validPage ? `#${validPage}` : "#sin-acceso";
  if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
  setMenuOpen(false);
}

function desktopShowApp() {
  elements.loginView.classList.add("is-hidden");
  elements.siteApp.classList.remove("is-hidden");
  window.LiveDesktopUi?.ready();
  setActivePage(window.location.hash.replace("#", "") || "requerimiento-equipo");
}

function desktopEquipoStorageError() {
  elements.loginView.classList.add("is-hidden");
  window.LiveDesktopUi?.showStartupError();
}

async function desktopInitializeAccess() {
  bindSiteEvents();
  try {
    const response = await fetch("/api/sesion", { credentials: "same-origin", cache: "no-store" });
    const session = await readApiJson(response);
    if (!response.ok || !session?.authenticated) throw new Error("Almacenamiento local no disponible.");
    updateLiveSession(session);
    showApp();
    startQuoteApp();
  } catch { showLogin(); }
}

function desktopLuxuryStorageError() {
  $("#login-view").hidden = true;
  window.LiveDesktopUi?.showStartupError();
}

function desktopLuxuryShowApp() {
  $("#login-view").hidden = true;
  $("#app-shell").hidden = false;
  $("#app-shell").classList.add("sidebar-collapsed");
  window.LiveDesktopUi?.ready();
  renderNav();
  const requestedModule = new URLSearchParams(window.location.search).get("module");
  navigate(canOpenModule(requestedModule) ? requestedModule : defaultModuleId());
}

async function desktopEquipmentCopy(data, savedLabel, editablePayload) {
  // Serialize the editable snapshot before waiting for the PDF or the OS dialog.
  const fileName = cleanEquipmentFilePart(data?.fileName || "Cuadro de Equipo.pdf", "Cuadro de Equipo.pdf");
  const jsonFileName = cleanEquipmentJsonFilePart(data?.jsonFileName || equipmentEditableJsonFileName(fileName), equipmentEditableJsonFileName(fileName));
  const editableJson = editablePayload == null ? null : JSON.stringify({
    ...editablePayload, fileName, pdfFileName: fileName, jsonFileName,
    pdfUrl: data?.pdfUrl || "", jsonUrl: data?.jsonUrl || "",
    absolutePdfUrl: data?.absolutePdfUrl || "", absoluteJsonUrl: data?.absoluteJsonUrl || ""
  }, null, 2);
  const rawUrl = data?.pdfUrl || data?.absolutePdfUrl;
  if (!rawUrl) throw new Error("La aplicación no devolvió la dirección del PDF generado.");
  const url = new URL(rawUrl, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/cuadros-equipo/")) {
    throw new Error("La aplicación devolvió una dirección de PDF no válida.");
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 60000);
  let bytes;
  try {
    const response = await fetch(url.href, { credentials: "same-origin", signal: controller.signal, cache: "no-store" });
    if (!response.ok) throw new Error("No se pudo recuperar el PDF generado. Sus datos locales se conservan.");
    const type = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/pdf") throw new Error("La aplicación no devolvió un PDF válido.");
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 5 || bytes.length > 100 * 1024 * 1024 || String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-") {
      throw new Error("El PDF recibido está vacío, no es válido o supera 100 MB.");
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error("La lectura del PDF tardó demasiado. Sus datos locales se conservan.");
    throw error;
  } finally { window.clearTimeout(timer); }
  const files = [{ name: fileName, type: "application/pdf", bytes }];
  if (editableJson !== null) files.push({ name: jsonFileName, type: "application/json", bytes: new TextEncoder().encode(editableJson) });
  const result = await window.LiveDesktopUi.saveFiles(files);
  if (result.canceled) return `${savedLabel} en esta aplicación. Exportación cancelada; los archivos de la carpeta de destino no se actualizaron.`;
  return `${savedLabel} en esta aplicación y exportado a la carpeta seleccionada: ${result.fileNames.join(" + ")}.`;
}

async function desktopSaveEquipmentPdf(mode = "full") {
  if (desktopEquipmentSaveBusy) {
    const status = equipmentQuery("#equipmentSaveStatus");
    if (status) status.textContent = "Espere a que termine el guardado actual.";
    return;
  }
  desktopEquipmentSaveBusy = true;
  const buttons = [...document.querySelectorAll('button[id^="equipmentSave"][id$="PdfButton"]')];
  const previous = buttons.map((button) => button.disabled);
  buttons.forEach((button) => { button.disabled = true; });
  try { return await desktopSaveEquipmentPdfFlow(mode); }
  finally {
    desktopEquipmentSaveBusy = false;
    buttons.forEach((button, index) => { button.disabled = previous[index]; });
    window.LiveAccess?.applyUi(document, window.LIVE_SESSION);
  }
}

function desktopRouteLocation(route) {
  const from = workEvents.find(event => event.id === route.fromEventId) || { place: route.fromPlace };
  const to = workEvents.find(event => event.id === route.toEventId) || { place: route.toPlace };
  return `<p class="equipment-local-route">Salida: ${esc(from.place || from.name || "Ubicación pendiente")} · Destino: ${esc(to.place || to.name || "Ubicación pendiente")}. Confirme manualmente los minutos de traslado.</p>`;
}

async function desktopManualLuxuryRoute(form) {
  const status = $("[data-route-status]", form);
  const button = $("[data-calculate-route]", form);
  if (status) status.textContent = "Ingrese la distancia y el tiempo de traslado manualmente. Las tarifas y el precio final se calculan en esta computadora.";
  if (button) button.disabled = false;
}

// These are UI phrases only: no API contracts, stored values or identifiers change.
function localServiceWording(source) {
  return source.replaceAll("El servidor", "La aplicación")
    .replaceAll("el servidor", "la aplicación")
    .replaceAll("del servidor", "de la aplicación")
    .replaceAll("en servidor", "en esta computadora")
    .replaceAll("desde servidor", "desde esta computadora")
    .replaceAll("este navegador", "esta aplicación")
    .replaceAll("Su sesión terminó. Inicie sesión nuevamente para ", "Vuelva a abrir la aplicación para ")
    .replaceAll("Su sesión terminó. Inicie sesión de nuevo y vuelva a elegir el archivo.", "No se pudo abrir el almacenamiento local. Vuelva a elegir el archivo.")
    .replaceAll("Su sesión terminó. Inicie sesión y vuelva a abrir el reporte.", "No se pudo abrir el almacenamiento local. Vuelva a abrir el reporte.")
    .replaceAll("Inicie sesión de nuevo y vuelva a intentarlo.", "Vuelva a abrir la aplicación e inténtelo nuevamente.")
    .replaceAll("Inicie sesión para consultar la agenda y el inventario.", "Vuelva a abrir la aplicación para consultar la agenda y el inventario.")
    .replaceAll("Revise su sesión y vuelva a intentarlo.", "Vuelva a abrir la aplicación e inténtelo nuevamente.")
    .replaceAll("Su sesión no permite esta operación. Inicie sesión nuevamente o revise sus permisos.", "La operación local no está disponible. Vuelva a abrir la aplicación.")
    .replaceAll("Su usuario no tiene permiso para ", "La aplicación no está disponible para ")
    .replaceAll("Su usuario ya no tiene permiso para ", "La aplicación no está disponible para ")
    .replaceAll("Su usuario no tiene acceso a las bitácoras.", "Las bitácoras locales no están disponibles.")
    .replaceAll("cambios hechos por otros usuarios", "otros cambios guardados");
}

const connectionMarkup = '<p id="desktopConnectionStatus" class="desktop-connection no-print" role="status">Datos guardados en esta computadora</p>';
const startupMarkup = '<section id="desktopStartup" class="desktop-startup no-print" role="status"><h1 id="desktopStartupTitle">Abriendo datos locales…</h1><p id="desktopStartupMessage">La aplicación estará lista en un momento.</p><button id="desktopStartupRetry" type="button" hidden>Reintentar</button></section>';
const connectionStyles = '<style id="desktop-shell-style">.desktop-connection{position:fixed;bottom:6px;right:12px;z-index:40;margin:0;padding:4px 9px;border-radius:6px;background:#f4f5f6;color:#43515b;font:11px/1.4 system-ui,sans-serif;pointer-events:none}.desktop-startup{max-width:620px;margin:48px auto;padding:24px;font:16px/1.5 system-ui,sans-serif}.desktop-startup[hidden],#loginView,#login-view,#logoutButton,#logout-button,#liveCurrentUser,#liveDeveloperNotice{display:none!important}@media print{.desktop-connection,.desktop-startup{display:none!important}}</style>';

function transformEquipoHtml(source) {
  let result = replaceOnce(source, "<title>Cotizador Live Productions</title>", "<title>Equipo · Live Productions</title>", "Equipo title");
  result = replaceFunction(result, '    <section id="loginView"', '    <div id="siteApp"', '    <section id="loginView" class="is-hidden" hidden></section>\n' + startupMarkup);
  result = replaceOnce(result, '<button id="logoutButton" class="logout-button" type="button">Salir</button>', "", "Equipo no logout");
  result = replaceOnce(result, '<span id="liveCurrentUser" aria-label="Usuario actual"></span>', "", "Equipo no account badge");
  result = result.replace(/\s*<p id="liveDeveloperNotice"[^>]*>[\s\S]*?<\/p>/, "");
  result = replaceOnce(result, 'href="#inicio" data-page-link="inicio" aria-label="Inicio Live Productions"', 'href="#requerimiento-equipo" data-page-link="requerimiento-equipo" aria-label="Requerimiento de equipo"', "Equipo brand");
  for (const page of ["inicio", "quienes", "cotizador", "requerimientos"]) {
    const re = new RegExp(`\\s*<button type="button" data-page-link="${page}">[^<]*<\\/button>`);
    if (!re.test(result)) throw new Error(`Desktop menu missing ${page}`);
    result = result.replace(re, "");
  }
  const divisionStart = result.indexOf('        <div class="division-heading">');
  const divisionEnd = result.indexOf("      </aside>", divisionStart);
  if (divisionStart < 0 || divisionEnd < 0) throw new Error("Desktop division menu not found");
  result = result.slice(0, divisionStart) + result.slice(divisionEnd);
  result = replaceOnce(result, '<div id="siteApp" class="site-app is-hidden">', '<div id="siteApp" class="site-app is-hidden">\n<p id="desktopAccessNotice" hidden>No se pudieron abrir los módulos locales. Vuelva a abrir la aplicación.</p>', "Equipo access message");
  result = replaceOnce(result, "</head>", connectionStyles + '<style>[data-page]:not([data-page="requerimiento-equipo"]):not([data-page="contabilidad-equipo"]){display:none!important}</style></head>', "Equipo styles");
  return replaceOnce(result, "</body>", connectionMarkup + "</body>", "Equipo connection");
}

function transformEquipoApp(source) {
  let result = replaceFunction(source, "function setActivePage(page) {", "function liveCan(permission)", desktopSetActivePage.toString().replace("desktopSetActivePage", "setActivePage"));
  result = replaceFunction(result, 'function showLogin(message = "") {', "function showApp() {", desktopEquipoStorageError.toString().replace("desktopEquipoStorageError", "showLogin"));
  result = replaceFunction(result, "function showApp() {", "async function submitLogin(event)", desktopShowApp.toString().replace("desktopShowApp", "showApp"));
  result = replaceFunction(result, "async function submitLogin(event) {", "function selectedExtrasForQuote() {", "// Desktop starts directly from its local data service; there is no login or logout action.");
  result = replaceFunction(result, "function startQuoteApp() {", "async function initializeAccess()", "function startQuoteApp() { /* This desktop product only starts the two equipment modules. */ }");
  result = replaceOnce(result, "  bindRequirementsEvents();", "  // Requirements board belongs to the web product, not this desktop product.", "Equipment event bootstrap");
  result = replaceOnce(result, '  elements.loginForm.addEventListener("submit", submitLogin);\n  elements.logoutButton.addEventListener("click", logout);\n', "", "Equipo direct bootstrap controls");
  result = replaceOnce(result, 'setActivePage(window.location.hash.replace("#", "") || "cotizador");', 'setActivePage(window.location.hash.replace("#", "") || "requerimiento-equipo");', "Equipment hash default");
  result = replaceFunction(result, "async function initializeAccess() {", "initializeAccess();", desktopInitializeAccess.toString().replace("desktopInitializeAccess", "initializeAccess"));
  return `(${desktopUiRuntime.toString()})();\n${localServiceWording(result)}`;
}

function transformEquipment(source) {
  let result = replaceFunction(source, "async function saveEquipmentPdfCopyToComputer(", "async function saveEquipmentPdfOnlyCopyToComputer(", `${desktopEquipmentCopy.toString()}\n\nasync function saveEquipmentPdfCopyToComputer(data, savedLabel, editablePayload) {\n  return desktopEquipmentCopy(data, savedLabel, editablePayload);\n}`);
  result = replaceFunction(result, "async function saveEquipmentPdfOnlyCopyToComputer(", 'async function saveEquipmentPdf(mode = "full")', "async function saveEquipmentPdfOnlyCopyToComputer(data, savedLabel) {\n  return desktopEquipmentCopy(data, savedLabel, null);\n}");
  result = replaceOnce(result, 'async function saveEquipmentPdf(mode = "full") {', `let desktopEquipmentSaveBusy = false;\n${desktopSaveEquipmentPdf.toString().replace("desktopSaveEquipmentPdf(", "saveEquipmentPdf(")}\n\nasync function desktopSaveEquipmentPdfFlow(mode = "full") {`, "Equipment save lock");
  const folderStart = result.indexOf('    const canChooseFolder = typeof window.showDirectoryPicker === "function";');
  const generationStart = result.indexOf('    if (status) {\n      status.textContent = mode === "purchase"', folderStart);
  if (folderStart < 0 || generationStart < 0) throw new Error("Equipment folder block not found");
  result = result.slice(0, folderStart) + '    const pdfOnly = mode === "transfer" || mode === "purchase";\n    const directoryHandle = null;\n' + result.slice(generationStart);
  result = replaceOnce(result, '    const html = await equipmentPdfHtml(documentSelector, title);\n    const requestedFileName = equipmentPdfFileName(mode);\n    const editablePayload = pdfOnly ? null : equipmentEditablePayload(mode, { fileName: requestedFileName });', '    const requestedFileName = equipmentPdfFileName(mode);\n    const editablePayload = pdfOnly ? null : JSON.parse(JSON.stringify(equipmentEditablePayload(mode, { fileName: requestedFileName })));\n    const html = await equipmentPdfHtml(documentSelector, title);', "Equipment snapshot");
  result = replaceOnce(result, 'saveEquipmentPdfCopyToComputer(data, savedLabel, equipmentEditablePayload(mode, data), directoryHandle)', 'saveEquipmentPdfCopyToComputer(data, savedLabel, editablePayload, directoryHandle)', "Equipment saved snapshot");
  result = replaceOnce(result, 'const destinationLabel = directoryHandle ? "la carpeta seleccionada" : "las descargas del navegador";', 'const destinationLabel = "la carpeta de destino; el documento permanece guardado en esta aplicación";', "Equipment destination status");
  // Capture the DOM and controls before asset loading, matching the JSON snapshot.
  const assetRead = '  const [stylesheet, logoSource] = await Promise.all([\n    fetch("styles.css", { credentials: "same-origin" }).then((response) => response.text()),\n    equipmentPdfLogoSource()\n  ]);\n';
  result = replaceOnce(result, assetRead, "", "Equipment PDF assets");
  result = replaceOnce(result, '  const sourceHtml = sourceClone?.outerHTML || "";\n  const documentHtml', '  const sourceHtml = sourceClone?.outerHTML || "";\n' + assetRead + '  const documentHtml', "Equipment PDF DOM snapshot");
  result = replaceOnce(result, "Espere a que cargue el inventario actual de Contabilidad de Equipo antes de generar el reporte. Si la conexión falló, vuelva a actualizar el inventario.", "Espere a que cargue el inventario local de Contabilidad de Equipo antes de generar el reporte. Si no está disponible, vuelva a abrir la aplicación o complete la importación inicial de datos.", "Equipment missing local inventory");
  return localServiceWording(result);
}

function transformPlanner(source) {
  const before = "        const url=URL.createObjectURL(blob), link=document.createElement('a'); link.href=url;link.download=name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);\n        status('Descarga lista. Reporte provisional; no se confirmaron reservas ni movimientos de inventario.');";
  const after = "        const saved = await window.LiveDesktopUi.saveBlob(name, blob);\n        if (!current()) return cancelled();\n        if (saved.canceled) { status('Copia en la computadora cancelada. Sus eventos se conservan.'); return { ok: false, cancelled: true }; }\n        status('Archivo guardado en la carpeta seleccionada. Reporte provisional; no se confirmaron reservas ni movimientos de inventario.');";
  return localServiceWording(replaceOnce(source, before, after, "Planner native save"));
}

function transformTransfers(source) {
  let result = replaceFunction(source, "    function navigationLink(route) {", "    function operationLabel(bundle) {", desktopRouteLocation.toString().replace("desktopRouteLocation", "navigationLink"));
  for (const [before, after] of [
    ["!event.mapUrl||!event.startAt", "!event.startAt"],
    ["Horarios, lugares y Google Maps de los eventos", "Horarios y ubicaciones de los eventos"],
    ["Pegue la ubicación de Google Maps y confirme los minutos entre lugares; el enlace no proporciona tráfico ni tiempos automáticos.", "Escriba las ubicaciones y confirme manualmente los minutos y las distancias entre lugares. Los enlaces guardados son referencias; no se consultan mapas ni tráfico."],
    ["Ubicación en Google Maps (opcional)", "Enlace de Google Maps guardado (opcional)"],
    ['placeholder="https://www.google.com/maps/..."', 'placeholder="Enlace de ubicación ya guardado"'],
    ["No se pudo validar Google Maps. Recargue la página antes de aplicar.", "No se pudo validar el enlace de ubicación guardado. Vuelva a abrir la aplicación antes de aplicar."]
  ]) result = replaceOnce(result, before, after, "Offline transfer locations");
  return localServiceWording(result);
}

function transformWorkspace(source) {
  let result = replaceOnce(source, "No se pudo conectar con el servidor. El cuadro se conserva; revise la conexión e intente nuevamente.", "No se pudo abrir el almacenamiento local. El cuadro se conserva; vuelva a abrir la aplicación e intente nuevamente.", "Local workspace unavailable");
  result = replaceOnce(result, "Actualice el navegador para confirmar una ruta de trasiego de forma segura.", "Vuelva a abrir la aplicación para confirmar una ruta de trasiego de forma segura.", "Local workspace integrity");
  return localServiceWording(result);
}

function transformInventory(source) {
  let result = replaceOnce(source, "No se pudo cargar el inventario actual. Se reintentará la conexión; también puede recargar la página. Las ediciones e importaciones están desactivadas hasta recuperarlo.", "No se pudo abrir el inventario guardado en esta computadora. Vuelva a abrir la aplicación o complete la importación inicial de datos. Las ediciones e importaciones permanecen desactivadas hasta verificarlo.", "Local inventory unavailable");
  result = replaceOnce(result, '    window.addEventListener("online", () => {\n      if (warehouseDirty) saveState({ silent: true });\n      else refresh();\n    });\n', "", "Inventory ignores external connectivity");
  result = result.replaceAll("Abra la aplicación desde su servidor", "Vuelva a abrir la aplicación")
    .replaceAll("El navegador bloqueó la ventana de PDF. Permita ventanas emergentes para imprimir.", "No se pudo abrir la ventana de PDF. Vuelva a intentar la impresión.");
  return localServiceWording(result);
}

function transformLuxuryHtml(source) {
  let result = source.replace(/\s*<link rel="manifest"[^>]*>/, "");
  const home = /\s*<a id="live-home-link"[\s\S]*?<\/a>/;
  const install = /\s*<button id="install-button"[\s\S]*?<\/button>/;
  if (!home.test(result) || !install.test(result)) throw new Error("Luxury desktop menu not found");
  result = result.replace(home, "").replace(install, "");
  result = replaceOnce(result, '    <div id="offline-banner" class="offline-banner" hidden>\n      Sin conexión. Puede consultar la interfaz; los cambios requieren internet.\n    </div>\n', "", "Luxury offline banner");
  result = replaceFunction(result, '    <main id="login-view"', '    <div id="app-shell"', '    <main id="login-view" hidden></main>\n' + startupMarkup);
  result = replaceFunction(result, '        <div class="sidebar-footer">', '      </aside>', "");
  result = replaceOnce(result, "</head>", connectionStyles + "</head>", "Luxury styles");
  return replaceOnce(result, "</body>", connectionMarkup + "</body>", "Luxury connection");
}

function transformLuxuryApp(source) {
  let result = replaceFunction(source, "function isRunningAsInstalledApp() {", "async function init() {", "// Native offline application: installation and connectivity do not use browser PWA APIs.");
  result = replaceOnce(result, "  setupPwa();", "  // Local data is available independently of browser connectivity.", "Luxury PWA startup");
  result = replaceFunction(result, "async function login(event) {", "async function init() {", "// Desktop opens its local data directly without account forms.");
  result = replaceFunction(result, '  $("#login-form").addEventListener("submit", login);', '  $("#menu-button").addEventListener', "");
  result = replaceFunction(result, "function showLogin() {", "function showApp() {", desktopLuxuryStorageError.toString().replace("desktopLuxuryStorageError", "showLogin"));
  result = replaceFunction(result, "function showApp() {", "function rememberedLoginUsername() {", desktopLuxuryShowApp.toString().replace("desktopLuxuryShowApp", "showApp"));
  result = replaceFunction(result, "function rememberedLoginUsername() {", "function renderNav() {", "// Desktop does not store or restore account credentials.");
  result = replaceOnce(result, 'if (response.status === 401 && path !== "/api/login") showLogin();', 'if (response.status === 401) showLogin();', "Luxury local storage error");
  result = replaceFunction(result, "async function calculateRouteForForm(form) {", "function quoteMissingInformation(body) {", desktopManualLuxuryRoute.toString().replace("desktopManualLuxuryRoute", "calculateRouteForForm"));
  result = replaceOnce(result, "No fue posible conectar con Luxury Travel. El borrador continúa guardado; revise la conexión y vuelva a intentarlo.", "No se pudo abrir el almacenamiento local de Luxury Travel. El borrador se conserva; vuelva a abrir la aplicación.", "Luxury local storage unavailable");
  result = replaceOnce(result, "El navegador bloqueó la ventana de impresión. Permita ventanas emergentes para este sitio.", "No se pudo abrir la ventana de impresión. Vuelva a intentar la impresión.", "Luxury native printing");
  return `(${desktopUiRuntime.toString()})();\n${localServiceWording(result)}`;
}

function transformAsset(relativePath, content, product) {
  if (!["equipo", "luxury"].includes(product)) throw new Error("Unknown desktop product");
  const path = String(relativePath).replaceAll("\\", "/").replace(/^\/+/, "").replace(/^luxury\/(?:public\/)?/, "");
  const transforms = product === "equipo"
    ? { "index.html": transformEquipoHtml, "app.js": transformEquipoApp, "equipment.js": transformEquipment, "equipment-planner.js": transformPlanner,
      "equipment-draft-transfers.js": transformTransfers, "equipment-workspace.js": transformWorkspace, "inventory.js": transformInventory,
      "equipment-service-import.js": localServiceWording, "equipment-draft-logistics.js": localServiceWording, "equipment-batch-events.js": localServiceWording,
      "equipment-handoffs.js": localServiceWording, "equipment-extras-library.js": localServiceWording, "equipment-event-personalizer.js": localServiceWording }
    : { "index.html": transformLuxuryHtml, "app.js": transformLuxuryApp };
  if (!transforms[path]) return content;
  // Windows checkouts may use CRLF; the verified source anchors use LF.
  // Only normalize text that needs transformation, never binary/pass-through assets.
  const source = (Buffer.isBuffer(content) ? content.toString("utf8") : String(content)).replace(/\r\n/g, "\n");
  const result = transforms[path](source);
  return Buffer.isBuffer(content) ? Buffer.from(result, "utf8") : result;
}

module.exports = { transformAsset };
