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
  const updateConnection = () => {
    if (!indicator) return;
    indicator.textContent = navigator.onLine === false
      ? "Sin conexión · Los cambios requieren internet"
      : "Datos compartidos · Requiere internet";
  };
  updateConnection();
  window.addEventListener("online", updateConnection);
  window.addEventListener("offline", updateConnection);
  window.LiveDesktopUi = Object.freeze({
    async saveFiles(files) {
      if (typeof window.LiveDesktop?.saveFiles !== "function") {
        throw new Error("No se pudo abrir el guardado de la aplicación. Cierre y vuelva a abrir la aplicación; sus datos compartidos se conservan.");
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
  setActivePage(window.location.hash.replace("#", "") || "requerimiento-equipo");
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
  if (!rawUrl) throw new Error("El servidor no devolvió la dirección del PDF generado.");
  const url = new URL(rawUrl, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/cuadros-equipo/")) {
    throw new Error("El servidor devolvió una dirección de PDF no válida.");
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 60000);
  let bytes;
  try {
    const response = await fetch(url.href, { credentials: "same-origin", signal: controller.signal, cache: "no-store" });
    if (!response.ok) throw new Error("No se pudo recuperar el PDF generado. Sus datos compartidos se conservan.");
    const type = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/pdf") throw new Error("El servidor no devolvió un PDF válido.");
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 5 || bytes.length > 100 * 1024 * 1024 || String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-") {
      throw new Error("El PDF recibido está vacío, no es válido o supera 100 MB.");
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error("La descarga del PDF tardó demasiado. Sus datos compartidos se conservan.");
    throw error;
  } finally { window.clearTimeout(timer); }
  const files = [{ name: fileName, type: "application/pdf", bytes }];
  if (editableJson !== null) files.push({ name: jsonFileName, type: "application/json", bytes: new TextEncoder().encode(editableJson) });
  const result = await window.LiveDesktopUi.saveFiles(files);
  if (result.canceled) return `${savedLabel} en los datos compartidos. Copia en la computadora cancelada; los archivos locales no se actualizaron.`;
  return `${savedLabel} en los datos compartidos y en la carpeta seleccionada: ${result.fileNames.join(" + ")}.`;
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

const connectionMarkup = '<p id="desktopConnectionStatus" class="desktop-connection no-print" role="status">Datos compartidos · Requiere internet</p>';
const connectionStyles = '<style id="desktop-shell-style">.desktop-connection{position:fixed;bottom:6px;right:12px;z-index:40;margin:0;padding:4px 9px;border-radius:6px;background:#f4f5f6;color:#43515b;font:11px/1.4 system-ui,sans-serif;pointer-events:none}@media print{.desktop-connection{display:none!important}}</style>';

function transformEquipoHtml(source) {
  let result = replaceOnce(source, "<title>Cotizador Live Productions</title>", "<title>Equipo · Live Productions</title>", "Equipo title");
  result = replaceOnce(result, '<h1 id="loginTitle">Cotizador Live Productions</h1>', '<h1 id="loginTitle">Equipo · Live Productions</h1>', "Equipo login");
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
  result = replaceOnce(result, '<div id="siteApp" class="site-app is-hidden">', '<div id="siteApp" class="site-app is-hidden">\n<p id="desktopAccessNotice" hidden>Su usuario no tiene acceso a Requerimiento ni a Contabilidad de equipo. Consulte con administración.</p>', "Equipo access message");
  result = replaceOnce(result, "</head>", connectionStyles + '<style>[data-page]:not([data-page="requerimiento-equipo"]):not([data-page="contabilidad-equipo"]){display:none!important}</style></head>', "Equipo styles");
  return replaceOnce(result, "</body>", connectionMarkup + "</body>", "Equipo connection");
}

function transformEquipoApp(source) {
  let result = replaceFunction(source, "function setActivePage(page) {", "function liveCan(permission)", desktopSetActivePage.toString().replace("desktopSetActivePage", "setActivePage"));
  result = replaceFunction(result, "function showApp() {", "async function submitLogin(event)", desktopShowApp.toString().replace("desktopShowApp", "showApp"));
  result = replaceFunction(result, "function startQuoteApp() {", "async function initializeAccess()", "function startQuoteApp() { /* This desktop product only starts the two equipment modules. */ }");
  result = replaceOnce(result, "  bindRequirementsEvents();", "  // Requirements board belongs to the web product, not this desktop product.", "Equipment event bootstrap");
  result = replaceOnce(result, 'setActivePage(window.location.hash.replace("#", "") || "cotizador");', 'setActivePage(window.location.hash.replace("#", "") || "requerimiento-equipo");', "Equipment hash default");
  result = replaceOnce(result, "  if (!isLocalServerAvailable()) {\n    showApp();\n    startQuoteApp();\n    return;\n  }", "  if (!isLocalServerAvailable()) {\n    showLogin(\"Abra la aplicación con conexión para validar su sesión.\");\n    return;\n  }", "Equipment login guard");
  return `(${desktopUiRuntime.toString()})();\n${result}`;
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
  result = replaceOnce(result, 'const destinationLabel = directoryHandle ? "la carpeta seleccionada" : "las descargas del navegador";', 'const destinationLabel = "la computadora; el documento permanece guardado en los datos compartidos";', "Equipment destination status");
  // Capture the DOM and controls before asset loading, matching the JSON snapshot.
  const assetRead = '  const [stylesheet, logoSource] = await Promise.all([\n    fetch("styles.css", { credentials: "same-origin" }).then((response) => response.text()),\n    equipmentPdfLogoSource()\n  ]);\n';
  result = replaceOnce(result, assetRead, "", "Equipment PDF assets");
  result = replaceOnce(result, '  const sourceHtml = sourceClone?.outerHTML || "";\n  const documentHtml', '  const sourceHtml = sourceClone?.outerHTML || "";\n' + assetRead + '  const documentHtml', "Equipment PDF DOM snapshot");
  return result;
}

function transformPlanner(source) {
  const before = "        const url=URL.createObjectURL(blob), link=document.createElement('a'); link.href=url;link.download=name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);\n        status('Descarga lista. Reporte provisional; no se confirmaron reservas ni movimientos de inventario.');";
  const after = "        const saved = await window.LiveDesktopUi.saveBlob(name, blob);\n        if (!current()) return cancelled();\n        if (saved.canceled) { status('Copia en la computadora cancelada. Sus eventos se conservan.'); return { ok: false, cancelled: true }; }\n        status('Archivo guardado en la carpeta seleccionada. Reporte provisional; no se confirmaron reservas ni movimientos de inventario.');";
  return replaceOnce(source, before, after, "Planner native save");
}

function transformLuxuryHtml(source) {
  let result = source.replace(/\s*<link rel="manifest"[^>]*>/, "");
  const home = /\s*<a id="live-home-link"[\s\S]*?<\/a>/;
  const install = /\s*<button id="install-button"[\s\S]*?<\/button>/;
  if (!home.test(result) || !install.test(result)) throw new Error("Luxury desktop menu not found");
  result = result.replace(home, "").replace(install, "");
  result = replaceOnce(result, "</head>", connectionStyles + "</head>", "Luxury styles");
  return replaceOnce(result, "</body>", connectionMarkup + "</body>", "Luxury connection");
}

function transformAsset(relativePath, content, product) {
  if (!["equipo", "luxury"].includes(product)) throw new Error("Unknown desktop product");
  const path = String(relativePath).replaceAll("\\", "/").replace(/^\/+/, "").replace(/^luxury\/(?:public\/)?/, "");
  const transforms = product === "equipo"
    ? { "index.html": transformEquipoHtml, "app.js": transformEquipoApp, "equipment.js": transformEquipment, "equipment-planner.js": transformPlanner }
    : { "index.html": transformLuxuryHtml, "app.js": (source) => `(${desktopUiRuntime.toString()})();\n` + replaceOnce(source, "  setupPwa();", "  // Desktop installation and updates are managed by the native application.", "Luxury PWA startup") };
  if (!transforms[path]) return content;
  // Windows checkouts may use CRLF; the verified source anchors use LF.
  // Only normalize text that needs transformation, never binary/pass-through assets.
  const source = (Buffer.isBuffer(content) ? content.toString("utf8") : String(content)).replace(/\r\n/g, "\n");
  const result = transforms[path](source);
  return Buffer.isBuffer(content) ? Buffer.from(result, "utf8") : result;
}

module.exports = { transformAsset };
