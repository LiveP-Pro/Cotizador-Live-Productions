"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const ui = require("../equipment-service-import.js");
const { harness, preview: sourcePreview } = require("./helpers/equipment-service-draft-ui-harness.cjs");
const groups = [{ id: "actual", label: "ACTUAL" }, { id: "otro", label: "OTRO" }];
function preview() {
  return { importToken: "synthetic-current-upload", verification: { complete: true },
    services: ["Iluminación A", "Servicio nuevo"].map(name => ({ name, mainSections: [{ title: "Equipos", items: [[0, "Equipo de prueba"]] }] })),
    existingTargets: [{ id: "existing-id", name: "  ILUMINACION  A ", groupId: "actual" }] };
}
const selections = () => preview().services.map(service => ({ name: service.name, category: "actual", newCategory: "" }));

test("la revisión de catálogo exige una acción permanente explícita y el payload conserva solamente esa decisión", () => {
  const p = preview(), original = JSON.stringify(p);
  assert.throws(() => ui.createPayload(p, selections(), groups, "base"), /Elija qué desea hacer/);
  for (const mode of ["replace_all", "replace_selected", "add_new"]) {
    const payload = ui.createPayload(p, selections(), groups, "base", { mode });
    assert.equal(payload.mode, mode); assert.equal("replaceExistingByName" in payload, false);
  }
  assert.equal(JSON.stringify(p), original); assert.deepEqual(ui.draftFor(p)[0], { name: "Iluminación A", category: "", newCategory: "" });
});

test("la revisión muestra el diagnóstico del servidor, sus cantidades y los servicios que se retirarán", () => {
  const p = preview(), plan = { summary: { added: 1, updated: 1, unchanged: 0, removed: 1 }, rows: [{ index: 0, status: "changed", targetId: "existing-id" }, { index: 1, status: "new" }], blockers: [], removedTargets: [{ id: "old", name: "Servicio retirado de prueba", groupId: "actual" }] };
  const html = ui.renderPreview(p, selections(), groups, { mode: "replace_all", plan });
  assert.match(html, /1 nuevos · 1 por sustituir · 0 sin cambios · 1 por quitar/); assert.match(html, /Con cambios/);
  assert.match(html, /Servicio retirado de prueba/); assert.match(html, /ILUMINACION  A/); assert.match(html, /quantity">0<\/td>/);
});

test("la UI no infiere equivalencias por signos, modelos ni categoría y sólo envía el destino explícito", () => {
  const p = preview(); p.existingTargets[0].name = "Iluminación-A";
  const selected = selections(); selected[0].category = "otro"; selected[0].name = "Iluminación modelo B";
  const automatic = ui.createPayload(p, selected, groups, "base", { mode: "replace_selected" });
  assert.equal(automatic.services[0].name, "Iluminación modelo B"); assert.equal(automatic.services[0].groupId, "otro"); assert.equal("targetId" in automatic.services[0], false);
  selected[0].targetId = "existing-id";
  assert.equal(ui.createPayload(p, selected, groups, "base", { mode: "replace_selected" }).services[0].targetId, "existing-id");
  assert.equal("targetId" in ui.createPayload(p, selected, groups, "base", { mode: "add_new" }).services[0], false);
});

test("una coincidencia ambigua permanece bloqueada y cambiar de acción no la guarda sin otra revisión", async () => {
  const h = harness({ plan: async call => ({ ok: true, status: 200, json: async () => ({ mode: call.body.mode, fingerprint: "a".repeat(64), summary: { added: 0, updated: 0, unchanged: 0, removed: 0 }, rows: [{ index: 0, status: "ambiguous" }], blockers: ["Hay varios servicios actuales con el mismo nombre y categoría."] }) }) });
  await h.open(); await h.mode("replace_selected"); await h.review(); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true);
  assert.match(h.get("equipmentServiceImportContent").innerHTML, /varios servicios/);
  await h.mode("add_new"); assert.equal(h.instance.getState().approvedFingerprint, ""); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true); assert.equal(h.put().length, 0);
});

test("sin metadatos de correspondencia no se inventan destinos ni una decisión de actualización", () => {
  const p = preview(); delete p.existingTargets;
  const html = ui.renderPreview(p, selections(), groups);
  assert.equal((html.match(/type="radio"/g) || []).length, 4); assert.doesNotMatch(html, /checked/);
  assert.ok(ui.draftFor(p).every(selection => !selection.targetId));
  assert.equal(ui.createPayload(p, selections(), groups, "base", { mode: "replace_selected" }).mode, "replace_selected");
});

test("aplicar categoría a todos conserva la acción y editar una categoría invalida una revisión aceptada", async () => {
  const p = sourcePreview(); p.services.push({ ...structuredClone(p.services[0]), name: "Segundo servicio actual" });
  const h = harness({ preview: p }); await h.open(); await h.mode("replace_selected");
  h.get("equipmentImportBulkCategory").value = "audio"; await h.get("equipmentServiceImportContent").emit("click", { target: h.get("equipmentImportApplyBulkCategory") });
  assert.equal(h.instance.getState().mode, "replace_selected"); assert.ok(h.instance.getState().selections.every(selection => selection.category === "audio"));
  await h.review(); await h.accept(); assert.ok(h.instance.getState().approvedFingerprint);
  const category = h.get("equipmentImportServiceCategory0"); category.value = ui.NEW_CATEGORY;
  await h.get("equipmentServiceImportContent").emit("change", { target: category });
  assert.equal(h.instance.getState().approvedFingerprint, ""); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true);
});

test("un fallo al guardar permite reintentar exactamente la misma acción y anuncia los conteos confirmados", async () => {
  let fail = true;
  const h = harness({ save: async () => fail ? (fail = false, { ok: false, status: 503, json: async () => ({ error: "Reintente con la selección actual" }) })
    : { ok: true, status: 200, json: async () => ({ services: {}, groups: {}, updatedCount: 1, addedCount: 1 }) } });
  await h.open(); await h.mode("replace_selected"); await h.review(); await h.accept(); await h.click("equipmentServiceImportSaveButton");
  assert.equal(h.instance.getState().mode, "replace_selected"); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, false); assert.match(h.get("equipmentServiceImportDialogStatus").textContent, /Reintente/);
  await h.click("equipmentServiceImportSaveButton"); assert.deepEqual(h.put()[0].body, h.put()[1].body);
  assert.match(h.get("equipmentServiceImportStatus").textContent, /1 cuadros sustituidos · 1 nuevos · 0 sin cambios · 0 quitados/); await h.open(); assert.equal(h.instance.getState().approvedFingerprint, "");
});

test("dos cuadros no pueden elegir el mismo destino existente y un destino desconocido se rechaza", () => {
  const p = preview(), selected = selections(); selected.forEach(selection => { selection.targetId = "existing-id"; });
  assert.match(ui.selectionError(p, selected, groups, { mode: "replace_selected" }), /mismo servicio/);
  selected[1].targetId = "no-longer-current";
  assert.match(ui.selectionError(p, selected, groups, { mode: "replace_selected" }), /ya no está disponible/);
});
