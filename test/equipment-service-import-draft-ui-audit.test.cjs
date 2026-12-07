"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {harness,preview,flush,deferred}=require("./helpers/equipment-service-draft-ui-harness.cjs");

test("auditoría UI: leer, revisar y aceptar sólo preparan el borrador; Guardar cambios hace el único PUT", async () => {
  const h = harness(); await h.open(); assert.equal(h.put().length, 0); assert.equal(h.saved.length, 0);
  await h.review(); assert.equal(h.plans().length, 1); assert.equal(h.put().length, 0); assert.equal(h.get("equipmentServiceImportConfirmDialog").open, true);
  await h.accept(); assert.equal(h.put().length, 0); assert.equal(h.saved.length, 0); assert.equal(h.instance.getState().approvedFingerprint, "f".repeat(64));
  await h.click("equipmentServiceImportSaveButton"); assert.equal(h.put().length, 1); assert.equal(h.saved.length, 1);
  assert.equal(h.put()[0].body.planFingerprint, "f".repeat(64)); assert.deepEqual(h.put()[0].body.services, h.plans()[0].body.services);
});

test("auditoría UI: Cancelar, X y Escape de la confirmación descartan todo y nunca guardan", async () => {
  for (const action of ["cancel", "close", "escape"]) {
    const h = harness(); await h.open(); await h.review();
    if (action === "escape") await h.get("equipmentServiceImportConfirmDialog").emit("cancel");
    else await h.click(action === "cancel" ? "equipmentServiceImportConfirmCancelButton" : "equipmentServiceImportConfirmCloseButton");
    assert.equal(h.put().length, 0); assert.equal(h.saved.length, 0); assert.equal(h.instance.getState().preview, null);
    assert.equal(h.get("equipmentServiceImportDialog").open, false); assert.equal(h.get("equipmentServiceImportConfirmDialog").open, false);
    assert.ok(h.calls.some(call => call.method === "DELETE" && call.url.endsWith("fresh-current-service-token")));
  }
});

test("auditoría UI: cerrar el importador después de aceptar conserva el catálogo y borra el borrador", async () => {
  for (const id of ["equipmentServiceImportCloseButton", "equipmentServiceImportCancelButton"]) {
    const h = harness(); await h.open(); await h.review(); await h.accept(); await h.click(id);
    assert.equal(h.put().length, 0); assert.equal(h.saved.length, 0); assert.equal(h.instance.getState().preview, null); assert.equal(h.instance.getState().approvedFingerprint, "");
  }
});

test("auditoría UI: cambiar un campo después de aceptar invalida el plan y exige otra revisión", async () => {
  const h = harness(); await h.open(); await h.review(); await h.accept(); await h.editName("Nombre actual revisado");
  assert.equal(h.instance.getState().approvedFingerprint, ""); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true);
  await h.click("equipmentServiceImportSaveButton"); assert.equal(h.put().length, 0);
  await h.review(); await h.accept(); await h.click("equipmentServiceImportSaveButton");
  assert.equal(h.put().length, 1); assert.equal(h.put()[0].body.services[0].name, "Nombre actual revisado");
});

test("auditoría UI: una respuesta tardía de lectura no reabre un cuadro que ya se cerró", async () => {
  const pending = deferred(), h = harness({ upload: () => pending.promise });
  const opening = h.open(); await flush(); await h.click("equipmentServiceImportCloseButton");
  pending.resolve({ ok: true, status: 200, json: async () => preview() }); await opening;
  assert.equal(h.instance.getState().preview, null); assert.equal(h.get("equipmentServiceImportDialog").open, false); assert.equal(h.put().length, 0);
});

test("auditoría UI: una revisión tardía no aprueba ni recupera un borrador cerrado", async () => {
  const pending = deferred(), h = harness({ plan: () => pending.promise }); await h.open();
  const reviewing = h.review(); await flush(); await h.click("equipmentServiceImportCloseButton");
  pending.resolve({ ok: true, status: 200, json: async () => ({ mode: "add_new", fingerprint: "f".repeat(64), summary: { added: 1, updated: 0, unchanged: 0, removed: 0 }, rows: [], blockers: [] }) }); await reviewing;
  assert.equal(h.instance.getState().preview, null); assert.equal(h.instance.getState().approvedFingerprint, ""); assert.equal(h.get("equipmentServiceImportConfirmDialog").open, false); assert.equal(h.put().length, 0);
});

test("auditoría UI: doble clic al guardar comparte una sola operación y el reintento conserva las decisiones", async () => {
  const pending = deferred(); let attempts = 0;
  const h = harness({ save: async () => { attempts += 1; if (attempts === 1) return pending.promise; return { ok: true, status: 200, json: async () => ({ services: {}, groups: {}, updatedCount: 0, addedCount: 1 }) }; } });
  await h.open(); await h.review(); await h.accept(); const saving = h.click("equipmentServiceImportSaveButton"); await flush();
  await h.click("equipmentServiceImportSaveButton"); assert.equal(h.put().length, 1);
  pending.resolve({ ok: false, status: 503, json: async () => ({ error: "Fallo de red de auditoría, reintente" }) }); await saving;
  assert.equal(h.instance.getState().approvedFingerprint, "f".repeat(64)); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, false);
  await h.click("equipmentServiceImportSaveButton"); assert.equal(h.put().length, 2); assert.deepEqual(h.put()[0].body, h.put()[1].body);
});

test("auditoría UI: plan bloqueado, HTML inválido o sesión perdida nunca habilitan Guardar cambios", async () => {
  for (const kind of ["blocked", "invalid", "unauthorized"]) {
    const h = harness({ plan: async () => kind === "unauthorized" ? { ok: false, status: 401, json: async () => ({}) } : { ok: true, status: 200, json: async () => kind === "invalid" ? {} : ({ mode: "add_new", fingerprint: "f".repeat(64), summary: { added: 0, updated: 0, unchanged: 0, removed: 0 }, rows: [], blockers: ["Hay una coincidencia ambigua en la fuente actual."] }) } });
    await h.open(); await h.review(); assert.equal(h.instance.getState().approvedFingerprint, ""); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true); assert.equal(h.put().length, 0);
  }
});

test("auditoría UI: todas las celdas, notas y el cero se muestran sin ejecutar etiquetas", async () => {
  const source = preview(), original = JSON.stringify(source), h = harness({ preview: source }); await h.open();
  const html = h.get("equipmentServiceImportContent").innerHTML;
  assert.match(html, /quantity">0<\/td>/); assert.match(html, /Nota literal actual/); assert.match(html, /Unidad física &lt;actual&gt;/);
  await h.review(); await h.accept(); assert.equal(JSON.stringify(source), original); assert.equal(h.put().length, 0);
});

test("auditoría UI: un guardado rechazado por sesión o concurrencia exige otra revisión en vez de reintentar a ciegas", async () => {
  for (const status of [401, 403, 409, 410]) {
    const h = harness({ save: async () => ({ ok: false, status, json: async () => ({ error: "La revisión actual ya no puede guardarse." }) }) });
    await h.open(); await h.review(); await h.accept(); await h.click("equipmentServiceImportSaveButton");
    assert.equal(h.instance.getState().approvedFingerprint, ""); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true);
    await h.click("equipmentServiceImportSaveButton"); assert.equal(h.put().length, 1); assert.equal(h.saved.length, 0);
  }
});

test("auditoría UI: un HTTP200 sin catálogo verificable no anuncia éxito ni repite una posible escritura", async () => {
  for (const payload of [{}, { services: [] }]) {
    const h = harness({ save: async () => ({ ok: true, status: 200, json: async () => payload }) });
    await h.open(); await h.review(); await h.accept(); await h.click("equipmentServiceImportSaveButton");
    assert.equal(h.saved.length, 0); assert.equal(h.get("equipmentServiceImportSaveButton").disabled, true);
    assert.doesNotMatch(h.get("equipmentServiceImportDialogStatus").textContent, /quedaron guardados/i);
    await h.click("equipmentServiceImportSaveButton"); assert.equal(h.put().length, 1);
  }
});

test("auditoría UI: reemplazar todo enumera los nombres que se retirarán antes de permitir Aceptar", async () => {
  const h = harness({ plan: async call => ({ ok: true, status: 200, json: async () => ({ mode: call.body.mode, fingerprint: "f".repeat(64), summary: { added: 1, updated: 0, unchanged: 0, removed: 1 }, rows: [{ index: 0, status: "new" }], blockers: [], removedTargets: [{ id: "old-current", name: "Cuadro anterior de auditoría", groupId: "audio" }] }) }) });
  await h.open(); await h.mode("replace_all"); await h.review();
  assert.equal(h.get("equipmentServiceImportConfirmDialog").open, true); assert.match(h.get("equipmentServiceImportConfirmContent").textContent, /Cuadro anterior de auditoría/);
  assert.equal(h.put().length, 0); await h.accept(); assert.equal(h.put().length, 0);
});
