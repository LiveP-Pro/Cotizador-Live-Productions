"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const { documentHarness, flush, copy, deferred } = require("./equipment-draft-transfer-harness.cjs");
const groups = [{ id: "audio", label: "Audio" }];
function preview() {
  const cells = [{ ref: "fresh!A1", sheet: "Audio", value: "Servicio actual" }, { ref: "fresh!A3", sheet: "Audio", value: 0 }, { ref: "fresh!B3", sheet: "Audio", value: "Unidad física <actual>" }];
  return { importToken: "fresh-current-service-token", source: { fileName: "Actual.xlsx", format: "xlsx" }, verification: { complete: true, sourceCellCount: 3, representedCellCount: 3 }, sourceCells: cells,
    services: [{ name: "Servicio actual", sourceSheet: "Audio", mainSections: [{ title: "Audio actual", items: [[0, "Unidad física <actual>"]], notes: ["Nota literal actual"], rows: [{ type: "item", quantity: 0, description: "Unidad física <actual>", cells: cells.slice(1) }] }] }], warnings: [], existingTargets: [] };
}
function harness(options = {}) {
  const document = documentHarness(), proto = Object.getPrototypeOf(document.body), baseMatches = proto.matches;
  proto.matches = function (selector) { const id = selector.match(/^#([\w-]+)$/)?.[1]; return id ? this.attributes.id === id : baseMatches.call(this, selector); };
  Object.defineProperty(proto, "id", { configurable: true, get() { return this.attributes.id || ""; }, set(value) { this.attributes.id = value; } });
  proto.setAttribute = function (name, value) { this.attributes[name] = String(value); };
  proto.removeAttribute = function (name) { delete this.attributes[name]; };
  proto.showModal = function () { this.open = true; };
  proto.close = function () { this.open = false; };
  proto.click = function () { return this.emit("click"); };
  proto.closest = function (selector) { let current = this; while (current) { if (current.matches(selector)) return current; current = current.parentElement; } return null; };
  document.getElementById = id => document.querySelector(`[id="${id}"]`);
  const ids = ["equipmentImportServiceFileButton", "equipmentExportServiceFileButton", "equipmentServiceImportFileInput", "equipmentServiceImportStatus", "equipmentServiceImportDialog", "equipmentServiceImportContent", "equipmentServiceImportDialogStatus", "equipmentServiceImportCloseButton", "equipmentServiceImportCancelButton", "equipmentServiceImportChooseButton", "equipmentServiceImportReviewButton", "equipmentServiceImportSaveButton", "equipmentServiceImportConfirmDialog", "equipmentServiceImportConfirmContent", "equipmentServiceImportConfirmStatus", "equipmentServiceImportConfirmCloseButton", "equipmentServiceImportConfirmCancelButton", "equipmentServiceImportConfirmAcceptButton"];
  document.body.innerHTML = ids.map(id => `<${id.endsWith("Dialog") ? "dialog" : "div"} id="${id}"></${id.endsWith("Dialog") ? "dialog" : "div"}>`).join("");
  for (const id of ids.filter(id => id.endsWith("Dialog"))) document.getElementById(id).open = false;
  const calls = [], saved = [], source = options.preview || preview();
  const context = vm.createContext({ console, document, AbortController, setTimeout, clearTimeout, URL, Blob, fetch: async (url, init = {}) => {
    const call = { url, method: init.method || "GET", body: typeof init.body === "string" ? JSON.parse(init.body) : init.body, signal: init.signal }; calls.push(call);
    if (call.method === "DELETE") return { ok: true, status: 204, json: async () => ({}) };
    if (url.endsWith("/importar-archivo")) return options.upload ? options.upload(call) : { ok: true, status: 200, json: async () => copy(source) };
    if (url.endsWith("/importar-servicios/plan")) {
      if (options.plan) return options.plan(call);
      return { ok: true, status: 200, json: async () => ({ mode: call.body.mode, fingerprint: "f".repeat(64), summary: { added: source.services.length, updated: 0, unchanged: 0, removed: 0 }, rows: source.services.map((service, index) => ({ index, name: service.name, status: "new" })), blockers: [] }) };
    }
    if (call.method === "PUT") {
      if (options.save) return options.save(call);
      return { ok: true, status: 200, json: async () => ({ baseCatalogVersion: "fresh-base", groups: {}, services: { current: { name: source.services[0].name, groupId: "audio", mainSections: copy(source.services[0].mainSections) } }, updatedCount: 0, addedCount: 1 }) };
    }
    throw new Error("Unexpected QA request: " + call.method + " " + url);
  } });
  context.window = context; context.confirm = () => { throw new Error("No native confirmation: custom Aceptar/Cancelar/X is required"); };
  vm.runInContext(fs.readFileSync(require.resolve("../../equipment-service-import.js"), "utf8"), context);
  const instance = context.EquipmentServiceImport.init({ groups, baseVersion: "fresh-base", existingServices: options.existingServices, onSaved: result => saved.push(copy(result)), onUseOnce: options.useOnce });
  const get = id => { const element = document.getElementById(id); assert.ok(element, id); return element; };
  const click = async id => { await get(id).emit("click"); await flush(); };
  return { instance, document, calls, saved, get, click, put: () => calls.filter(call => call.method === "PUT"), plans: () => calls.filter(call => call.url.endsWith("/plan")),
    async open() {
      await instance.openFile({ name: "Actual.xlsx", size: 4, arrayBuffer: async () => new ArrayBuffer(4) }); await flush();
      const radio = get("equipmentServiceImportContent").querySelector('[data-import-mode][value="add_new"]');
      if (radio) { radio.checked = true; await get("equipmentServiceImportContent").emit("change", { target: radio }); await flush(); }
    },
    async review() { await click("equipmentServiceImportReviewButton"); },
    async accept() { await click("equipmentServiceImportConfirmAcceptButton"); },
    async mode(value) { const radio = get("equipmentServiceImportContent").querySelector(`[data-import-mode][value="${value}"]`); assert.ok(radio); radio.checked = true; await get("equipmentServiceImportContent").emit("change", { target: radio }); await flush(); },
    async editName(value) { const input = get("equipmentImportServiceName0"); input.value = value; await get("equipmentServiceImportContent").emit("input", { target: input }); await flush(); } };
}

module.exports={harness,preview,flush,deferred};
