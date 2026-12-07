const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ui = require("../equipment-service-import.js");
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function harness(fetchResponse, options = {}) {
  const elements = new Map();
  const links = [];
  const calls = [];
  const revoked = [];
  const timers = [];
  class Element {
    constructor(id) { this.id = id; this.dataset = {}; this.listeners = {}; this.disabled = false; this.value = ""; this.textContent = ""; }
    addEventListener(event, handler) { this.listeners[event] = handler; }
    async click() { return this.listeners.click?.(); }
    querySelectorAll() { return []; }
    focus() {}
    remove() { this.removed = true; }
  }
  const ids = ["equipmentImportServiceFileButton", "equipmentExportServicesButton", "equipmentServiceImportFileInput", "equipmentServiceImportDialog", "equipmentServiceImportContent", "equipmentServiceImportDialogStatus", "equipmentServiceImportStatus", "equipmentServiceImportCloseButton", "equipmentServiceImportCancelButton", "equipmentServiceImportChooseButton", "equipmentServiceImportSaveButton", "equipmentServiceImportReviewButton", "equipmentServiceImportConfirmDialog", "equipmentServiceImportConfirmContent", "equipmentServiceImportConfirmStatus", "equipmentServiceImportConfirmCloseButton", "equipmentServiceImportConfirmCancelButton", "equipmentServiceImportConfirmAcceptButton"];
  for (const id of ids) elements.set(id, new Element(id));
  const context = vm.createContext({
    module: { exports: {} }, AbortController,
    document: {
      getElementById: (id) => elements.get(id),
      createElement: (tag) => {
        assert.equal(tag, "a");
        const link = new Element("download");
        link.click = () => { link.clicked = true; };
        links.push(link);
        return link;
      },
      body: { append: (link) => { link.appended = true; } }
    },
    URL: { createObjectURL: () => "blob:synthetic-export", revokeObjectURL: (url) => revoked.push(url) },
    setTimeout: (callback, wait) => { timers.push({ callback, wait }); },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return typeof fetchResponse === "function" ? fetchResponse() : fetchResponse;
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "equipment-service-import.js"), "utf8"), context);
  const instance = context.module.exports.init(options);
  return { instance, links, calls, revoked, timers, get: (id) => elements.get(id) };
}

function response({ status = 200, type = XLSX_TYPE, filename = "attachment; filename*=UTF-8''Cuadros%20editables.xlsx", size = 128, error } = {}) {
  return { ok: status >= 200 && status < 300, status, headers: { get: (name) => name === "Content-Type" ? type : name === "Content-Disposition" ? filename : "" }, blob: async () => ({ size }), json: async () => ({ error }) };
}

test("exportar descarga el catálogo actual sin modificar servicios ni abrir importación", async () => {
  const h = harness(response());
  await h.get("equipmentExportServicesButton").click();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, "/api/cuadros-equipo/exportar-servicios.xlsx");
  assert.equal(h.calls[0].init.credentials, "same-origin");
  assert.equal(h.calls[0].init.method, undefined);
  assert.equal(h.calls[0].init.body, undefined);
  assert.equal(h.instance.getState().preview, null);
  assert.equal(h.links.length, 1);
  assert.equal(h.links[0].download, "Cuadros editables.xlsx");
  assert.equal(h.links[0].href, "blob:synthetic-export");
  assert.equal(h.links[0].clicked, true);
  assert.equal(h.links[0].removed, true);
  assert.equal(h.get("equipmentExportServicesButton").disabled, false);
  assert.equal(h.get("equipmentImportServiceFileButton").disabled, false);
  assert.match(h.get("equipmentServiceImportStatus").textContent, /Se inició la descarga de todos los cuadros/);
  assert.equal(h.get("equipmentServiceImportStatus").dataset.error, "false");
  assert.equal(h.revoked.length, 0);
  assert.equal(h.timers[0].wait, 60000);
  h.timers[0].callback();
  assert.deepEqual(h.revoked, ["blob:synthetic-export"]);
});

test("doble clic mientras se prepara el Excel inicia una sola petición", async () => {
  let finish;
  const h = harness(() => new Promise((resolve) => { finish = resolve; }));
  const first = h.instance.exportWorkbook();
  assert.equal(h.get("equipmentExportServicesButton").disabled, true);
  assert.equal(h.get("equipmentImportServiceFileButton").disabled, true);
  await h.instance.exportWorkbook();
  assert.equal(h.calls.length, 1);
  finish(response());
  await first;
  assert.equal(h.links.length, 1);
  assert.equal(h.get("equipmentExportServicesButton").disabled, false);
});

test("no exporta mientras se actualiza la lista de categorías de importación", async () => {
  let finish;
  const h = harness(response(), { beforeOpen: () => new Promise((resolve) => { finish = resolve; }) });
  const importing = h.get("equipmentImportServiceFileButton").click();
  assert.equal(h.get("equipmentExportServicesButton").disabled, true);
  await h.instance.exportWorkbook();
  assert.equal(h.calls.length, 0);
  finish();
  await importing;
  assert.equal(h.get("equipmentExportServicesButton").disabled, false);
});

test("sesión caducada, permisos, respuesta HTML y archivo vacío nunca se descargan como Excel", async () => {
  for (const [payload, expected] of [
    [response({ status: 401 }), /Su sesión terminó/],
    [response({ status: 403 }), /no tiene permiso/],
    [response({ type: "text/html" }), /no devolvió un archivo Excel/],
    [response({ size: 0 }), /Excel está vacío/],
    [response({ status: 500, error: "Error concreto del servidor" }), /Error concreto del servidor/]
  ]) {
    const h = harness(payload);
    await h.instance.exportWorkbook();
    assert.equal(h.links.length, 0);
    assert.match(h.get("equipmentServiceImportStatus").textContent, expected);
    assert.equal(h.get("equipmentServiceImportStatus").dataset.error, "true");
    assert.equal(h.get("equipmentExportServicesButton").disabled, false);
    assert.equal(h.get("equipmentImportServiceFileButton").disabled, false);
  }
});

test("fallo de red permite reintentar sin perder el catálogo", async () => {
  let fail = true;
  const h = harness(() => { if (fail) throw new Error("Sin conexión"); return response(); });
  await h.instance.exportWorkbook();
  assert.match(h.get("equipmentServiceImportStatus").textContent, /Sin conexión/);
  fail = false;
  await h.instance.exportWorkbook();
  assert.equal(h.calls.length, 2);
  assert.equal(h.links.length, 1);
  assert.equal(h.instance.getState().preview, null);
});

test("el nombre de descarga acepta UTF-8 y usa respaldo seguro sin rutas ni extensión incorrecta", () => {
  assert.equal(ui.exportFilename("attachment; filename*=UTF-8''Iluminaci%C3%B3n.xlsx"), "Iluminación.xlsx");
  assert.equal(ui.exportFilename('attachment; filename="Cuadros de servicio.xlsx"'), "Cuadros de servicio.xlsx");
  assert.equal(ui.exportFilename('attachment; filename="../../fuente.xlsx"'), "fuente.xlsx");
  assert.equal(ui.exportFilename('attachment; filename="C:\\datos\\fuente.xlsx"'), "fuente.xlsx");
  assert.equal(ui.exportFilename("attachment; filename*=UTF-8''%zz; filename=seguro.xlsx"), "seguro.xlsx");
  for (const header of ["", "attachment", "attachment; filename=pagina.html", "attachment; filename=..", "attachment; filename*=UTF-8''%zz"]) {
    assert.equal(ui.exportFilename(header), "servicios-equipo-editable.xlsx");
  }
});

test("texto de referencia OCR se conserva en la fuente sin duplicarse como fila de equipo", () => {
  const preview = {
    importToken: "synthetic", source: { fileName: "Mixto.pdf" }, warnings: [{ message: "Revise el texto reconocido" }],
    verification: { complete: true, sourceCellCount: 3, representedCellCount: 3 },
    sourceCells: [{ ref: "P1:A1", value: 0 }, { ref: "P1:B1", value: "Equipo sintético" }, { ref: "P2:L1", value: "Fuente OCR única" }],
    services: [{ name: "Cuadro sintético", mainSections: [{ title: "Audio", items: [[0, "Equipo sintético"]], rows: [
      { type: "item", quantity: 0, description: "Equipo sintético" },
      { type: "reference", referenceOnly: true, description: "Fuente OCR única" }
    ] }] }]
  };
  const html = ui.renderPreview(preview, ui.draftFor(preview), []);
  assert.match(html, /1 cuadro de servicio/);
  assert.match(html, /3 de 3 celdas conservadas/);
  assert.match(html, /Revise el texto reconocido/);
  assert.match(html, /class="equipment-service-import-quantity">0<\/td>/);
  assert.equal((html.match(/Fuente OCR única/g) || []).length, 1);
  assert.doesNotMatch(html, /data-import-row-type="reference"/);
});

test("notas de celdas vacías y notas de equipo aparecen en la revisión sin perder cantidades cero", () => {
  const cells = [
    { ref: "Audio!A3", address: "A3", value: 0, note: "Cantidad confirmada en cero" },
    { ref: "Audio!B3", address: "B3", value: "Equipo sintético", note: "Conservar el cable <AC>" },
    { ref: "Audio!C4", address: "C4", value: null, note: "Nota sin valor visible" },
    { ref: "Audio!D4", address: "D4", value: "", note: { texts: [{ text: "Nota enriquecida", font: { bold: true } }] } }
  ];
  const preview = {
    importToken: "synthetic-notes", verification: { complete: true, sourceCellCount: 4, representedCellCount: 4 }, sourceCells: cells,
    services: [{ name: "Cuadro con notas", mainSections: [{ title: "Audio", items: [[0, "Equipo sintético"]], rows: [
      { type: "item", quantity: 0, description: "Equipo sintético", cells: cells.slice(0, 2) },
      { type: "note", quantity: null, description: "", cells: cells.slice(2) }
    ] }] }]
  };
  const html = ui.renderPreview(preview, ui.draftFor(preview), []);
  const rows = html.split('id="equipmentServiceImportSource"')[0];
  assert.match(rows, /class="equipment-service-import-quantity">0<\/td>/);
  assert.match(rows, /A3 · Nota de celda: Cantidad confirmada en cero/);
  assert.match(rows, /B3 · Nota de celda: Conservar el cable &lt;AC&gt;/);
  assert.match(rows, /Nota de celda: Nota sin valor visible/);
  assert.match(rows, /Nota enriquecida/);
  assert.match(rows, /&quot;bold&quot;:true/);
  assert.match(html, /<td>Audio!A3<\/td><td>0\nNota de celda: Cantidad confirmada en cero/);
  assert.match(html, /<td>Audio!C4<\/td><td>Nota de celda: Nota sin valor visible/);
  assert.match(html, /4 de 4 celdas conservadas/);
  assert.doesNotMatch(html, /<AC>/);
});

test("el único nuevo control vive junto al importador y conserva los demás recursos", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /equipmentImportServiceFileButton[\s\S]*?equipmentExportServicesButton[\s\S]*?equipmentServiceImportFileInput/);
  assert.equal((html.match(/id="equipmentExportServicesButton"/g) || []).length, 1);
  for (const file of ["equipment-service-import.js", "equipment-service-import.css"]) assert.ok(html.includes(`${file}?v=20261201-services-reader-01`));
});
