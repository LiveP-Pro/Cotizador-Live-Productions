"use strict";
const assert = require("node:assert/strict"), test = require("node:test");
const { harness } = require("./helpers/equipment-draft-transfer-harness.cjs");
const Presentation = require("../equipment-transfer-presentation.js");

// Independent current synthetic input. No real event, workbook, catalog,
// inventory snapshot, account or confirmed route is loaded by this audit.
function fixture(quantity = 3) {
  const at = (day, hour) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
  const inventory = { savedAt: "current-apply-audit", state: { items: [
    { id: "audit-apply-equipment", name: "Equipo portátil para auditoría actual", category: "Audio sintético", itemType: "equipo", quantity },
    { id: "audit-apply-consumable", name: "Insumo descartable para auditoría actual", category: "Consumibles sintéticos", itemType: "consumible", quantity: 3 }
  ], movements: [] } };
  const events = [
    { id: "audit-apply-origin", status: "draft", name: "Celebración sintética de origen", place: "Recinto sintético de origen", date: "2026-12-04", setupApplies: true, setupAt: at(4, 8), startAt: at(4, 12), endAt: at(4, 18), teardownAt: at(4, 19), equipmentInAt: at(7, 22) },
    { id: "audit-apply-destination", status: "draft", name: "Celebración sintética de destino", place: "Recinto sintético de destino", date: "2026-12-06", setupApplies: true, setupAt: at(5, 8), startAt: at(6, 12), endAt: at(6, 18), teardownAt: at(6, 19), equipmentInAt: at(6, 22) }
  ].map(event => ({ ...event, sourceCells: [{ ref: `${event.id}!A1`, value: 3 }, { ref: `${event.id}!B1`, value: inventory.state.items[0].name }, { ref: `${event.id}!C1`, value: "Nota íntegra de auditoría" }],
    sections: [{ title: "Cuadro original actual", notes: ["Nota íntegra de auditoría"], items: [
      { warehouseInventoryId: "audit-apply-equipment", description: inventory.state.items[0].name, quantity: 3 },
      { warehouseInventoryId: "audit-apply-consumable", description: inventory.state.items[1].name, quantity: 4 }
    ] }] }));
  const h = harness({ events, estimates: [] }); h.setStock(inventory);
  return h;
}
const row = (plan, id) => plan.rows.find(entry => entry.warehouseInventoryId === id);
const headerLinks = h => Presentation.summaryHeaders(h.api.result(), h.events()).flatMap(header => header.transfers);
async function verifyTravel(h, travel = "30", handling = "30") {
  await h.click("[data-draft-apply]");
  assert.ok(h.get('[data-draft-verify-travel="0"]'), "la coincidencia condicional necesita minutos antes de aplicar");
  h.get('[data-draft-verify-travel="0"]').value = travel;
  h.get('[data-draft-verify-handling="0"]').value = handling;
  await h.click("[data-draft-verify-accept]");
}

test("auditoría independiente: una coincidencia condicional no aparece aplicada antes de aceptar", async () => {
  const h = fixture(); await h.api.refresh(); await h.api.show();
  assert.equal(h.get("[data-draft-apply]").textContent, "Guardar y aplicar trasiego");
  assert.doesNotMatch(h.modal().textContent, /Guardar sin trasiegos/);
  assert.match(h.get("[data-draft-routes]").textContent, /origen|destino/i);
  assert.equal(h.api.selection().selectedTransferIds.length, 0); assert.equal(headerLinks(h).length, 0);
  assert.equal(row(h.api.result(), "audit-apply-equipment").rental, 3);
  assert.equal(row(h.api.result(), "audit-apply-consumable").purchase, 5);
});

test("auditoría independiente: aplicar verifica sin distancia obligatoria y actualiza origen, destino y renta una sola vez", async () => {
  const h = fixture(), original = h.events(), stock = h.stock(); await h.api.show();
  await verifyTravel(h);
  assert.ok(h.get("[data-draft-confirm-accept]"), "aceptar minutos no confirma silenciosamente el plan");
  assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  await h.click("[data-draft-confirm-accept]");
  assert.equal(h.api.isOpen(), false); assert.equal(h.updates.length, 1);
  const plan = h.api.result(); assert.ok(plan); assert.equal(plan.selectedTransfers.length, 1);
  assert.equal(plan.selectedTransfers[0].quantity, 3);
  assert.equal(row(plan, "audit-apply-equipment").rental, 0);
  assert.equal(row(plan, "audit-apply-consumable").purchase, 5); assert.equal(row(plan, "audit-apply-consumable").rental, 0);
  assert.equal(plan.selectedTransfers.some(route => route.warehouseInventoryId === "audit-apply-consumable"), false);
  const headers = Presentation.summaryHeaders(plan, h.events());
  assert.deepEqual(headers.find(header => header.eventId === original[0].id).transfers.map(link => [link.direction, link.otherEventId]), [["outgoing", original[1].id]]);
  assert.deepEqual(headers.find(header => header.eventId === original[1].id).transfers.map(link => [link.direction, link.otherEventId]), [["incoming", original[0].id]]);
  assert.equal(headers[1].setupDay, "2026-12-05"); assert.equal(headers[1].eventDay, "2026-12-06");
  await h.api.refresh({ force: true }); assert.equal(headerLinks(h).length, 2, "recalcular no duplica encabezados");
  assert.deepEqual(h.stock(), stock); assert.equal(h.events().length, 2);
  assert.deepEqual(h.events().map(event => [event.id, event.name, event.sections, event.sourceCells]), original.map(event => [event.id, event.name, event.sections, event.sourceCells]));
});

test("auditoría independiente: cancelar la verificación y cancelar la confirmación conservan eventos, existencias y selección", async () => {
  for (const stage of ["verification", "confirmation"]) {
    const h = fixture(), before = h.events(), stock = h.stock(); await h.api.show();
    if (stage === "verification") await h.click("[data-draft-apply]"); else await verifyTravel(h);
    await h.click("[data-draft-confirm-cancel]"); await h.click("[data-draft-close]");
    assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
    assert.deepEqual(h.events(), before); assert.deepEqual(h.stock(), stock);
  }
});

test("auditoría independiente: un traslado que llega tarde no se guarda ni reduce la renta", async () => {
  const h = fixture(); await h.api.refresh(); await h.api.show();
  await verifyTravel(h, "5000", "30");
  assert.equal(h.get("[data-draft-confirm-accept]"), null); assert.equal(h.updates.length, 0);
  assert.equal(h.api.selection().selectedTransferIds.length, 0);
  assert.match(h.get("[data-draft-status]").textContent, /viable|horarios|traslado/i);
  h.api.close(); await h.api.refresh();
  assert.equal(row(h.api.result(), "audit-apply-equipment").rental, 3); assert.equal(headerLinks(h).length, 0);
});

test("auditoría independiente: minutos vacíos, negativos o fraccionarios no aplican ningún cambio", async () => {
  for (const value of ["", "-1", "2.5"]) {
    const h = fixture(); await h.api.show(); await verifyTravel(h, value);
    assert.ok(h.get('[data-draft-verify-travel="0"]'));
    assert.match(h.get("[data-draft-verify-status]").textContent, /minutos enteros/i);
    assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  }
});

test("auditoría independiente: cambiar existencias o permisos durante la verificación impide aplicar", async () => {
  for (const reason of ["inventory", "permission"]) {
    const h = fixture(); await h.api.show(); await h.click("[data-draft-apply]");
    h.get('[data-draft-verify-travel="0"]').value = "30"; h.get('[data-draft-verify-handling="0"]').value = "30";
    if (reason === "inventory") { const stock = h.stock(); stock.state.items[0].quantity = 1; h.setStock(stock); } else h.setPermission(false);
    await h.click("[data-draft-verify-accept]");
    assert.match(h.get("[data-draft-verify-status]").textContent, /cambiaron/i);
    assert.equal(h.updates.length, 0); assert.equal(h.api.selection().selectedTransferIds.length, 0);
  }
});

test("auditoría independiente: un evento día 3 sin montaje día 2 jamás recibe trasiego directo día 1", async () => {
  const h = fixture(), changed = h.events(); changed[1].setupAt = "2026-12-06T08:00"; h.setEvents(changed);
  await h.api.refresh(); await h.api.show();
  assert.equal(h.api.result().candidates.length, 0); assert.equal(headerLinks(h).length, 0);
  assert.equal(h.get('[data-draft-verify-travel="0"]'), null);
  await h.click("[data-draft-apply]");
  assert.equal(h.api.selection().selectedTransferIds.length, 0); assert.equal(headerLinks(h).length, 0);
  assert.equal(row(h.api.result(), "audit-apply-equipment").rental, 3);
});

test("auditoría independiente: existencias parciales solo permiten trasladar las unidades propias", async () => {
  const h = fixture(1); await h.api.show(); await verifyTravel(h); await h.click("[data-draft-confirm-accept]");
  const plan = h.api.result(); assert.ok(plan); assert.equal(plan.selectedTransfers.length, 1);
  assert.equal(plan.selectedTransfers[0].quantity, 1); assert.equal(row(plan, "audit-apply-equipment").rental, 4);
  assert.equal(row(plan, "audit-apply-consumable").purchase, 5); assert.equal(h.stock().state.items[0].quantity, 1);
});
