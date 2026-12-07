'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {harness,copy,flush,deferred,response}=require('./helpers/equipment-draft-transfer-harness.cjs');
const Presentation=require('../equipment-transfer-presentation.js');
function event(id,day,items){const date=`2026-11-${day}`;return {id,name:`Evento ${id}`,place:`Lugar ${id}`,date,setupApplies:true,setupAt:`${date}T08:00`,startAt:`${date}T10:00`,endAt:`${date}T18:00`,equipmentInAt:'2026-11-29T12:00',sections:[{title:'Equipo',notes:['Nota literal conservada'],items:Object.entries(items).map(([id,quantity])=>({warehouseInventoryId:id,description:`Referencia ${id}`,quantity}))}]};}
function setup({verified=true}={}){
 const events=[event('A',25,{x:3,y:2,z:1}),event('C',26,{x:3,z:1}),event('D',26,{y:2}),event('E',27,{x:3,z:1}),event('F',27,{y:2}),event('G',27,{x:1,y:1})];
 const estimates=verified?events.flatMap(from=>events.filter(to=>Number(to.date.slice(-2))-Number(from.date.slice(-2))===1).map(to=>({fromPlace:from.place,toPlace:to.place,travelMinutes:60,handlingMinutes:30}))):[];
 const h=harness({events,estimates});h.setStock({savedAt:'current-synthetic',state:{items:['x','y','z'].map(id=>({id,name:`Referencia ${id}`,itemType:'equipo',quantity:10})),movements:[]}});return h;
}
function pair(h,from,to){return h.modal().querySelectorAll('[data-draft-recommendation]').find(card=>card.textContent.includes(`Evento ${from} ·`)&&card.textContent.includes(`Evento ${to} ·`));}
async function toggle(h,from,to){const card=pair(h,from,to);assert.ok(card,`${from}→${to}`);const check=card.querySelector('[data-draft-pair]');check.checked=!check.checked;await check.emit('change');await flush();}
function checked(h,from,to){return pair(h,from,to)?.querySelector('[data-draft-pair]')?.checked;}
async function edit(h,from,to){await pair(h,from,to).querySelector('[data-draft-edit-pair]').emit('click');await flush();}

test('compara los seis eventos y muestra cada alternativa consecutiva con selección independiente',async()=>{
 const h=setup(),before=copy(h.events()),stock=copy(h.stock());await h.api.show();
 const cards=h.modal().querySelectorAll('[data-draft-recommendation]');assert.equal(cards.length,6);
 assert.match(h.get('[data-draft-totals]').textContent,/Tienes 6 eventos · 6 trasiegos disponibles · 3 seleccionados/);
 for(const [from,to] of [['A','C'],['A','D'],['C','E'],['C','G'],['D','F'],['D','G']])assert.ok(pair(h,from,to));
 assert.equal(pair(h,'A','E'),undefined);assert.equal(pair(h,'A','G'),undefined);
 assert.ok(cards.every(card=>card.querySelector('[data-draft-pair]')&&card.querySelector('[data-draft-edit-pair]')));
 assert.equal(checked(h,'A','C'),true);assert.equal(checked(h,'A','D'),false);assert.equal(checked(h,'C','E'),true);assert.equal(checked(h,'D','F'),true);
 assert.deepEqual(h.events(),before);assert.deepEqual(h.stock(),stock);assert.equal(h.updates.length,0);
});

test('desmarcar un par conserva los demás y guardar no vuelve a elegir la recomendación descartada',async()=>{
 const h=setup();await h.api.show();await toggle(h,'A','C');
 assert.equal(checked(h,'A','C'),false);assert.equal(checked(h,'C','E'),true);assert.equal(checked(h,'D','F'),true);
 assert.match(h.get('[data-draft-totals]').textContent,/2 seleccionados/);
 await h.click('[data-draft-apply]');assert.ok(h.get('[data-draft-confirm-accept]'));assert.equal(h.updates.length,0);
 await h.click('[data-draft-confirm-cancel]');assert.equal(h.api.selection().selectedTransferIds.length,0);assert.equal(checked(h,'A','C'),false);
 await h.click('[data-draft-apply]');await h.click('[data-draft-confirm-accept]');
 const plan=h.api.result();assert.equal(h.updates.length,1);assert.equal(new Set(plan.selectedTransfers.map(route=>`${route.fromEventId}:${route.toEventId}`)).size,2);assert.ok(plan.selectedTransfers.every(route=>route.fromEventId!=='A'));
 assert.ok(Presentation.summaryHeaders(plan,h.events()).find(row=>row.eventId==='A').transfers.length===0);
 await h.api.show();assert.equal(checked(h,'A','C'),false);assert.equal(checked(h,'C','E'),true);assert.equal(checked(h,'D','F'),true);
});

test('elegir otra alternativa cambia sólo el destino de su origen y cada par conserva cantidad y nota editables',async()=>{
 const h=setup(),before=copy(h.events()),stock=copy(h.stock());await h.api.show();await toggle(h,'A','D');
 assert.equal(checked(h,'A','C'),false);assert.equal(checked(h,'A','D'),true);assert.equal(checked(h,'C','E'),true);assert.equal(checked(h,'D','F'),true);
 await edit(h,'A','D');const quantities=h.modal().querySelectorAll('[data-draft-quantity]');assert.equal(quantities.length,1,'editor muestra sólo las referencias del par elegido');
 const index=quantities[0].dataset.draftQuantity;quantities[0].value='1';h.get(`[data-draft-note="${index}"]`).value='Viaja primero en el camión';await h.click(`[data-draft-save-edit="${index}"]`);
 assert.match(pair(h,'A','D').textContent,/1 ×/);assert.match(pair(h,'A','D').textContent,/Viaja primero en el camión/);
 await edit(h,'C','E');assert.equal(h.modal().querySelectorAll('[data-draft-quantity]').length,2);assert.equal(h.modal().querySelectorAll('[data-draft-quantity]')[0].value,'3');
 await h.click('[data-draft-apply]');await h.click('[data-draft-confirm-close]');assert.equal(h.updates.length,0);
 await h.click('[data-draft-close]');assert.deepEqual(h.events(),before);assert.deepEqual(h.stock(),stock);assert.equal(h.api.selection().selectedTransferIds.length,0);
 await h.api.show();await toggle(h,'A','D');await edit(h,'A','D');const amount=h.modal().querySelectorAll('[data-draft-quantity]')[0],i=amount.dataset.draftQuantity;amount.value='1';h.get(`[data-draft-note="${i}"]`).value='Nota de la ruta elegida';await h.apply();
 const plan=h.api.result();assert.ok(!plan.selectedTransfers.some(route=>route.fromEventId==='A'&&route.toEventId==='C'));
 const selected=plan.selectedTransfers.find(route=>route.fromEventId==='A'&&route.toEventId==='D');assert.equal(selected.quantity,1);assert.equal(selected.note,'Nota de la ruta elegida');assert.deepEqual(h.stock(),stock);
});

test('verificar un par pendiente lo elige en el borrador sin aplicar otros pares ni guardar hasta confirmar',async()=>{
 const h=setup({verified:false});await h.api.show();assert.equal(h.calls.at(-1).body.selectedTransferIds.length,0);
 await toggle(h,'A','D');assert.ok(h.get('[data-draft-verify-accept]'));assert.equal(h.modal().querySelectorAll('[data-draft-verify-travel]').length,1);
 await h.click('[data-draft-verify-accept]');assert.equal(h.get('[data-draft-confirm-accept]'),null);assert.equal(h.updates.length,0);assert.equal(h.api.selection().selectedTransferIds.length,0);
 assert.equal(checked(h,'A','D'),true);assert.equal(checked(h,'A','C'),false);assert.equal(checked(h,'C','E'),false);assert.equal(checked(h,'D','F'),false);
 await h.click('[data-draft-apply]');await h.click('[data-draft-confirm-accept]');assert.equal(h.updates.length,1);assert.equal(h.api.result().selectedTransfers.length,1);
 assert.equal(h.api.result().selectedTransfers[0].toEventId,'D');
});


test('cerrar mientras se cambia una alternativa no restaura decisiones sobre un modal nuevo',async()=>{
 const h=setup();await h.api.show();const gate=deferred();h.responses.push(gate.promise);
 const pending=toggle(h,'A','D');await flush();const call=h.calls.at(-1);h.api.close();await h.api.show();const current=h.modal(),selected=h.modal().querySelectorAll('[data-draft-pair]').map(input=>input.checked);
 gate.resolve(response(h.planFor(call)));await pending;await flush();assert.equal(h.modal(),current);assert.deepEqual(h.modal().querySelectorAll('[data-draft-pair]').map(input=>input.checked),selected);assert.equal(h.updates.length,0);assert.equal(h.api.selection().selectedTransferIds.length,0);
});


test('un rechazo del servidor al cambiar destino conserva la elección anterior y no guarda nada',async()=>{
 const h=setup();await h.api.show();h.responses.push(call=>response(h.planFor(call)),call=>{const plan=h.planFor(call);plan.invalidSelections=[{message:'Conflicto actual de existencias'}];plan.selectedTransfers=[];return response(plan);});
 await toggle(h,'A','D');assert.equal(checked(h,'A','C'),true);assert.equal(checked(h,'A','D'),false);assert.equal(checked(h,'C','E'),true);assert.equal(checked(h,'D','F'),true);assert.match(h.get('[data-draft-status]').textContent,/conserva su selección anterior/);assert.equal(h.updates.length,0);assert.equal(h.api.selection().selectedTransferIds.length,0);
});


test('reabrir el editor desde otro par actualiza su filtro aunque el editor ya estuviera construido',async()=>{
 const h=setup();await h.api.show();await h.openEditor();assert.ok(h.modal().querySelectorAll('[data-draft-quantity]').length>2);
 await h.click('[data-draft-toggle-editor]');await edit(h,'A','D');assert.equal(h.get('[data-draft-editor]').hidden,false);assert.equal(h.modal().querySelectorAll('[data-draft-quantity]').length,1);assert.match(h.get('.equipment-draft-focused-pair').textContent,/Evento A.*Evento D/);
 const first=h.modal().querySelectorAll('[data-draft-quantity]')[0],firstIndex=first.dataset.draftQuantity;first.value='1';h.get(`[data-draft-note="${firstIndex}"]`).value='Nota propia del par A D';
 await h.click('[data-draft-toggle-editor]');await edit(h,'C','E');assert.equal(h.modal().querySelectorAll('[data-draft-quantity]').length,2);assert.match(h.get('.equipment-draft-focused-pair').textContent,/Evento C.*Evento E/);
 await h.click('[data-draft-toggle-editor]');await edit(h,'A','D');assert.equal(h.modal().querySelectorAll('[data-draft-quantity]').length,1);assert.equal(h.modal().querySelectorAll('[data-draft-quantity]')[0].value,'1');assert.equal(h.get(`[data-draft-note="${firstIndex}"]`).value,'Nota propia del par A D');assert.equal(h.updates.length,0);
});
