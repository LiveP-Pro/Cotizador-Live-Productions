"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {harness,preview,flush,deferred}=require("./helpers/equipment-service-draft-ui-harness.cjs");
const UI=require("../equipment-service-import.js");

test("Usar esta ocasión es la cuarta opción y no exige categorías permanentes",()=>{
 const source=preview(),draft=UI.draftFor(source);draft[0].category="";
 assert.deepEqual(Object.keys(UI.MODES),["replace_all","replace_selected","add_new","once"]);
 assert.equal(UI.selectionError(source,draft,[],{mode:"once"}),"");
 const html=UI.renderPreview(source,draft,[],{mode:"once"});
 assert.match(html,/Usar esta ocasión/);assert.match(html,/value="once" checked/);
 assert.doesNotMatch(html,/id="equipmentImportServiceCategory0"|id="equipmentImportBulkCategory"/);
 assert.match(html,/quantity">0<\/td>/);assert.match(html,/Nota literal actual/);
 assert.deepEqual(UI.createPayload(source,draft,[],"base",{mode:"once"}).services,[{index:0,name:"Servicio actual"}]);
});

test("revisar y aceptar prepara la carga temporal; sólo Usar esta ocasión entrega los cuadros sin plan ni PUT de catálogo",async()=>{
 const delivered=[],h=harness({useOnce:payload=>{delivered.push(payload);return {count:payload.services.length};}});await h.open();await h.mode("once");
 await h.review();assert.equal(h.plans().length,0);assert.equal(delivered.length,0);assert.equal(h.get("equipmentServiceImportConfirmDialog").open,true);
 assert.match(h.get("equipmentServiceImportConfirmContent").textContent,/No se guardarán en el catálogo/);
 await h.accept();assert.equal(delivered.length,0);assert.equal(h.get("equipmentServiceImportSaveButton").textContent,"Usar esta ocasión");
 await h.click("equipmentServiceImportSaveButton");assert.equal(delivered.length,1);assert.equal(h.put().length,0);assert.equal(h.saved.length,0);
 assert.equal(delivered[0].services[0].mainSections[0].items[0][0],0);assert.deepEqual(JSON.parse(JSON.stringify(delivered[0].sourceCells)),preview().sourceCells);
 assert.equal(h.instance.getState().preview,null);assert.match(h.get("equipmentServiceImportStatus").textContent,/catálogo permanente no cambió/);
 assert.ok(h.calls.some(c=>c.method==="DELETE"));
});

test("cancelar, X o Escape antes de usar descartan la importación temporal sin dejar cuadros",async()=>{
 for(const action of ["equipmentServiceImportConfirmCancelButton","equipmentServiceImportConfirmCloseButton","escape","accepted-close"]){
  let calls=0;const h=harness({useOnce:()=>{calls++;return {count:1};}});await h.open();await h.mode("once");await h.review();
  if(action==="escape")await h.get("equipmentServiceImportConfirmDialog").emit("cancel");
  else if(action==="accepted-close"){await h.accept();await h.click("equipmentServiceImportCloseButton");}
  else await h.click(action);
  assert.equal(calls,0);assert.equal(h.put().length,0);assert.equal(h.plans().length,0);assert.equal(h.instance.getState().preview,null);
 }
});

test("doble clic carga una sola vez y una falla permite reintentar con el mismo borrador",async()=>{
 const pending=deferred(),delivered=[];let attempts=0;
 const h=harness({useOnce:async payload=>{delivered.push(payload);if(++attempts===1)return pending.promise;return {count:1};}});
 await h.open();await h.mode("once");await h.review();await h.accept();const using=h.click("equipmentServiceImportSaveButton");await flush();
 await h.click("equipmentServiceImportSaveButton");await h.click("equipmentServiceImportCloseButton");assert.equal(attempts,1);assert.equal(h.instance.getState().saving,true);
 pending.resolve(null);await using;
 assert.equal(h.instance.getState().phase,"approved");assert.equal(h.get("equipmentServiceImportSaveButton").disabled,false);
 await h.click("equipmentServiceImportSaveButton");assert.equal(attempts,2);assert.deepEqual(delivered[0],delivered[1]);assert.equal(h.put().length,0);
});

test("cambiar modo o nombre invalida la aceptación temporal y conserva los tres modos permanentes",async()=>{
 const used=[],h=harness({useOnce:p=>{used.push(p);return {count:1};}});await h.open();await h.mode("once");await h.review();await h.accept();
 await h.editName("Cuadro para hoy");assert.equal(h.get("equipmentServiceImportSaveButton").disabled,true);
 await h.review();await h.accept();await h.mode("add_new");assert.equal(h.get("equipmentServiceImportSaveButton").textContent,"Guardar cambios");assert.equal(h.get("equipmentServiceImportSaveButton").disabled,true);
 await h.review();await h.accept();await h.click("equipmentServiceImportSaveButton");assert.equal(h.put().length,1);assert.equal(used.length,0);
});

test("lectura incompleta o falta de conexión no permite cargar cuadros sin verificar",async()=>{
 const source=preview();source.verification.complete=false;
 const draft=UI.draftFor(source);assert.throws(()=>UI.useOncePayload(source,draft),/todo el contenido/);
 const h=harness();await h.open();await h.mode("once");await h.review();assert.equal(h.get("equipmentServiceImportConfirmDialog").open,false);
 assert.match(h.get("equipmentServiceImportDialogStatus").textContent,/conexión con los borradores/);assert.equal(h.put().length,0);assert.equal(h.plans().length,0);
});
