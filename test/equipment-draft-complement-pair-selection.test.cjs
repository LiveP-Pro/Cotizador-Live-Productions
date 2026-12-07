'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {harness,flush}=require('./helpers/equipment-draft-transfer-harness.cjs');
function event(id,day,quantities){const date=`2026-11-${day}`;return{id,name:`Evento ${id}`,place:`Lugar ${id}`,date,setupApplies:true,setupAt:`${date}T08:00`,startAt:`${date}T10:00`,endAt:`${date}T18:00`,equipmentInAt:'2026-11-29T23:00',sections:[{title:'Equipo actual sintético',items:Object.entries(quantities).map(([warehouseInventoryId,quantity])=>({warehouseInventoryId,description:`Referencia ${warehouseInventoryId}`,quantity}))}]};}
function setup({chain=false}={}){const events=[event('A',25,{consola:2,luz:1}),event('B',25,{consola:1,luz:2}),event('C',26,{consola:2,luz:2}),...(chain?[event('D',27,{consola:2,luz:2})]:[])];const estimates=events.flatMap(from=>events.filter(to=>to!==from).map(to=>({fromPlace:from.place,toPlace:to.place,travelMinutes:30,handlingMinutes:30})));const h=harness({events,estimates});h.setStock({savedAt:'actual-sintetico',state:{items:['consola','luz'].map(id=>({id,name:`Referencia ${id}`,quantity:3,itemType:'equipo'})),movements:[]}});return h;}
function card(h,from){return h.modal().querySelectorAll('[data-draft-recommendation]').find(element=>element.querySelector('.equipment-draft-pair-title')?.textContent.includes(`Evento ${from} ·`));}
async function toggle(h,from){const input=card(h,from).querySelector('[data-draft-pair]');input.checked=!input.checked;await input.emit('change');await flush();}
const checked=(h,from)=>card(h,from).querySelector('[data-draft-pair]').checked;
test('marcar principal y complemento uno por uno descuenta el saldo exacto sin rechazar un par útil',async()=>{
 const h=setup();await h.api.show();
 await toggle(h,'B');await toggle(h,'A');assert.equal(checked(h,'A'),false);assert.equal(checked(h,'B'),false);
 await toggle(h,'A');assert.equal(checked(h,'A'),true);
 await toggle(h,'B');assert.equal(checked(h,'A'),true);assert.equal(checked(h,'B'),true);
 await h.apply();const plan=h.api.result();assert.deepEqual(plan.invalidSelections,[]);
 for(const id of ['consola','luz']){assert.equal(plan.selectedTransfers.filter(route=>route.warehouseInventoryId===id).reduce((sum,route)=>sum+route.quantity,0),2);assert.equal(plan.rows.find(row=>row.warehouseInventoryId===id).rental,0);}
 assert.equal(h.updates.length,1);
});
test('elegir destinos recomendados y marcar los pares manualmente producen el mismo aporte complementario',async()=>{
 const h=setup();await h.api.show();await h.openEditor();await h.click('[data-draft-select-none]');await h.click('[data-draft-select-all]');await h.apply();
 const recommended=h.api.result().selectedTransfers.map(route=>[route.fromEventId,route.toEventId,route.warehouseInventoryId,route.quantity]).sort();
 const manual=setup();await manual.api.show();await toggle(manual,'B');await toggle(manual,'A');await toggle(manual,'A');await toggle(manual,'B');await manual.apply();
 assert.deepEqual(manual.api.result().selectedTransfers.map(route=>[route.fromEventId,route.toEventId,route.warehouseInventoryId,route.quantity]).sort(),recommended);
});
test('ambos órdenes de selección conservan el saldo y permiten desmarcar y reponer el complemento en una cadena diaria',async()=>{
 for(const order of [['A','B'],['B','A']]){
  const h=setup({chain:true});await h.api.show();await toggle(h,'B');await toggle(h,'A');
  await toggle(h,order[0]);await toggle(h,order[1]);assert.equal(checked(h,'A'),true);assert.equal(checked(h,'B'),true);assert.equal(checked(h,'C'),true);
  await toggle(h,order[1]);assert.equal(checked(h,order[1]),false);assert.equal(checked(h,'C'),true);
  await toggle(h,order[1]);assert.equal(checked(h,'A'),true,order+': '+h.get('[data-draft-status]').textContent);assert.equal(checked(h,'B'),true,order+': '+h.get('[data-draft-status]').textContent);assert.equal(checked(h,'C'),true);
  await h.apply();const plan=h.api.result();assert.deepEqual(plan.invalidSelections,[]);
  for(const to of ['C','D'])for(const id of ['consola','luz'])assert.equal(plan.selectedTransfers.filter(route=>route.toEventId===to&&route.warehouseInventoryId===id).reduce((sum,route)=>sum+route.quantity,0),2);
  assert.ok(plan.rows.every(row=>row.rental===0));
 }
});
test('la selección del par no recorta silenciosamente una cantidad editada que excede el saldo pendiente',async()=>{
 const h=setup();await h.api.show();await toggle(h,'B');
 await card(h,'B').querySelector('[data-draft-edit-pair]').emit('click');await flush();
 const plan=h.planFor(h.calls.at(-1)),index=plan.candidates.findIndex(route=>route.fromEventId==='B'&&route.warehouseInventoryId==='luz');
 h.get(`[data-draft-quantity="${index}"]`).value='2';h.get(`[data-draft-note="${index}"]`).value='Cantidad manual expresa';
 await toggle(h,'B');assert.equal(checked(h,'A'),true);assert.equal(checked(h,'B'),false);
 assert.match(h.get('[data-draft-status]').textContent,/cantidad editada.*saldo pendiente/);
 assert.equal(h.get(`[data-draft-quantity="${index}"]`).value,'2');assert.equal(h.get(`[data-draft-note="${index}"]`).value,'Cantidad manual expresa');
 assert.equal(h.updates.length,0);
});
