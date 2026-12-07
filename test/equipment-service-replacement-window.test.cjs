"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { harness, preview, flush } = require("./helpers/equipment-service-draft-ui-harness.cjs");
const UI = require("../equipment-service-import.js");
function fixture() {
  const source = preview();
  source.services.push({ ...structuredClone(source.services[0]), name: "Cuadro nuevo segundo" });
  source.existingTargets = [{ id: "old-one", name: "Servicio existente primero", groupId: "audio" }, { id: "old-two", name: "Servicio existente segundo", groupId: "audio" }];
  return source;
}
async function choose(h, index, value) {
  const input = h.get(`equipmentImportMappingTarget${index}`); input.value = value;
  await h.get("equipmentServiceImportMappingDialog").emit("change", { target: input }); await flush();
}
async function button(h, selector) {
  const dialog = h.get("equipmentServiceImportMappingDialog"), target = dialog.querySelector(selector);
  assert.ok(target); await dialog.emit("click", { target }); await flush();
}
test("sustituir abre una comparación nombrada, conserva ceros y no guarda al elegir", async () => {
  const h = harness({ preview: fixture(), existingServices: { "old-one": { mainSections: [{ title: "Equipo actual", items: [[7, "Descripción actual exclusiva"]] }] } } });
  await h.open(); await h.mode("replace_selected");
  assert.equal(h.get("equipmentServiceImportMappingDialog").open, true);
  assert.match(h.get("equipmentServiceImportMappingDialog").textContent, /Cuadro nuevo segundo/);
  assert.match(h.get("equipmentServiceImportMappingDialog").textContent, /Servicio existente primero/);
  await choose(h, 0, "old-one"); await choose(h, 1, "old-two");
  assert.match(h.get("equipmentServiceImportMappingDialog").textContent, /Descripción actual exclusiva/);
  assert.match(h.get("equipmentServiceImportMappingDialog").querySelector("[data-import-mapping-content]").innerHTML, /quantity">0<\/td>/);
  assert.equal(h.instance.getState().selections[0].targetId, undefined);
  assert.equal(h.put().length, 0); assert.equal(h.plans().length, 0);
  await button(h, "[data-import-mapping-accept]");
  assert.equal(h.get("equipmentServiceImportMappingDialog").open, false);
  assert.deepEqual(Array.from(h.instance.getState().selections, s => s.targetId), ["old-one", "old-two"]);
  assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true);
  await h.review(); await h.accept(); assert.equal(h.put().length, 0);
  await h.click("equipmentServiceImportSaveButton");
  assert.deepEqual(h.put()[0].body.services.map(s => s.targetId), ["old-one", "old-two"]);
});
test("cancelar, X y Escape descartan la elección local sin cambiar el borrador", async () => {
  for (const action of ["[data-import-mapping-close]", "[data-import-mapping-cancel]", "escape"]) {
    const h = harness({ preview: fixture() }); await h.open(); await h.mode("replace_selected");
    const before = JSON.stringify(h.instance.getState().selections);
    await choose(h, 0, "old-two");
    if (action === "escape") await h.get("equipmentServiceImportMappingDialog").emit("cancel"); else await button(h, action);
    assert.equal(h.get("equipmentServiceImportMappingDialog").open, false);
    assert.equal(JSON.stringify(h.instance.getState().selections), before); assert.equal(h.put().length, 0);
  }
});
test("cada cuadro exige una decisión y dos cuadros no pueden sustituir el mismo destino", async () => {
  const h = harness({ preview: fixture() }); await h.open(); await h.mode("replace_selected");
  await button(h, "[data-import-mapping-accept]");
  assert.match(h.get("equipmentServiceImportMappingDialog").textContent, /Cuadro 1: elija/);
  await choose(h, 0, "old-one"); await choose(h, 1, "old-one"); await button(h, "[data-import-mapping-accept]");
  assert.match(h.get("equipmentServiceImportMappingDialog").textContent, /no pueden sustituir el mismo/);
  assert.equal(h.put().length, 0); assert.equal(h.get("equipmentServiceImportMappingDialog").open, true);
  await choose(h, 1, "__new__"); await button(h, "[data-import-mapping-accept]");
  assert.equal(h.instance.getState().selections[0].targetId, "old-one");
  assert.equal(h.instance.getState().selections[1].targetId, "");
  assert.equal(h.instance.getState().selections[1].addAsNew, true);
  await h.review();
  assert.equal(h.plans()[0].body.services[1].addAsNew, true);
});
test("nombre pendiente requiere una corrección explícita y diagnóstico muestra nombres editados", () => {
  const p = preview(); p.services[0].nameNeedsReview = true;
  const selections = UI.draftFor(p, [{ id: "audio", label: "Audio" }]);
  assert.match(UI.selectionError(p, selections, [], { mode: "once" }), /nombre propio/);
  selections[0].name = "Sunday Funday · audio principal";
  assert.equal(UI.selectionError(p, selections, [], { mode: "once" }), "");
  p.comparison = { rows: [{ index: 0, status: "new" }], summary: { added: 1 } };
  const html = UI.renderPreview(p, selections, [], { mode: "once" });
  assert.match(html, /scope="row">Sunday Funday · audio principal/);
  assert.deepEqual(UI.useOncePayload(p, selections).sourceCells, p.sourceCells);
});
