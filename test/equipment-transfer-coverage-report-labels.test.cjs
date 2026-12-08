"use strict";
const test=require('node:test'),assert=require('node:assert/strict');
const Reporting=require('../equipment-reporting.cjs');

function fixture(mainQuantity) {
  const at=(day,time)=>`2026-12-${day}T${time}`;
  const event=(id,day,quantity)=>({id,name:id,place:id,date:at(day,'12:00').slice(0,10),
    setupAt:at(day,'08:00'),startAt:at(day,'12:00'),endAt:at(day,'20:00'),equipmentInAt:at('14','12:00'),
    sections:[{title:'Prueba actual',items:[{warehouseInventoryId:'unit',description:'Equipo QA',quantity}]}]});
  const events=[event('principal','10',mainQuantity),event('aporte-minimo','10',1),event('destino','11',2000000)];
  const inventory={state:{items:[{id:'unit',name:'Equipo QA',quantity:2000000,itemType:'equipo'}],movements:[]}};
  const routeEstimates=events.flatMap(from=>events.filter(to=>to!==from).map(to=>({fromPlace:from.place,toPlace:to.place,travelMinutes:10,handlingMinutes:10})));
  const request={events,routeEstimates},before=JSON.stringify({request,inventory});
  const preview=Reporting.createEquipmentTransferReportModel(request,inventory);
  const routes=preview.draftLogistics.candidates.filter(route=>route.toEventId==='destino');
  const model=Reporting.createEquipmentTransferReportModel({...request,selectedTransferIds:routes.map(route=>route.id),
    transferEdits:routes.map(route=>({id:route.id,quantity:route.fromEventId==='principal'?mainQuantity:1})),
    transferReportPair:{fromEventId:'principal',toEventId:'destino'}},inventory);
  assert.deepEqual(model.draftLogistics.invalidSelections,[]);
  assert.equal(JSON.stringify({request,inventory}),before);
  return model;
}

test('los tres documentos conservan un faltante físico minúsculo y el aporte de otro origen no se redondea a cero',()=>{
  const model=fixture(1999998),before=JSON.stringify(model);
  for(const [mode,view] of [['transfer',''],['transfer','unused'],['completion','']]) {
    const markup=Reporting.renderEquipmentReportHtml({...model,transferReportView:view},mode);
    assert.match(markup,/Cubierto: &gt;99\.9% · Pendiente: &lt;0\.1%/);
    assert.match(markup,/Otros trasiegos seleccionados aportan: &lt;0\.1%/);
    assert.doesNotMatch(markup,/Cubierto: 100%|Pendiente: 0%|Total: 100%/);
    if(mode==='completion')assert.match(markup,/<td class="number">1<\/td><td>Equipo QA/);
  }
  assert.equal(JSON.stringify(model),before);
});

test('el destino sí muestra cien por ciento cuando el último aporte cubre exactamente su cantidad pendiente',()=>{
  const model=fixture(1999999),markup=Reporting.renderEquipmentReportHtml(model,'completion');
  assert.match(markup,/Cubierto: 100% · Pendiente: 0%/);
  assert.match(markup,/Otros trasiegos seleccionados aportan: &lt;0\.1%/);
  assert.match(markup,/No hace falta equipo adicional/);
});
