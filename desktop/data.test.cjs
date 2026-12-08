'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateBundle, allowedDataPath, importInitialBundle, exportBundle, inspectData } = require('./runtime/data.cjs');
function entry(name, value) { const data = Buffer.from(JSON.stringify(value)); return {path:name,data:data.toString('base64'),sha256:crypto.createHash('sha256').update(data).digest('hex')}; }
function bundle() { return {kind:'live-offline-data',version:1,product:'equipo',exportedAt:new Date().toISOString(),files:[
  entry('inventario-bodega.json',{state:{items:[{id:'sample',quantity:0}],movements:[]}}),entry('equipment-catalog.json',{version:'synthetic',groups:[],services:{'sample':{quantity:0,sourceCells:[{value:0}]}}}),
  entry('.equipment-private/eventos-y-extras.json',{events:[],extras:[],transfers:[]}),entry('fuentes-requerimiento-equipo/sample.json',{cells:[0]}),
]}; }
async function temp(t) { const dir=await fs.mkdtemp(path.join(os.tmpdir(),'offline-data-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir; }
test('initial copy preserves zero values, catalog cells, files and source metadata',async t=>{
 const dir=await temp(t), input=path.join(dir,'sample.liveequipo'), data=path.join(dir,'data');
 await fs.writeFile(input,JSON.stringify(bundle()));assert.equal(await inspectData(data,'equipo'),false);
 await importInitialBundle(input,data,'equipo');assert.equal(await inspectData(data,'equipo'),true);
 const restored=validateBundle(await exportBundle(data,'equipo'),'equipo');
 assert.equal(restored.files.length,4);assert.equal(JSON.parse(restored.files.find(f=>f.path==='inventario-bodega.json').data).state.items[0].quantity,0);
 assert.equal(JSON.parse(restored.files.find(f=>f.path==='equipment-catalog.json').data).services.sample.sourceCells[0].value,0);
});
test('initialization never overwrites existing data or substitutes incomplete data',async t=>{
 const dir=await temp(t),input=path.join(dir,'input'),data=path.join(dir,'data');await fs.writeFile(input,JSON.stringify(bundle()));
 await importInitialBundle(input,data,'equipo');const before=await fs.readFile(path.join(data,'inventario-bodega.json'));
 await assert.rejects(importInitialBundle(input,data,'equipo'),/Ya existen/);assert.deepEqual(await fs.readFile(path.join(data,'inventario-bodega.json')),before);
 await fs.rm(path.join(data,'equipment-catalog.json'));await assert.rejects(inspectData(data,'equipo'),/incompletos/);
});
test('invalid digest, wrong product, missing data and executable files are rejected',()=>{
 for(const path of ['../private.json','/etc/passwd','C:/private.json','equipment-catalog.js','server.js','fuentes-requerimiento-equipo/run.cjs','Cuadros de Equipo/../secret.json','Cuadros de Equipo/NUL.pdf','Cuadros de Equipo/trailing .json/']) assert.equal(allowedDataPath('equipo',path),false,path);
 const data=bundle();data.files[0].sha256='0'.repeat(64);assert.throws(()=>validateBundle(data,'equipo'),/alterado/);
 assert.throws(()=>validateBundle(bundle(),'luxury'),/no corresponde/);
 const missing=bundle();missing.files=missing.files.filter(f=>f.path!=='equipment-catalog.json');assert.throws(()=>validateBundle(missing,'equipo'),/Falta/);
 const duplicate=bundle();duplicate.files.push({...duplicate.files[0],path:'INVENTARIO-BODEGA.JSON'});assert.throws(()=>validateBundle(duplicate,'equipo'),/inválido/);
});
test('catalog requests load current imported JSON and never fall back to bundled historical content',async t=>{
 const dir=await temp(t);await fs.mkdir(path.join(dir,'resources/ui'),{recursive:true});await fs.writeFile(path.join(dir,'resources/ui/equipment-catalog.js'),'HISTORICAL MUST NOT LOAD');
 const {createHandler}=require('./runtime/protocol.cjs');const {ORIGIN}=require('./runtime/policy.cjs');
 const args={appRoot:dir,product:{id:'equipo'},manifest:{files:{'/equipment-catalog.js':'resources/ui/equipment-catalog.js'}},dataDir:dir,fetchBackend:()=>{throw Error('no backend')}};
 const handler=createHandler(args);assert.equal((await handler(new Request(ORIGIN+'/equipment-catalog.js'))).status,500);
 await fs.writeFile(path.join(dir,'equipment-catalog.json'),JSON.stringify({version:'current',services:{sample:{quantity:0}}}));
 const response=await handler(new Request(ORIGIN+'/equipment-catalog.js'));const text=await response.text();assert.match(text,/"current"/);assert.match(text,/"quantity":0/);assert.doesNotMatch(text,/HISTORICAL/);
});
