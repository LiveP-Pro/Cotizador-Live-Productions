"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { harness, copy, flush, deferred, response } = require("./helpers/equipment-draft-transfer-harness.cjs");

function fixture({ split = false, partial = false, blocked = false, pendingTravel = false, alternateDonor = false, consumable = false, unidentified = false } = {}) {
  const refs = Array.from({ length: 10 }, (_, index) => `qa-${index}`);
  const amounts = ids => Object.fromEntries(ids.map(id => [id, 1]));
  const event = (id, day, quantities, extra = {}) => ({ id, name: `Ensayo ${id}`, place: `Sede sintética ${id}`, date: `2026-12-${day}`,
    setupApplies: true, setupAt: `2026-12-${day}T08:00`, startAt: `2026-12-${day}T12:00`, endAt: `2026-12-${day}T20:00`,
    teardownAt: `2026-12-${day}T21:00`, equipmentInAt: "2026-12-14T12:00",
    sourceCells: [{ ref: "A1", value: `Original ${id}` }, { ref: "A2", value: 0 }],
    sections: [{ title: "Cuadro sintético", notes: ["Conservar nota"], items: [...Object.entries(quantities).map(([warehouseInventoryId, quantity]) => ({ warehouseInventoryId, description: `Equipo ${warehouseInventoryId}`, quantity })), { description: "Fila cero", quantity: 0 }] }], ...extra });
  const events = [event("A", "10", amounts(refs.slice(0, 8))), event("B", "11", { [refs[8]]: split ? 2 : 1, [refs[9]]: 1 }),
    event("C", "12", amounts(refs), { setupAt: "2026-12-11T08:00", startAt: "2026-12-12T16:00", ...(partial ? { equipmentDeliveryPlan: [{ warehouseInventoryId: refs[9], quantity: 1, phase: "event" }] } : {}) }),
    event("D", "12", split ? { [refs[8]]: 1 } : { isolated: 1 }), event("E", "11", { alternative: 1 }), event("F", "12", { alternative: 1 })];
  if (alternateDonor) events.find(event => event.id === 'E').sections[0].items = [{ warehouseInventoryId: refs[9], description: `Equipo ${refs[9]}`, quantity: 1 }];
  if (consumable) events.find(event => event.id === 'C').sections[0].items.push({ warehouseInventoryId: 'consumo', description: 'Insumo sintético', quantity: 3 });
  if (unidentified) events.find(event => event.id === 'C').sections[0].items.push({ description: 'Equipo sin identificar QA', quantity: 1 });
  const stock = { savedAt: "fresh-safe-complement-qa", state: { movements: [], items: [...refs, "isolated", "alternative", "consumo"].map(id => ({ id,
    name: id === "consumo" ? "Insumo sintético" : `Equipo ${id}`, quantity: id === refs[8] && split || id === refs[9] && alternateDonor ? 2 : 1, itemType: id === "consumo" ? "consumible" : "equipo", ...(blocked && id === refs[8] ? { inventoryBlockReasons: ["pendiente de revisión"] } : {}) })) } };
  const estimates = events.flatMap(from => events.filter(to => to !== from).map(to => ({ fromPlace: from.place, toPlace: to.place, travelMinutes: 30, handlingMinutes: 30 })))
    .filter(route => !pendingTravel || route.fromPlace !== 'Sede sintética B' || route.toPlace !== 'Sede sintética C');
  const h = harness({ events, estimates }); h.setStock(stock); return { h, events: copy(events), stock: copy(stock), refs };
}
function card(h, from = "A", to = "C") { return h.modal().querySelectorAll("[data-draft-recommendation]").find(element => {
  const label = element.querySelector('[data-draft-pair]')?.attributes['aria-label'] || '';
  return label.includes(`trasiego Ensayo ${from} ·`) && label.includes(`Ensayo ${to} ·`);
}); }
function request(h) { return h.calls.at(-1).body; }
function selected(h) { return h.planFor(h.calls.at(-1)).selectedTransfers; }
function recommended(element, label) { return (element.querySelector('.equipment-draft-safe-complement')?.querySelectorAll('li') || []).some(line =>
  line.querySelector('.equipment-draft-complement-origin')?.textContent.includes('Ensayo B') && line.textContent.includes(`Aporta hasta ${label}`)); }

test("recomienda el saldo exacto desde el viernes y un clic más aceptación completa el destino", async () => {
  const { h, events, stock } = fixture(); await h.api.show();
  const primary = card(h); assert.ok(primary);
  assert.match(primary.textContent, /Cubierto: 80% · Pendiente: 20%/);
  assert.match(primary.textContent, /Completar este evento desde otro origen/);
  assert.ok(recommended(primary, '20%'));
  assert.match(primary.textContent, /Coincidencia del origen:.*la cobertura del destino es el porcentaje principal/);
  const before = copy(request(h));
  await primary.querySelector('[data-draft-complete-destination="C"]').emit("click"); await flush();
  assert.ok(h.get("[data-draft-confirm-accept]"));
  const confirm = h.get("[data-draft-confirm-accept]").parentElement.parentElement.textContent;
  assert.match(confirm, /1 × Equipo qa-8/); assert.match(confirm, /1 × Equipo qa-9/);
  assert.match(confirm, /después del montaje.*2026-12-12 16:00/);
  assert.deepEqual(request(h).selectedTransferIds, before.selectedTransferIds);
  await h.click("[data-draft-confirm-accept]");
  assert.match(card(h).textContent, /Cubierto: 100% · Pendiente: 0%/);
  assert.equal(card(h).querySelector('[data-draft-complete-destination="C"]'), null);
  assert.equal(selected(h).filter(route => route.fromEventId === "B" && route.toEventId === "C").length, 2);
  assert.equal(h.updates.length, 0); assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock);
});

for (const closing of ["cancel", "close"]) test(`cancelar ${closing} conserva todas las cantidades y no aparta el complemento`, async () => {
  const { h } = fixture(); await h.api.show(); const before = copy(request(h));
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit("click"); await flush();
  await h.click(`[data-draft-confirm-${closing}]`);
  assert.deepEqual(request(h), before); assert.match(card(h).textContent, /Cubierto: 80% · Pendiente: 20%/);
  assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0); assert.equal(h.updates.length, 0);
});

test("el complemento usa solo el sobrante del origen y conserva su envío anterior a otro evento", async () => {
  const { h, stock } = fixture({ split: true }); await h.api.show();
  const other = card(h, "B", "D"); assert.ok(other);
  if (!other.querySelector("[data-draft-pair]").checked) { const input = other.querySelector("[data-draft-pair]"); input.checked = true; await input.emit("change"); await flush(); }
  const before = selected(h).filter(route => route.fromEventId === "B" && route.toEventId === "D"); assert.equal(before.length, 1); assert.equal(before[0].quantity, 1);
  const primary = card(h); assert.ok(recommended(primary, '20%'));
  await primary.querySelector('[data-draft-complete-destination="C"]').emit("click"); await flush();
  assert.match(h.get("[data-draft-confirm-accept]").parentElement.parentElement.textContent, /más de un destino.*confirma esta división/);
  await h.click("[data-draft-confirm-accept]");
  assert.match(card(h).textContent, /Cubierto: 100% · Pendiente: 0%/);
  const after = selected(h); for (const route of before) assert.equal(after.find(entry => entry.id === route.id)?.quantity, route.quantity);
  assert.equal(after.filter(route => route.fromEventId === "B" && route.warehouseInventoryId === "qa-8").reduce((sum, route) => sum + route.quantity, 0), 2);
  assert.ok(request(h).splitAuthorizedOrigins.includes("B")); assert.deepEqual(h.stock(), stock);
});

test("una entrega parcial previamente definida no oculta las otras referencias pendientes", async () => {
  const { h } = fixture({ partial: true }); await h.api.show();
  const primary = card(h); assert.ok(recommended(primary, '10%'));
  await primary.querySelector('[data-draft-complete-destination="C"]').emit("click"); await flush(); await h.click("[data-draft-confirm-accept]");
  assert.match(card(h).textContent, /Cubierto: 100% · Pendiente: 0%/);
});

test("ampliar el mismo trasiego parcial acepta solo el incremento confirmado y conserva su nota", async () => {
  const { h } = fixture(); await h.api.show();
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit("click"); await flush(); await h.click("[data-draft-confirm-accept]");
  await card(h, "B").querySelector('[data-draft-edit-pair]').emit('click'); await flush();
  const route = h.modal().querySelectorAll('.equipment-draft-route').find(element => element.textContent.includes('Equipo qa-8'));
  const input = route.querySelector('[data-draft-quantity]'), index = input.dataset.draftQuantity; input.value = '0.5';
  route.querySelector('[data-draft-note]').value = 'Nota del chofer';
  await h.click(`[data-draft-save-edit="${index}"]`); assert.match(card(h).textContent, /Cubierto: 95% · Pendiente: 5%/);
  const before = selected(h); const original = before.find(route => route.warehouseInventoryId === 'qa-8');
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush();
  assert.match(h.get('[data-draft-confirm-accept]').parentElement.parentElement.textContent, /0.5 × Equipo qa-8/);
  await h.click('[data-draft-confirm-accept]');
  assert.match(card(h).textContent, /Cubierto: 100% · Pendiente: 0%/);
  assert.equal(selected(h).find(route => route.id === original.id)?.quantity, 1);
  assert.equal(selected(h).find(route => route.id === original.id)?.note, 'Nota del chofer');
  assert.equal(selected(h).filter(route => route.id === original.id).length, 1);
  for (const route of before.filter(route => route.id !== original.id)) assert.equal(selected(h).find(entry => entry.id === route.id)?.quantity, route.quantity);
});

test('un cambio de inventario mientras se calcula no deja un 100% obsoleto ni permisos nuevos', async () => {
  const { h } = fixture(); await h.api.show();
  const before = copy(request(h)); await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush();
  const gate = deferred(); h.responses.push(call => gate.promise.then(() => response(h.planFor(call))));
  const accepting = h.click('[data-draft-confirm-accept]'); await flush();
  const stock = h.stock(); stock.savedAt = 'inventario actualizado durante prueba'; h.setStock(stock); gate.resolve(); await accepting;
  assert.match(h.get('[data-draft-status]').textContent, /cambiaron durante el cálculo/);
  assert.doesNotMatch(h.get('[data-draft-routes]').textContent, /Cubierto: 100%/);
  assert.deepEqual(Array.from(h.api.selection().selectedTransferIds).sort(), []);
  assert.equal(h.updates.length, 0); assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0);
  assert.equal(before.deliveryAuthorizedTransferIds.length, 0);
});

test('el origen principal se elige arriba y el complemento aparece abajo aunque falten los minutos del viaje', async () => {
  const { h } = fixture({ pendingTravel: true }); await h.api.show();
  const primary = card(h), heading = primary.querySelector('[data-draft-header-completion="C"]'); assert.ok(heading);
  assert.match(heading.textContent, /80%/); assert.ok(recommended(primary, '20%'));
  const additional = primary.querySelector('[data-draft-complement-selector="C"]');
  assert.ok(additional.querySelector('[data-draft-complete-destination="C"]'));
  assert.equal(primary.querySelector('.equipment-draft-additional').querySelector('[data-draft-complete-destination]'), null);
  assert.equal(heading.querySelector('[data-draft-complete-destination="C"]'), null);
  assert.match(additional.textContent, /Requiere verificar traslado/);
  assert.match(additional.textContent, /Total al elegirlo: 100%/);
  assert.ok(primary.children.indexOf(heading) < primary.children.findIndex(element => element.className.split(/\s+/).includes('equipment-draft-pair-actions')));
  assert.equal(primary.querySelectorAll('[data-draft-complete-destination="C"]').length, 1);
  assert.equal(selected(h).some(route => route.fromEventId === 'B' && route.toEventId === 'C'), false);
  assert.match(primary.textContent, /Cubierto: 80% · Pendiente: 20%/);
});

for (const close of ['cancel', 'close']) test(`cancelar la verificación del complemento mediante ${close} conserva el plan`, async () => {
  const { h } = fixture({ pendingTravel: true }); await h.api.show(); const before = copy(request(h));
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush();
  assert.ok(h.get('[data-draft-verify-accept]')); await h.click(`[data-draft-confirm-${close}]`);
  assert.deepEqual(request(h), before); assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0);
  assert.match(card(h).querySelector('[data-draft-complement-selector]').textContent, /Total al elegirlo: 100%/);
});

test('verificar el viaje desde el encabezado y aceptar conserva otros destinos y completa el saldo', async () => {
  const { h, events, stock } = fixture({ pendingTravel: true, split: true }); await h.api.show(); const before = selected(h);
  assert.ok(before.some(route => route.fromEventId === 'B' && route.toEventId === 'D'));
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush();
  h.get('[data-draft-verify-travel="0"]').value = '30'; h.get('[data-draft-verify-handling="0"]').value = '30';
  await h.click('[data-draft-verify-accept]'); assert.ok(h.get('[data-draft-confirm-accept]'));
  assert.match(h.get('[data-draft-confirm-accept]').parentElement.parentElement.textContent, /Agregar complemento al trasiego/);
  assert.equal(selected(h).some(route => route.fromEventId === 'B' && route.toEventId === 'C'), false);
  await h.click('[data-draft-confirm-accept]');
  assert.match(card(h).querySelector('[data-draft-header-completion="C"]').textContent, /Cubierto: 100%/);
  for (const route of before) assert.equal(selected(h).find(entry => entry.id === route.id)?.quantity, route.quantity);
  assert.deepEqual(h.events(), events); assert.deepEqual(h.stock(), stock); assert.equal(h.updates.length, 0);
});

test('un viaje que no llega a tiempo nunca aplica el complemento ni acredita la propuesta del encabezado', async () => {
  const { h } = fixture({ pendingTravel: true }); await h.api.show(); const before = selected(h);
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush();
  h.get('[data-draft-verify-travel="0"]').value = '6000'; h.get('[data-draft-verify-handling="0"]').value = '30';
  await h.click('[data-draft-verify-accept]');
  assert.equal(h.get('[data-draft-confirm-accept]'), null);
  const heading = card(h).querySelector('[data-draft-header-completion="C"]');
  assert.match(heading.textContent, /Cubierto: 80%/); assert.match(heading.textContent, /Pendiente: 20%/);
  assert.deepEqual(selected(h), before); assert.equal(h.api.selection().deliveryAuthorizedTransferIds.length, 0); assert.equal(h.updates.length, 0);
});


test('el selector inferior permite elegir un origen distinto del recomendado y después completar solo el saldo', async () => {
  const { h } = fixture({ alternateDonor: true }); await h.api.show();
  const primary = card(h), selector = primary.querySelector('[data-draft-complement-selector="C"]');
  assert.equal(primary.querySelector('.equipment-draft-header-completion').querySelector('[data-draft-complete-destination]'), null);
  assert.ok(selector.querySelector('[data-draft-complement-source="B"]'));
  assert.ok(selector.querySelector('[data-draft-complement-source="E"]'));
  await selector.querySelector('[data-draft-complement-source="E"]').emit('click'); await flush();
  assert.match(h.get('[data-draft-confirm-accept]').parentElement.parentElement.textContent, /Desde Ensayo E/);
  await h.click('[data-draft-confirm-accept]');
  assert.match(card(h).textContent, /Cubierto: 90% · Pendiente: 10%/);
  const remainder = card(h).querySelector('.equipment-draft-additional');
  assert.equal(remainder.querySelector('[data-draft-complement-source="E"]'), null);
  assert.match(remainder.querySelector('[data-draft-additional-items]').textContent, /Equipo qa-8/);
  assert.doesNotMatch(remainder.querySelector('[data-draft-additional-items]').textContent, /Equipo qa-9/);
  await card(h).querySelector('[data-draft-complement-source="B"]').emit('click'); await flush(); await h.click('[data-draft-confirm-accept]');
  const completed = card(h); assert.match(completed.querySelector('.equipment-draft-header-completion').textContent, /Equipo al 100%/);
  assert.equal(completed.querySelector('[data-draft-additional-items]').textContent, '');
  assert.equal(completed.querySelector('[data-draft-complement-selector]'), null);
  assert.equal(selected(h).filter(route => route.toEventId === 'C' && route.warehouseInventoryId === 'qa-9').reduce((sum, route) => sum + route.quantity, 0), 1);
  assert.ok(selected(h).some(route => route.fromEventId === 'E' && route.toEventId === 'C'));
  assert.ok(selected(h).some(route => route.fromEventId === 'A' && route.toEventId === 'C'));
});

test('al llegar al 100 por ciento la lista de equipo queda vacía y los consumibles siguen visibles por separado', async () => {
  const { h } = fixture({ consumable: true }); await h.api.show();
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush(); await h.click('[data-draft-confirm-accept]');
  const completed = card(h); assert.match(completed.querySelector('.equipment-draft-header-completion').textContent, /Equipo al 100%/);
  assert.equal(completed.querySelector('[data-draft-additional-items]').textContent, '');
  assert.match(completed.querySelector('.equipment-draft-consumables').textContent, /Consumibles requeridos · compra por separado/);
  assert.match(completed.querySelector('.equipment-draft-consumables').textContent, /3 ×Insumo sintético/);
  assert.equal(selected(h).some(route => route.warehouseInventoryId === 'consumo'), false);
});

test('un equipo sin identificar impide prometer el 100 por ciento y conserva el faltante', async () => {
  const { h } = fixture({ unidentified: true }); await h.api.show();
  await card(h).querySelector('[data-draft-complete-destination="C"]').emit('click'); await flush(); await h.click('[data-draft-confirm-accept]');
  const primary = card(h); assert.doesNotMatch(primary.querySelector('.equipment-draft-header-completion').textContent, /Equipo al 100%/);
  assert.match(primary.querySelector('[data-draft-additional-items]').textContent, /Equipo sin identificar QA/);
  assert.equal(primary.querySelector('[data-draft-complete-destination]'), null);
});
