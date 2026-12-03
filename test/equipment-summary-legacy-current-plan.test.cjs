"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const Draft = require("../equipment-draft-logistics.js");
const copy = value => JSON.parse(JSON.stringify(value));
const flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };
function fixture(consumable = false) {
  const item = { id:"legacy-current",name:"Unidad vigente de prueba",category:"Categoría actual",itemType:consumable?"consumible":"equipo",quantity:3 };
  const inventory = { savedAt:"solo-fuente-sintetica-actual",state:{items:[item,{id:"legacy-zero",name:"Referencia sin solicitar",category:item.category,itemType:"equipo",quantity:8}],movements:[]} };
  const event = (id,day,extra={}) => ({id,name:`Nombre ${id}`,place:`Lugar ${id}`,date:`2026-12-0${day}`,setupApplies:true,setupAt:`2026-12-0${day}T08:00`,startAt:`2026-12-0${day}T12:00`,endAt:`2026-12-0${day}T18:00`,equipmentInAt:`2026-12-0${day}T22:00`,snapshotLocked:true,
    sections:[{title:item.category,notes:["Nota literal"],items:[{warehouseInventoryId:item.id,description:item.name,quantity:3,...(consumable?{procurementChoice:"rent"}:{})},{warehouseInventoryId:item.id,description:item.name,quantity:0,sourceCells:[{address:"A2",value:0}]}]}],...extra});
  return {inventory,events:[event("dia-uno",4),event("dia-tres",6)]};
}
function browser(input) {
  const pending=[], calls=[], nodes=new Map();
  const element = () => ({value:"",textContent:"",innerHTML:"",disabled:false,classList:{toggle(){},add(){},remove(){}},addEventListener(){},setAttribute(){},removeAttribute(){},querySelector(){return null;},querySelectorAll(){return[];},closest(){return null;}});
  for(const suffix of ["InventoryTable","PlannerOverview","PlannerPending","PlannerSummary","PlannerStatus","EventPlace","EventName","EventType","EventDate","EventSetupAt","EventSetupApplies","EventStartAt","EventEndAt","EventInAt","EventResponsible","Notes"])nodes.set(`#equipment${suffix}`,element());
  const context=vm.createContext({console,URL,Blob,Intl,Date,Map,Set,JSON,Math,Number,String,Object,Array,RegExp,Promise,
    setTimeout(){},setInterval(){},clearInterval(){},clearTimeout(){},addEventListener(){},requestAnimationFrame(callback){callback();},
    location:{protocol:"http:",hash:"#requerimiento-equipo"},requerimientoEquipoCatalog:{services:{},groups:[]},requerimientoEquipoInventory:{categories:[]},
    document:{querySelector:selector=>nodes.get(selector)||null,querySelectorAll:()=>[],addEventListener(){},dispatchEvent(){}},
    fetch:async(url,init)=>new Promise(resolve=>{const body=JSON.parse(init.body);calls.push(body);pending.push({body,resolve});})});
  context.window=context;
  const run=source=>vm.runInContext(source,context);
  for(const file of ["equipment-identity.js","equipment-document-audit.js","equipment-transfer-presentation.js","equipment-draft-transfers.js","equipment-planner.js","equipment.js"])run(fs.readFileSync(require.resolve(`../${file}`),"utf8"));
  context.fixture=copy(input);
  run(`applyEquipmentWarehouseInventoryPayload(fixture.inventory);equipmentState.events=fixture.events;equipmentPlanEventIds=new Set(fixture.events.map(event=>event.id));equipmentSharedWorkspace.enabled=true;equipmentSharedWorkspace.dirty=true;
    equipmentState.selectedEventId=equipmentState.events[0].id;restoreEquipmentEventSnapshot(equipmentState.events[0]);populateEquipmentEventFields(equipmentState.events[0]);initEquipmentPlannerBridge();
    document.querySelector('#equipmentInventoryTable').innerHTML=tableForEquipmentInventory(equipmentRowsSummary());`);
  return {run,nodes,calls,context,html:()=>nodes.get("#equipmentInventoryTable").innerHTML,rows:()=>copy(run("equipmentRowsSummary().filter(row=>row.type==='item').map(row=>({description:row.description,quantity:row.quantity,missing:equipmentPlanningShortage(row.sharedPlanning),pending:equipmentSharedPlanningPending(row.sharedPlanning),eventQuantities:[...row.eventQuantities]}))")),
    async finish(options={}){assert.ok(pending.length);const request=pending.shift();const plan=Draft.analyze(request.body.events,input.inventory,{...request.body,...options,now:Date.parse("2026-12-03T12:00:00Z")});request.resolve({ok:true,status:200,json:async()=>copy(plan)});await flush();return plan;},
    async fail(){assert.ok(pending.length);pending.shift().resolve({ok:false,status:503,json:async()=>({error:"Fallo de prueba"})});await flush();}};
}

test("el resumen antiguo importado y sucio espera el mismo plan y se actualiza al resolver sin sumar días 1 y 3",async()=>{
  const input=fixture(),before=JSON.stringify(input),ui=browser(input);
  assert.match(ui.html(),/PENDIENTE/);assert.doesNotMatch(ui.html(),/>RENTA</);
  assert.equal(ui.rows().find(row=>row.description==="Unidad vigente de prueba").pending,true);
  const plan=await ui.finish(),row=ui.rows().find(row=>row.description==="Unidad vigente de prueba");
  assert.equal(plan.rows.find(row=>row.warehouseInventoryId==="legacy-current").demand,6);
  assert.equal(row.quantity,3);assert.equal(row.missing,0);assert.equal(row.pending,false);
  assert.doesNotMatch(ui.html(),/>RENTA</);assert.doesNotMatch(ui.html(),/>PENDIENTE</);
  const zero=ui.rows().find(row=>row.description==="Referencia sin solicitar");assert.equal(zero.quantity,0);assert.equal(zero.pending,false);
  assert.equal(ui.run("equipmentRentalRows().length"),0);assert.equal(JSON.stringify(input),before);
});

test("el resumen antiguo calcula sólo el faltante simultáneo del montaje previo y conserva la alerta",async()=>{
  const input=fixture();input.events[0].equipmentInAt="2026-12-07T22:00";input.events[1].setupAt="2026-12-05T08:00";input.events[1].sections[0].items[0].quantity=2;
  const ui=browser(input);await ui.finish();const row=ui.rows().find(row=>row.description==="Unidad vigente de prueba");
  assert.equal(row.quantity,5);assert.equal(row.missing,2);assert.match(ui.html(),/>RENTA</);assert.match(ui.html(),/por montaje/);
  assert.equal(ui.run("equipmentRentalRows()[0].missing"),2);
});

test("un fallo de cálculo mantiene pendiente al resumen importado, sin alquilar por la suma",async()=>{
  const ui=browser(fixture());await ui.fail();assert.match(ui.html(),/PENDIENTE/);assert.doesNotMatch(ui.html(),/>RENTA</);
  assert.equal(ui.run("equipmentRentalRows().length"),0);
});

test("consumibles con antigua opción renta usan una sola fila del inventario y el faltante se compra",async()=>{
  const input=fixture(true),before=JSON.stringify(input),ui=browser(input);await ui.finish();
  const matching=ui.rows().filter(row=>row.description==="Unidad vigente de prueba");assert.equal(matching.length,1);
  assert.equal(matching[0].quantity,6);assert.equal(matching[0].missing,3);assert.match(ui.html(),/>COMPRA</);assert.doesNotMatch(ui.html(),/>RENTA</);
  assert.equal(JSON.stringify(input),before);
});

test("un consumible sin ID se agrupa por su única identidad vigente y nunca queda como fila externa de renta",async()=>{
  const input=fixture(true);input.events.forEach(event=>event.sections[0].items.forEach(line=>{delete line.warehouseInventoryId;}));
  const before=JSON.stringify(input),ui=browser(input);await ui.finish();
  const matching=ui.rows().filter(row=>row.description==="Unidad vigente de prueba");assert.equal(matching.length,1);
  assert.equal(matching[0].quantity,6);assert.equal(matching[0].missing,3);assert.equal(matching[0].pending,false);
  assert.match(ui.html(),/>COMPRA</);assert.doesNotMatch(ui.html(),/>RENTA<|>PENDIENTE</);
  assert.equal(JSON.stringify(input),before);
});

test("la API del plan consulta el puente vivo y una edición del formulario retira cálculos y encabezados viejos",async()=>{
  const input=fixture(),ui=browser(input);await ui.finish();
  assert.equal(ui.run("JSON.stringify(activeEquipmentEvents())===JSON.stringify(window.liveEquipmentPlanner.events())"),false);
  assert.equal(ui.run("!!equipmentPlannerInstance.planningResult(activeEquipmentEvents())"),true);
  ui.nodes.get("#equipmentEventInAt").value="2026-12-07T22:00";
  assert.equal(ui.run("equipmentPlannerInstance.planningResult(activeEquipmentEvents())"),null);
  assert.ok(ui.rows().find(row=>row.description==="Unidad vigente de prueba").pending);
  assert.equal(ui.run("equipmentRentalRows().length"),0);
});

test("el encabezado antiguo usa el puente vivo para un trasiego confirmado aunque sus objetos crudos sean distintos",async()=>{
  const input=fixture();input.events[0].equipmentInAt="2026-12-07T22:00";input.events[1].setupAt="2026-12-05T08:00";
  const ui=browser(input);
  // This is the isolated server's current synthetic agenda, not a selection
  // guessed from common equipment or a recommendation in an open modal.
  await ui.finish({transfers:[{id:"current-confirmed-test",status:"confirmed",fromEventId:input.events[0].id,toEventId:input.events[1].id,
    travelMinutes:30,handlingMinutes:30,items:[{warehouseInventoryId:"legacy-current",quantity:3}]}]});
  assert.equal(ui.run("JSON.stringify(activeEquipmentEvents())===JSON.stringify(window.liveEquipmentPlanner.events())"),false);
  assert.match(ui.html(),/Trasega a Montaje/);assert.match(ui.html(),/Recibe trasiego de/);
  assert.match(ui.html(),/05\/12\/2026/);assert.match(ui.html(),/por montaje/);
  assert.equal(ui.rows().find(row=>row.description==="Unidad vigente de prueba").missing,0);
  ui.nodes.get("#equipmentEventStartAt").value="2026-12-05T12:00";
  ui.run("document.querySelector('#equipmentInventoryTable').innerHTML=tableForEquipmentInventory(equipmentRowsSummary());");
  assert.doesNotMatch(ui.html(),/data-summary-transfer=/);assert.match(ui.html(),/PENDIENTE/);
});
