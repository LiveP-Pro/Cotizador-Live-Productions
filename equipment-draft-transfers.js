(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EquipmentDraftTransfers = api;
})(typeof globalThis === 'object' ? globalThis : this, function (root) {
  'use strict';
  const copy = value => JSON.parse(JSON.stringify(value));
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const key = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLocaleLowerCase('es-GT').replace(/\s+/g,' ');
  const pairKey = route => JSON.stringify([key(route.fromPlace),key(route.toPlace)]);
  const routeLabel = route => `${route.fromPlace || route.fromName || 'Origen pendiente'} → ${route.toPlace || route.toName || 'Destino pendiente'}`;
  const list = value => Array.isArray(value) ? value : [];
  function mergeEstimates(base, edits) {
    const routes = new Map();
    [...list(base),...list(edits)].forEach(route => routes.set(pairKey(route),copy(route)));
    return [...routes.values()];
  }
  function localTime(value) {
    if (!value) return '';
    if (!/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return String(value).slice(0,16);
    const date = new Date(value); if (!Number.isFinite(date.getTime())) return '';
    const parts = Object.fromEntries(new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Guatemala',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date).map(p=>[p.type,p.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  }
  function eventPatches(events, deliveryPlans=[]) {
    const plans=new Map(list(deliveryPlans).map(entry=>[entry.eventId,entry.equipmentDeliveryPlan]));
    return events.map(event => ({id:event.id,place:event.place,mapUrl:event.mapUrl||'',date:localTime(event.startAt).slice(0,10)||event.date||'',setupApplies:event.setupApplies!==false,setupAt:event.setupAt || '',startAt:event.startAt || '',endAt:event.endAt || '',teardownAt:event.teardownAt || '',equipmentInAt:event.equipmentInAt || '',...(plans.has(event.id)||Array.isArray(event.equipmentDeliveryPlan)?{equipmentDeliveryPlan:copy(plans.get(event.id)||event.equipmentDeliveryPlan||[]).map(entry=>({...entry,...(entry.source==='draft-transfer'?{source:'approved-delivery'}:{})}))}:{}),...(list(event.planEquipmentChanges).length?{sections:copy(event.sections),planEquipmentChanges:copy(event.planEquipmentChanges)}:{})}));
  }
  function validateDeliveryPlan(event, raw, inventory) {
    if(!Array.isArray(raw))throw new Error('El plan de entregas debe ser una lista.');
    if(!raw.length)return [];
    if(event.setupApplies===false||!localTime(event.setupAt)||localTime(event.startAt)<=localTime(event.setupAt))throw new Error('El complemento necesita un montaje anterior al evento.');
    const identity=typeof module==='object'&&module.exports?require('./equipment-identity.js'):root.EquipmentIdentity;
    const items=(Array.isArray(inventory)?inventory:list((inventory?.state||inventory)?.items)).map(record=>record.item||record);
    const amounts=new Map();
    for(const section of list(event.sections))for(const rawLine of list(section.items)){
      const line=Array.isArray(rawLine)?{quantity:rawLine[0],description:rawLine[1]}:rawLine;
      const item=identity?.resolve?.(line,items)?.item;
      if(item&&Number(line?.quantity)>0&&!line.procurementChoice&&!line.procurementPreference)amounts.set(item.id,(amounts.get(item.id)||0)+Number(line.quantity));
    }
    const totals=new Map();
    return raw.map(entry=>{
      const id=String(entry?.warehouseInventoryId||''),quantity=Number(entry?.quantity),item=items.find(item=>String(item.id)===id);
      if(entry?.phase!=='event'||!id||!Number.isFinite(quantity)||quantity<=0||!item||item.archived||identity?.classification?.(item)?.pending||identity?.itemType?.(item)==='consumible')throw new Error('El complemento requiere equipo identificado, cantidad positiva y fase del evento.');
      if(['neededAt','deliveryNeededAt','setupAt','startAt'].some(field=>entry[field]))throw new Error('El complemento usa la fecha de inicio del evento.');
      totals.set(id,(totals.get(id)||0)+quantity);
      if(totals.get(id)>(amounts.get(id)||0)+1e-9)throw new Error('El complemento supera el equipo requerido por el evento.');
      if(entry.transferId!==undefined&&(typeof entry.transferId!=='string'||!entry.transferId||entry.transferId.length>240))throw new Error('La referencia del complemento no es válida.');
      return {warehouseInventoryId:id,quantity,phase:'event',...(['draft-transfer','approved-delivery'].includes(entry.source)?{source:entry.source}:{}),...(entry.transferId?{transferId:entry.transferId}:{})};
    });
  }
  function recommendedIds(plan, edits=[]) {
    const ids=new Set(list(plan?.routeBundles).filter(bundle=>bundle.recommended&&bundle.status==='ready').flatMap(bundle=>list(bundle.recommendedTransferIds)));
    return list(plan?.candidates).filter(route=>ids.has(route.id)&&!route.requiresManualReview&&!route.requiresDeliveryConfirmation&&!(edits.find(edit=>edit.id===route.id)?.quantity===0)).map(route=>route.id);
  }
  function recommendedEdits(plan, ids, edits=[]) {
    const next=copy(edits);
    for(const route of list(plan?.candidates)) {
      if(!ids.includes(route.id))continue;
      const amount=Number(route.recommendedQuantity);
      if(!Number.isFinite(amount)||amount<=0)continue;
      const index=next.findIndex(edit=>edit.id===route.id),before=index>=0?next[index]:null;
      const quantity=Math.min(amount,before?.quantity>0?before.quantity:amount);
      const change={id:route.id,quantity,note:before?.note||''};if(index<0)next.push(change);else next[index]=change;
    }
    return next;
  }
  function originDestinations(ids, candidates, origin) {
    const selected=new Set(ids);
    return [...new Set(list(candidates).filter(route=>selected.has(route.id)&&route.fromEventId===origin).map(route=>route.toEventId))].sort();
  }
  function create(options) {
    const bridge = options.bridge, doc = options.document || document;
    const fetcher = options.fetch || ((...args)=>fetch(...args));
    const location = () => root.EquipmentLocation || root.window?.EquipmentLocation;
    let committedIds = [], committedEstimates = [], committedEdits = [], committedSplitOrigins = [], committedExplicit = false, cached = null, cachedKey = '', requestVersion = 0, resetVersion = 0, lastError='';
    // Accepted route identities outlive the computed cache. A report for one
    // file must still filter its endpoints while a refresh is in flight.
    let committedDeliveryApprovals = new Map(), workDeliveryApprovals = new Map(), workReleasedDeliveryIds = new Set();
    let committedRoutes = new Map(), committedReviewedOrigins = [], committedReviewScopes = new Map();
    let confirmationCancelled=null;
    let overlay = null, confirmation = null, workEvents = null, workIds = [], workEstimates = [], workEdits = [], workSplitOrigins = [], workPlan = null, workBusy = false, modalVersion = 0, lastFocus = null, openedSourceKey = '', initialDraftKey = '', editorOpen = false, focusedPair = null;
    let workReviewedOrigins = new Set(), workDownload = null, coverageBusy = false;
    const currentEvents = () => copy(bridge.events());
    const estimates = edits => mergeEstimates(bridge.transferOptions?.()?.routeEstimates || [],edits);
    const dataKey = (events,ids,routes,edits,splitOrigins=[]) => JSON.stringify([events,bridge.inventory(),bridge.range?.(),ids,routes,edits,splitOrigins]);
    const sourceKey = () => JSON.stringify([bridge.events(),bridge.inventory(),bridge.range?.(),bridge.transferOptions?.()]);
    const draftKey = () => JSON.stringify([eventPatches(workEvents||[]),[...workIds].sort(),workEstimates,workEdits,[...workSplitOrigins].sort(),[...workReviewedOrigins].sort(),[...workDeliveryApprovals].sort(),[...workReleasedDeliveryIds].sort()]);
    const allowed = () => typeof window === 'undefined' || !window.LiveAccess?.can || window.LiveAccess.can(window.LIVE_SESSION,'equipment.reports');
    const notify = () => options.onChange?.(cached);
    function reviewEventKey(event) {
      if(!event)return '';
      // A rejected route belongs to the schedules, locations and equipment
      // actually reviewed. Correcting an imported chart must reopen that
      // comparison, while unrelated batches and source notes do not reset it.
      return JSON.stringify({place:event.place||'',mapUrl:event.mapUrl||'',location:event.location||null,coordinates:event.coordinates||null,
        setupApplies:event.setupApplies!==false,setupAt:event.setupAt||'',startAt:event.startAt||'',endAt:event.endAt||'',teardownAt:event.teardownAt||'',equipmentInAt:event.equipmentInAt||'',equipmentOutAt:event.equipmentOutAt||'',equipmentDeliveryPlan:event.equipmentDeliveryPlan||[],
        sections:list(event.sections||event.documentSections).map(section=>({title:section.title||'',items:list(section.items).map(raw=>{
          const line=Array.isArray(raw)?{quantity:raw[0],description:raw[1]}:raw;
          return [line?.quantity,line?.description,line?.warehouseInventoryId||'',line?.procurementChoice||'',line?.procurementPreference||''];
        })}))});
    }
    function reviewedOriginsFor(events) {
      const byId=new Map(events.map(event=>[event.id,event]));
      return committedReviewedOrigins.filter(id=>{
        const scope=committedReviewScopes.get(id);
        if(!scope||reviewEventKey(byId.get(id))!==scope.origin||!scope.destinations.every(entry=>reviewEventKey(byId.get(entry.id))===entry.key))return false;
        const compared=new Set([id,...scope.destinations.map(entry=>entry.id)]);
        return !events.some(event=>!compared.has(event.id)&&sharesReviewedEquipment(byId.get(id),event));
      });
    }
    function sharesReviewedEquipment(from,to) {
      const lines=event=>list(event.sections||event.documentSections).flatMap(section=>list(section.items)).map(raw=>Array.isArray(raw)?{quantity:raw[0],description:raw[1]}:raw).filter(line=>Number(line?.quantity)>0);
      // This only scopes a UI decision; it never resolves inventory, selects
      // units or credits reuse. Existing server comparisons are included too.
      return lines(from).some(left=>lines(to).some(right=>left.warehouseInventoryId&&right.warehouseInventoryId
        ?left.warehouseInventoryId===right.warehouseInventoryId:key(left.description)&&key(left.description)===key(right.description)));
    }
    function requestOptions(events = currentEvents()) {
      const ids = new Set(events.map(event=>event.id));
      const known = new Map([...committedRoutes,...list(cached?.candidates).map(route=>[route.id,route])]);
      const belongs=id=>{const route=known.get(id);return !!route&&ids.has(route.fromEventId)&&ids.has(route.toEventId);};
      const selectedTransferIds=committedIds.filter(belongs);
      return {selectedTransferIds,transferEdits:copy(committedEdits.filter(edit=>belongs(edit.id))),routeEstimates:estimates(committedEstimates),splitAuthorizedOrigins:committedSplitOrigins.filter(id=>ids.has(id)),
        deliveryAuthorizedTransferIds:selectedTransferIds.filter(id=>committedDeliveryApprovals.has(id)),reviewedOriginEventIds:reviewedOriginsFor(currentEvents()).filter(id=>ids.has(id))};
    }
    async function calculate(events, ids, routes, edits=[],splitAuthorizedOrigins=[],deliveryApprovals=committedDeliveryApprovals,releasedDeliveryTransferIds=[]) {
      if (!allowed()) throw new Error('Su usuario no tiene permiso para generar reportes de equipo.');
      const response = await fetcher('/api/cuadros-equipo/reportes/provisional',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({...bridge.range?.(),mode:'plan',format:'json',events,selectedTransferIds:ids,transferEdits:edits,routeEstimates:routes,splitAuthorizedOrigins,deliveryAuthorizedTransferIds:ids.filter(id=>deliveryApprovals.has(id)),releasedDeliveryTransferIds})});
      if(!allowed())throw new Error('Su usuario ya no tiene permiso para generar reportes de equipo.');
      if (!response.ok) {
        const detail = await response.json().catch(()=>({}));
        throw new Error(detail.error || `No se pudo calcular el plan (HTTP ${response.status}). Sus cuadros se conservan.`);
      }
      const plan = await response.json();
      if (!Array.isArray(plan.rows)||!Array.isArray(plan.candidates)||!Array.isArray(plan.selectedTransfers)) throw new Error('El servidor no devolvió un plan válido. Sus cuadros se conservan.');
      return plan;
    }
    async function refresh({force=false,events=currentEvents()} = {}) {
      if (!events.length || !allowed()) { const changed=!!cached||!!cachedKey;requestVersion++;cached=null;cachedKey='';lastError=events.length?'Su usuario no tiene permiso para generar reportes de equipo.':'';if(changed)notify();return null; }
      const request=requestOptions(events), fingerprint=dataKey(events,request.selectedTransferIds,request.routeEstimates,request.transferEdits,request.splitAuthorizedOrigins);
      if (!force && cachedKey===fingerprint) return cached;
      cached=null;lastError='';cachedKey=fingerprint; const version=++requestVersion;
      try {
        const result=await calculate(events,request.selectedTransferIds,request.routeEstimates,request.transferEdits,request.splitAuthorizedOrigins);
        if (version!==requestVersion) return cached;
        cached={...result,reviewedOriginEventIds:reviewedOriginsFor(events)}; options.onStatus?.('Plan calculado con el inventario actual. Sólo los trasiegos seleccionados y válidos reducen la renta.'); notify();return cached;
      } catch(error) {
        if(version===requestVersion){cached=null;lastError=error.message;options.onStatus?.(error.message);notify();} return null;
      }
    }
    function result(events=currentEvents()) {
      if(!allowed())return null;
      const request=requestOptions(events);
      return cachedKey===dataKey(events,request.selectedTransferIds,request.routeEstimates,request.transferEdits,request.splitAuthorizedOrigins)?cached:null;
    }
    function status(message,isError=false) {
      const target=overlay?.querySelector('[data-draft-status]');if(target){target.textContent=message;target.classList.toggle('is-error',isError);}
    }
    function setBusy(value, pendingCoverage=false) {
      workBusy=value;coverageBusy=value&&pendingCoverage;if(!overlay)return;
      if(coverageBusy){
        // A checked input is not yet a validated allocation. Replace the old
        // percentage while the server checks this selection, rather than
        // leaving it beside a newly checked route as though it were current.
        overlay.querySelectorAll('[data-draft-header-completion]').forEach(header=>{
          header.setAttribute?.('aria-busy','true');header.innerHTML=coveragePendingHtml();
        });
        overlay.querySelectorAll('[data-draft-remaining-inline]').forEach(section=>{section.innerHTML='<p role="status">Actualizando el equipo pendiente de este destino…</p>';});
      }
      overlay.querySelectorAll('[data-draft-event],[data-draft-substitution-line],[data-draft-substitution-inventory],[data-draft-substitution-quantity],[data-draft-substitution-reason],[data-draft-substitution-compatible],[data-draft-substitute],[data-draft-choose-bundle],[data-draft-route],[data-draft-quantity],[data-draft-note],[data-draft-save-edit],[data-draft-travel],[data-draft-handling],[data-draft-distance],[data-draft-confirm-time],[data-draft-select-all],[data-draft-select-none],[data-draft-recalculate],[data-draft-apply],[data-draft-download],[data-draft-review-recommendation],[data-draft-pair],[data-draft-complete-destination],[data-draft-edit-pair],[data-draft-edit-all],[data-draft-unused-pair]').forEach(control=>{control.disabled=value;});
      if(!value)overlay.querySelectorAll('[data-draft-field="setupApplies"]').forEach(input=>{const target=overlay.querySelector(`[data-draft-event="${input.dataset.draftEvent}"][data-draft-field="setupAt"]`);if(target)target.disabled=!input.checked;});
    }
    function navigationLink(route) {
      const from=workEvents.find(event=>event.id===route.fromEventId)||{place:route.fromPlace};
      const to=workEvents.find(event=>event.id===route.toEventId)||{place:route.toPlace};
      try {const url=location()?.directionsUrl?.(from,to);return url&&/^https:\/\//.test(url)?`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Ver ruta en Google Maps</a>`:'';}catch{return '';}
    }
    function operationLabel(bundle) {
      const from=localTime(bundle.fromDate).slice(0,10)||bundle.fromDate;
      const to=localTime(bundle.toDate).slice(0,10)||bundle.toDate;
      if(!from&&!to)return '';
      return `${dateLabelForModal(from)} → ${dateLabelForModal(to)} · ${bundle.toOperation==='setup'?'Montaje del evento de destino':'Evento de destino'}`;
    }
    function renderCalendar() {
      const host=overlay.querySelector('[data-draft-calendar]'),days=list(workPlan?.operationalCalendar||workPlan?.routePolicy?.operationalCalendar);
      if(!host)return;
      host.innerHTML=days.length?`<section class="equipment-draft-calendar"><h3>Calendario operativo: día a día</h3><p>El montaje participa en su fecha real y mantiene el mismo equipo ocupado hasta la liberación del evento. No genera otro evento ni duplica cantidades.</p><ol>${days.map(day=>`<li><strong>${esc(dateLabelForModal(day.date))}</strong><ul>${list(day.operations).map(operation=>`<li><strong>${operation.kind==='setup'?'Montaje':'Evento'}</strong> · ${esc(operation.place||operation.name||'Ubicación pendiente')} · ${esc(localTime(operation.at).replace('T',' '))}${operation.name&&operation.name!==operation.place?` · ${esc(operation.name)}`:''}</li>`).join('')}</ul></li>`).join('')}</ol></section>`:'';
    }
    function renderOriginComparisons() {
      const destinations=list(workPlan?.routePolicy?.originComparisons);
      if(!destinations.length)return '';
      const eventLabel=id=>{const event=workEvents.find(entry=>entry.id===id);return event?[event.place,event.name&&event.name!==event.place?event.name:''].filter(Boolean).join(' · ')||'Evento':id;};
      const descriptions=new Map(list(workPlan?.rows).filter(row=>row.warehouseInventoryId).map(row=>[row.warehouseInventoryId,row.description]));
      const quantities=vector=>Object.entries(vector||{}).map(([id,quantity])=>`${quantity} × ${descriptions.get(id)||id}`).join('; ')||'Sin aporte automático adicional';
      return `<section class="equipment-draft-origin-comparisons"><h3>Comparar orígenes para cada destino</h3><p>Se comparan los cuadros completos antes de repartir unidades. Se prioriza el origen que cubre las referencias y cantidades de las otras alternativas; otro camión solo aporta el saldo útil. La disponibilidad física, los horarios y el viaje siguen siendo obligatorios.</p>${destinations.map(destination=>`<details><summary>${esc(eventLabel(destination.toEventId))} · ${esc(dateLabelForModal(destination.toDate))} · ${list(destination.comparisons).length} orígenes comparados</summary><div class="equipment-draft-comparison-scroll"><table class="equipment-draft-comparison"><thead><tr><th scope="col">Origen</th><th scope="col">Día del evento de origen</th><th scope="col">Liberación real</th><th scope="col">Cuadro compartido</th><th scope="col">Prioridad</th><th scope="col">Límite propuesto por referencia</th></tr></thead><tbody>${list(destination.comparisons).map(entry=>{const coverage=Number(entry.sourceCoverage),label=!entry.ready?'Revisar viabilidad':entry.preferred?'Cuadro prioritario':entry.priorityLayer!==null&&entry.priorityLayer!==undefined?'Aporte complementario':'Alternativa manual';return `<tr><th scope="row">${esc(eventLabel(entry.fromEventId))}</th><td>${esc(dateLabelForModal(entry.fromDate))}</td><td>${esc(localTime(entry.fromAt).replace('T',' ')||'Pendiente')}</td><td>${Number.isFinite(coverage)?`${Math.round(coverage*100)}% del cuadro de origen`:'Pendiente'}</td><td><strong>${esc(label)}</strong><br>${esc(entry.reason||'')}</td><td>${esc(quantities(entry.quantityByReference))}</td></tr>`;}).join('')}</tbody></table></div><p>Estos límites no son una reserva ni un movimiento. Solo los trasiegos elegidos y validados reducen la renta; las referencias distintas se comparan por separado.</p></details>`).join('')}</section>`;
    }
    function renderBundles() {
      const bundles=list(workPlan?.routeBundles),origins=renderOriginComparisons();if(!bundles.length)return origins;
      const items = (entries, kind) => !entries.length?'<p>Ninguno.</p>':`<ul>${entries.map(item=>`<li><strong>${esc(item.quantity)} ×</strong> ${esc(item.description)}${kind==='preload'?`<small>Existencia consultada: ${esc(item.availableQuantity??'pendiente')} · Cantidad solicitada en destino: ${esc(item.requestedQuantity??item.quantity)}</small>`:kind==='common'?`<small>Cantidad compartida requerida · Propio propuesto: ${esc(item.ownTransferQuantity??0)} · Elegido: ${esc(item.selectedQuantity??0)}</small>`:''}</li>`).join('')}</ul>`;
      const comparisonTable = bundle => {
        const rows=list(workPlan.rows).filter(row=>row.warehouseInventoryId&&row.itemType!=='consumible'&&!row.pendingIdentification&&!row.pendingClassification).flatMap(row=>{
          const from=Number(row.eventQuantities?.[bundle.fromEventId])||0,to=Number(row.eventQuantities?.[bundle.toEventId])||0;if(!from&&!to)return [];
          return [{description:row.description,from,to,common:Math.min(from,to),additional:Math.max(0,to-from),unused:Math.max(0,from-to)}];
        });
        return rows.length?`<details><summary>Cuadro comparado referencia por referencia</summary><div class="equipment-draft-comparison-scroll"><table class="equipment-draft-comparison"><thead><tr><th scope="col">Equipo</th><th scope="col">Origen</th><th scope="col">Destino</th><th scope="col">Coincide</th><th scope="col">Adicional</th><th scope="col">No requerido en destino</th></tr></thead><tbody>${rows.map(row=>`<tr><th scope="row">${esc(row.description)}</th><td>${esc(row.from)}</td><td>${esc(row.to)}</td><td>${esc(row.common)}</td><td>${esc(row.additional)}</td><td>${esc(row.unused)}</td></tr>`).join('')}</tbody></table></div><p>La coincidencia es demanda compartida. Las unidades realmente trasladables se comprueban con el inventario y las demás reservas.</p></details>`:'';
      };
      return `${origins}<section class="equipment-draft-bundles"><h3>Comparar destinos del siguiente día</h3><p>Se busca aprovechar el mismo cuadro en un destino principal. Compare referencias y cantidades; una división requiere su aceptación. Los horarios y minutos de viaje deben estar verificados.</p>${bundles.map((bundle,index)=>{
        const selected=list(workPlan.candidates).some(route=>route.fromEventId===bundle.fromEventId&&route.toEventId===bundle.toEventId&&workIds.includes(route.id));
        const coverage=Number(bundle.comparison?.sourceCoverage);
        const percentage=Number.isFinite(coverage)?`${Math.round(coverage*100)}% del cuadro de origen reutilizable`:Number.isFinite(Number(bundle.similarity))?`${Math.round(Number(bundle.similarity)*100)}% de coincidencia entre cuadros`:'';
        const selectable=bundle.status==='ready'&&list(workPlan.candidates).some(route=>route.fromEventId===bundle.fromEventId&&route.toEventId===bundle.toEventId&&!route.requiresManualReview);
        return `<article class="equipment-draft-bundle ${bundle.status==='ready'?'is-ready':'needs-review'}"><div class="equipment-draft-bundle-heading"><h4>${esc(routeLabel(bundle))}</h4><strong>${bundle.recommended?'Destino principal recomendado':bundle.status==='blocked'?'Ruta no viable':bundle.status==='ready'?'Destino alternativo':'Revisar ruta'}${selected?' · elegido':''}</strong></div>${operationLabel(bundle)?`<p><strong>${esc(operationLabel(bundle))}</strong></p>`:''}<p>${percentage?`${esc(percentage)}. `:''}${esc(bundle.similarityExplanation||bundle.comparison?.measureLabel||'')} ${esc(list(bundle.reasons).join(' '))}</p>${bundle.proximity?.distanceKm!==undefined&&bundle.proximity?.distanceKm!==null?`<p>${esc(Number(bundle.proximity.distanceKm).toFixed(1))} km · ${['manual','user'].includes(bundle.proximity.source)?'distancia indicada':'distancia en línea recta, no vial'}.</p>`:''}${navigationLink(bundle)}${selectable?`<p><button type="button" data-draft-choose-bundle="${index}" ${workBusy?'disabled':''}>Elegir este destino para el cuadro</button></p>`:''}${comparisonTable(bundle)}<details><summary>Equipo compartido entre eventos · ${list(bundle.commonItems).length} referencias</summary>${items(list(bundle.commonItems),'common')}</details><details ${list(bundle.preloadItems).length?'open':''}><summary>Carga adicional para el siguiente evento · ${list(bundle.preloadItems).length} referencias</summary><p>Lleve esta carga al evento de origen para que viaje con el camión al siguiente. Es una recomendación provisional: no añade equipo al cuadro de origen, no reduce por sí sola la renta ni registra una salida. Confirme la carga y su transporte antes del movimiento.</p>${items(list(bundle.preloadItems),'preload')}</details>${list(bundle.missingItems).length?`<details open><summary>Equipo adicional pendiente</summary>${items(list(bundle.missingItems),'missing')}<p>Revise existencias y reporte de renta. No se dio por disponible este faltante.</p></details>`:''}</article>`;
      }).join('')}</section>`;
    }
    function editFor(route) {return workEdits.find(edit=>edit.id===route.id);}
    function substitutions() {return root.EquipmentDraftSubstitutions||root.window?.EquipmentDraftSubstitutions;}
    function renderSubstitutions() {
      const host=overlay.querySelector('[data-draft-substitutions]'),helper=substitutions();
      if(!host)return;
      if(!helper?.options||!helper?.replace){host.innerHTML='';return;}
      const choices=helper.options(bridge.inventory());
      host.innerHTML=`<details class="equipment-draft-substitutions"><summary>Ajustar equipo manualmente para mejorar coincidencias</summary><p>Sin un catálogo de compatibilidades aprobado no se hacen sustituciones automáticas. Elija una referencia real de bodega y confirme que cumple los requisitos técnicos. Primero se modifica este borrador; Cancelar o X lo descarta.</p>${workEvents.map((event,index)=>{
        const lines=helper.lines([event]);
        return `<fieldset class="equipment-draft-substitution"><legend>${esc(event.place||event.name||'Evento')}</legend><label>Línea original<select data-draft-substitution-line="${index}"><option value="">Elegir equipo original</option>${lines.map(line=>`<option value="${line.sectionIndex}:${line.itemIndex}">${esc(line.quantity)} × ${esc(line.description)} · ${esc(line.section||'Equipo')}</option>`).join('')}</select></label><label>Reemplazo desde Contabilidad de Equipo<select data-draft-substitution-inventory="${index}"><option value="">Elegir referencia de inventario</option>${choices.map(item=>`<option value="${esc(item.id||item.warehouseInventoryId)}">${esc(item.name||item.description)}${item.available!==undefined||item.quantity!==undefined?` · Disponible: ${esc(item.available??item.quantity)}`:''}</option>`).join('')}</select></label><label>Cantidad de la línea reemplazada<input type="number" min="0" step="any" data-draft-substitution-quantity="${index}" value=""></label><label>Motivo técnico<textarea rows="2" maxlength="2000" data-draft-substitution-reason="${index}" placeholder="Explique por qué cumple los requisitos del evento"></textarea></label><label class="equipment-draft-check"><input type="checkbox" data-draft-substitution-compatible="${index}">Confirmo compatibilidad técnica</label><button type="button" data-draft-substitute="${index}">Probar sustitución en el borrador</button>${list(event.planEquipmentChanges).length?`<p class="equipment-draft-substitution-note">${list(event.planEquipmentChanges).length} sustitución(es) en este borrador. Se revisarán al aceptar el plan.</p><ul class="equipment-draft-substitution-history">${list(event.planEquipmentChanges).map(change=>`<li><strong>${esc(change.before?.quantity??change.before?.[0])} × ${esc(change.before?.description??change.before?.[1])} → ${esc(change.after?.quantity)} × ${esc(change.after?.description)}</strong><small>${esc(change.operation?.reason||'')} · Disponible al revisar: ${esc(change.availableAtReview??'pendiente')}</small></li>`).join('')}</ul>`:''}</fieldset>`;
      }).join('')}</details>`;
      host.querySelectorAll('[data-draft-substitution-line]').forEach(select=>select.addEventListener('change',()=>{
        const index=Number(select.dataset.draftSubstitutionLine),parts=select.value.split(':').map(Number),item=workEvents[index]?.sections?.[parts[0]]?.items?.[parts[1]];
        const quantity=host.querySelector(`[data-draft-substitution-quantity="${index}"]`);if(quantity)quantity.value=item?String(Array.isArray(item)?item[0]:item.quantity):'';
      }));
      host.querySelectorAll('[data-draft-substitute]').forEach(button=>button.addEventListener('click',()=>{
        if(workBusy||confirmation)return;
        try {
          readEvents();readTransferEdits();readEstimateChanges();
          const index=Number(button.dataset.draftSubstitute),line=host.querySelector(`[data-draft-substitution-line="${index}"]`).value;
          if(!/^\d+:\d+$/.test(line))throw new Error('Elija una línea original para reemplazar.');
          const [sectionIndex,itemIndex]=line.split(':').map(Number),rawQuantity=host.querySelector(`[data-draft-substitution-quantity="${index}"]`).value;
          if(rawQuantity===''||!Number.isFinite(Number(rawQuantity))||Number(rawQuantity)<=0)throw new Error('Indique una cantidad mayor que 0 para la sustitución.');
          const result=helper.replace(copy(workEvents),{eventId:workEvents[index].id,sectionIndex,itemIndex,replacementInventoryId:host.querySelector(`[data-draft-substitution-inventory="${index}"]`).value,quantity:Number(rawQuantity),reason:host.querySelector(`[data-draft-substitution-reason="${index}"]`).value.trim(),compatibilityConfirmed:host.querySelector(`[data-draft-substitution-compatible="${index}"]`).checked},copy(bridge.inventory()));
          const next=Array.isArray(result)?result:result?.events;
          if(!Array.isArray(next))throw new Error('No se pudo preparar la sustitución. Su cuadro original se conserva.');
          workEvents=next;
          return recalculate(false);
        }catch(error){status(error.message,true);}
      }));
    }
    function readTransferEdits() {
      if(!overlay||!workPlan)return;
      for(const [index,route] of workPlan.candidates.entries()) {
        const quantity=overlay.querySelector(`[data-draft-quantity="${index}"]`),note=overlay.querySelector(`[data-draft-note="${index}"]`);if(!quantity)continue;
        const raw=quantity.value,max=Number(route.maxQuantity??route.quantity);
        if(raw===''||!Number.isFinite(Number(raw))||Number(raw)<0||Number(raw)>max)throw new Error(`La cantidad de ${route.description} debe estar entre 0 y ${max}.`);
        const existing=editFor(route),value=Number(raw),text=String(note?.value||'').trim();
        if(text.length>2000)throw new Error('La nota de transporte admite hasta 2,000 caracteres.');
        if(value!==Number(route.quantity)||text||existing) {
          workEdits=workEdits.filter(edit=>edit.id!==route.id);workEdits.push({id:route.id,quantity:value,note:text});
        }
        if(value===0){workReleasedDeliveryIds.add(route.id);workIds=workIds.filter(id=>id!==route.id);workReviewedOrigins.add(route.fromEventId);}
      }
    }
    function renderEditorPlan() {
      if(!overlay)return;
      const host=overlay.querySelector('[data-draft-edit-routes]');
      if(!host)return;
      if(!workPlan){host.innerHTML='<p>Calcule los trasiegos para ver las propuestas.</p>';for(const selector of ['[data-draft-calendar]','[data-draft-substitutions]']){const element=overlay.querySelector(selector);if(element)element.innerHTML='';}overlay.querySelector('[data-draft-apply]').disabled=true;return;}
      renderCalendar();renderSubstitutions();
      for(const selector of ['[data-draft-calendar]','[data-draft-substitutions]']){const element=overlay.querySelector(selector);if(element)element.hidden=!!focusedPair;}
      overlay.querySelectorAll('.equipment-draft-events fieldset').forEach((fieldset,index)=>{fieldset.hidden=!!focusedPair&&![focusedPair.fromEventId,focusedPair.toEventId].includes(workEvents[index]?.id);});
      const warnings=[...list(workPlan.invalidSelections).map(row=>row.message),...list(workPlan.pending).map(row=>`${row.description}: ${list(row.reasons).join(' ')}`)];
      const routeRows=list(workPlan.candidates).map((route,index)=>{
        if(focusedPair&&(route.fromEventId!==focusedPair.fromEventId||route.toEventId!==focusedPair.toEventId))return '';
        const edit=editFor(route),max=Number(route.maxQuantity??route.quantity),quantity=edit?.quantity??route.requestedQuantity??(workIds.includes(route.id)?route.selectedQuantity:undefined)??route.quantity;
        return `<article class="equipment-draft-route ${route.requiresManualReview?'needs-review':''}"><label class="equipment-draft-route-check"><input type="checkbox" data-draft-route="${index}" ${workIds.includes(route.id)?'checked':''} ${workBusy||route.requiresManualReview?'disabled':''}><span><strong>${esc(workIds.includes(route.id)?quantity:route.quantity)} × ${esc(route.description)}</strong><span>${esc(routeLabel(route))}</span><small>Salida: ${esc(localTime(route.departureAt).replace('T',' '))} · Llegada: ${esc(localTime(route.arrivalAt).replace('T',' '))}</small><small>${esc(route.requiresManualReview?list(route.reasons).join(' '):'Equipo propio. Marque para incluir o desmarque para quitar este trasiego.')}</small></span></label><div class="equipment-draft-route-editor"><label>Cantidad a trasegar<input type="number" min="0" max="${esc(max)}" step="any" data-draft-quantity="${index}" value="${esc(quantity)}" ${workBusy?'disabled':''}></label><label>Nota para transporte<textarea rows="2" maxlength="2000" data-draft-note="${index}" ${workBusy?'disabled':''}>${esc(edit?.note??route.note??'')}</textarea></label><button type="button" data-draft-save-edit="${index}" ${workBusy?'disabled':''}>Revisar cambio</button></div></article>`;
      }).join('');
      host.innerHTML=`${focusedPair?`<div class="equipment-draft-focused-pair"><h3>Editar: ${esc(focusedPair.fromLabel)} → ${esc(focusedPair.toLabel)}</h3><button type="button" data-draft-edit-all>Ver todos los trasiegos</button></div>`:renderBundles()}<h3>Editar los equipos del trasiego</h3><p>Puede reducir cantidades, escribir instrucciones o quitar equipos. El servidor comprueba las existencias antes de aplicar. La cantidad 0 quita el equipo del trasiego.</p>${routeRows||'<p>No hay trasiegos propios viables con los datos actuales. Complete los horarios y revise las existencias; no se inventaron rutas.</p>'}${warnings.length?`<details class="equipment-draft-warnings"><summary>${warnings.length} pendientes del plan</summary><ul>${warnings.map(message=>`<li>${esc(message)}</li>`).join('')}</ul></details>`:''}`;
      host.querySelector('[data-draft-edit-all]')?.addEventListener('click',()=>{try{readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);return;}focusedPair=null;renderEditorPlan();});
      host.querySelectorAll('[data-draft-route]').forEach(input=>input.addEventListener('change',()=>{
        const route=workPlan.candidates[Number(input.dataset.draftRoute)];
        try {readTransferEdits();}catch(error){input.checked=workIds.includes(route.id);status(error.message,true);return;}
        const edit=editFor(route);
        if(input.checked&&edit?.quantity===0){input.checked=false;status('Indique una cantidad mayor que 0 para incluir este equipo.',true);return;}
        workReviewedOrigins.add(route.fromEventId);
        if(input.checked&&!confirmDelivery([route],()=>{workIds=[...new Set([...workIds,route.id])];return recalculate(false);})){input.checked=false;return;}
        const destinations=originDestinations(workIds,workPlan.candidates,route.fromEventId);
        if(input.checked&&destinations.some(id=>id!==route.toEventId)&&(!destinations.includes(route.toEventId)||!workSplitOrigins.includes(route.fromEventId))) {
          input.checked=false;
          return confirmAction('¿Dividir el cuadro entre varios destinos?',`Este equipo saldrá de ${route.fromPlace||route.fromName||'el origen'} hacia otro destino. Se dividirá la carga entre ${destinations.length+(!destinations.includes(route.toEventId)?1:0)} destinos y se recalcularán existencias y renta.`,()=>{
            workIds=[...new Set([...workIds,route.id])];workSplitOrigins=[...new Set([...workSplitOrigins,route.fromEventId])];return recalculate(false);
          });
        }
        if(input.checked)workReleasedDeliveryIds.delete(route.id);else workReleasedDeliveryIds.add(route.id);
        workIds=input.checked?[...new Set([...workIds,route.id])]:workIds.filter(id=>id!==route.id);
        if(originDestinations(workIds,workPlan.candidates,route.fromEventId).length<=1)workSplitOrigins=workSplitOrigins.filter(id=>id!==route.fromEventId);
        return recalculate(false);
      }));
      host.querySelectorAll('[data-draft-save-edit]').forEach(button=>button.addEventListener('click',()=>recalculate(false)));
      host.querySelectorAll('[data-draft-choose-bundle]').forEach(button=>button.addEventListener('click',()=>{
        try {readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);return;}
        const bundle=list(workPlan.routeBundles)[Number(button.dataset.draftChooseBundle)];if(!bundle||bundle.status!=='ready')return;
        workReviewedOrigins.add(bundle.fromEventId);
        const remove=new Set(workPlan.candidates.filter(route=>route.fromEventId===bundle.fromEventId).map(route=>route.id));
        const chosen=workPlan.candidates.filter(route=>route.fromEventId===bundle.fromEventId&&route.toEventId===bundle.toEventId&&!route.requiresManualReview&&!route.requiresDeliveryConfirmation&&editFor(route)?.quantity!==0).map(route=>route.id);
        workIds=[...new Set([...workIds.filter(id=>!remove.has(id)),...chosen])];workSplitOrigins=workSplitOrigins.filter(id=>id!==bundle.fromEventId);
        return recalculate(false);
      }));
      const routePairs=list(workPlan.routePairs),travel=overlay.querySelector('[data-draft-travel]');
      travel.innerHTML=routePairs.length?`<details><summary>Tiempos y cercanía entre lugares · ${routePairs.length} rutas</summary><p>Indique minutos reales de traslado y preparación. La distancia es opcional; no se convierte automáticamente en tiempo de viaje ni considera tráfico.</p>${routePairs.map((route,index)=>{
        if(focusedPair){const from=workEvents.find(event=>event.id===focusedPair.fromEventId),to=workEvents.find(event=>event.id===focusedPair.toEventId);if(pairKey(route)!==pairKey({fromPlace:from?.place,toPlace:to?.place}))return '';}
        const manual=workEstimates.find(entry=>pairKey(entry)===pairKey(route));
        return `<div class="equipment-draft-travel-row"><div><strong>${esc(routeLabel(route))}</strong>${navigationLink(route)}</div><label>Traslado (min)<input type="number" min="0" step="1" data-draft-travel="${index}" data-draft-original="${esc(manual?.travelMinutes??route.travelMinutes??'')}" value="${esc(manual?.travelMinutes??route.travelMinutes??'')}"></label><label>Desmontaje / preparación (min)<input type="number" min="0" step="1" data-draft-handling="${index}" data-draft-original="${esc(manual?.handlingMinutes??route.handlingMinutes??'')}" value="${esc(manual?.handlingMinutes??route.handlingMinutes??'')}"></label><label>Distancia vial (km, opcional)<input type="number" min="0" step="any" data-draft-distance="${index}" data-draft-original="${esc(manual?.distanceKm??route.distanceKm??'')}" value="${esc(manual?.distanceKm??route.distanceKm??'')}"></label><button type="button" data-draft-confirm-time="${index}" ${workBusy?'disabled':''}>Confirmar tiempo</button></div>`;
      }).join('')}</details>`:'';
      travel.querySelectorAll('[data-draft-confirm-time]').forEach(button=>button.addEventListener('click',()=>{
        const index=Number(button.dataset.draftConfirmTime),route=routePairs[index];
        const rawTravel=travel.querySelector(`[data-draft-travel="${index}"]`).value,rawHandling=travel.querySelector(`[data-draft-handling="${index}"]`).value,rawDistance=travel.querySelector(`[data-draft-distance="${index}"]`).value;
        if(rawTravel===''||rawHandling===''||![rawTravel,rawHandling].every(value=>Number.isSafeInteger(Number(value))&&Number(value)>=0)){status('Indique minutos enteros, incluyendo 0 cuando corresponda.',true);return;}
        if(rawDistance!==''&&(!Number.isFinite(Number(rawDistance))||Number(rawDistance)<0)){status('Indique una distancia válida mayor o igual a 0, o deje ese campo vacío.',true);return;}
        workEstimates=mergeEstimates(workEstimates,[{fromPlace:route.fromPlace,toPlace:route.toPlace,travelMinutes:Number(rawTravel),handlingMinutes:Number(rawHandling),...(rawDistance===''?{}:{distanceKm:Number(rawDistance)})}]);recalculate(false);
      }));
      const apply=overlay.querySelector('[data-draft-apply]');if(apply)apply.disabled=workBusy||list(workPlan.invalidSelections).length>0;
    }
    function presentation() { return root.EquipmentTransferPresentation || root.window?.EquipmentTransferPresentation; }
    function briefView() {return presentation()?.build?.({...workPlan,reviewedOriginEventIds:[...workReviewedOrigins]},workEvents,{includeAlternatives:true});}
    function cardRoutes(card) {return list(workPlan?.candidates).filter(route=>route.fromEventId===card.fromEventId&&route.toEventId===card.toEventId);}
    function cardIsSelected(card) {return cardRoutes(card).some(route=>workIds.includes(route.id))||card.status==='confirmed';}
    function confirmDelivery(routes,onAccept,onCancel) {
      const pending=list(routes).filter(route=>route.deliveryPhase==='event'&&Number(route.confirmationQuantity??editFor(route)?.quantity??route.quantity)>0
        &&Math.max(workDeliveryApprovals.get(route.id)||0,Number(route.authorizedQuantity)||0)<Number(route.confirmationQuantity??editFor(route)?.quantity??route.quantity));
      if(!pending.length)return true;
      const quantities=pending.map(route=>({route,quantity:Number(route.confirmationQuantity??editFor(route)?.quantity??route.quantity)}));
      const detail=quantities.map(({route,quantity})=>`${quantity} × ${route.description} · llegada antes de ${localTime(route.deliveryNeededAt).replace('T',' ')}`).join('; ');
      confirmAction('Confirmar complemento posterior al montaje',`Confirma que estas cantidades pueden llegar después del montaje y antes del inicio del evento: ${detail}. El resto del equipo conserva su hora de montaje. El equipo instalado permanece ocupado.`,()=>{
        quantities.forEach(({route,quantity})=>{workDeliveryApprovals.set(route.id,quantity);workReleasedDeliveryIds.delete(route.id);});return onAccept();
      },onCancel);return false;
    }
    async function togglePair(card) {
      if(!card||workBusy||confirmation)return;
      try {readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);renderPlan();return;}
      if(cardIsSelected(card)) {
        const remove=new Set(cardRoutes(card).map(route=>route.id));remove.forEach(id=>workReleasedDeliveryIds.add(id));workIds=workIds.filter(id=>!remove.has(id));workReviewedOrigins.add(card.fromEventId);
        if(originDestinations(workIds,workPlan.candidates,card.fromEventId).length<=1)workSplitOrigins=workSplitOrigins.filter(id=>id!==card.fromEventId);
        return recalculate(false);
      }
      if(card.needsVerification)return verifyVisibleRecommendations([card],false,true);
      if(await selectVisibleRecommendations([card],true))status('Trasiego seleccionado en el borrador. Guarde y aplique para actualizar el resumen.');
    }
    function openPairEditor(card) {
      if(!card||workBusy||confirmation)return;
      try {readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);return;}
      focusedPair={fromEventId:card.fromEventId,toEventId:card.toEventId,fromLabel:card.fromLabel,toLabel:card.toLabel};
      if(!editorOpen)toggleEditor();else renderEditorPlan();
      overlay?.querySelector('[data-draft-editor]')?.scrollIntoView?.({block:'start',behavior:'smooth'});
    }
    function phaseDetails(card) {
      const target=workEvents.find(event=>event.id===card.toEventId)||{},source=workEvents.find(event=>event.id===card.fromEventId)||{};
      const deadline=localTime(card.deliveryNeededAt||(card.deliveryPhase==='event'?target.startAt:target.setupApplies===false?target.startAt:target.setupAt)).replace('T',' ');
      const release=([localTime(source.teardownAt),localTime(source.endAt)].filter(Boolean).sort().at(-1)||'').replace('T',' ');
      return card.deliveryPhase==='event'
        ? `Complemento del evento: sale después de la liberación del origen (${release||'por verificar'}) y debe llegar antes del inicio (${deadline||'por verificar'}). Solo las cantidades que confirme pueden entregarse después del montaje; el equipo ya instalado sigue ocupado.`
        : `Carga para ${target.setupApplies===false?'el inicio':'el montaje'}: debe llegar antes de ${deadline||'la hora pendiente'}. Queda ocupada en este destino hasta su liberación. Otro origen puede completar únicamente el saldo que llegue a tiempo.`;
    }
    function headerCompletionHtml(card) {
      const header=card.headerCompletion;if(!header?.applicable)return '';
      if(coverageBusy)return `<div class="equipment-draft-header-completion" data-draft-header-completion="${esc(card.toEventId)}" aria-busy="true">${coveragePendingHtml()}</div>`;
      const accepted=list(header.acceptedContributions),complete=header.status==='selected_complete';
      const preview=!card.selected&&card.projectedDestinationCompletion?.applicable?card.projectedDestinationCompletion:null;
      return `<div class="equipment-draft-header-completion ${complete?'is-complete':''}" data-draft-header-completion="${esc(card.toEventId)}"><div class="equipment-draft-coverage-title"><strong>${complete?'Equipo al 100%':'Equipo del destino'}</strong><strong class="equipment-draft-header-total">Cubierto: ${esc(header.currentCoveredPercentageLabel)} · Pendiente: ${esc(header.currentPendingPercentageLabel)}</strong></div><progress max="100" value="${header.hasRemainingEquipment&&Number(header.currentCoveredPercentage)===100?99.9:Number(header.currentCoveredPercentage)||0}" aria-label="Equipo cubierto del destino: ${esc(header.currentCoveredPercentageLabel)}"></progress><div class="equipment-draft-header-contributions">${accepted.length?accepted.map(origin=>`<p><strong>${esc(origin.percentageLabel)}</strong> desde ${esc(origin.fromLabel)} · ${esc(origin.fromDayLabel)} <small>Seleccionado${origin.deliveryPhase==='event'?' · complemento antes del evento':''}</small></p>`).join(''):'<p>Todavía no hay equipo asignado por trasiego a este destino.</p>'}</div>${preview?`<p class="equipment-draft-projected-coverage">Al elegir este trasiego: ${esc(preview.coveredPercentageLabel)} cubierto · ${esc(preview.pendingPercentageLabel)} pendiente. Es una propuesta.</p>`:''}${accepted.length?'<small class="equipment-draft-committed-note">Estas cantidades quedan comprometidas en este plan y no se ofrecen para otros eventos incompatibles.</small>':''}</div>`;
    }
    function coveragePendingHtml() {
      return '<p role="status" data-draft-coverage-pending><strong>Recalculando el equipo del destino…</strong></p><progress max="100" aria-label="Recalculando cobertura del destino"></progress><small>El porcentaje y los faltantes se actualizarán al validar esta selección.</small>';
    }
    function remainingEquipmentHtml(card) {
      const completion=card.destinationCompletion;if(!completion?.applicable)return '';
      // This is the current destination balance, including all accepted
      // origins. An unchecked alternative must not replace it with a preview.
      const pending=list(completion.items).filter(item=>Number(item.quantity)>0);
      const rows=items=>`<ul>${items.map(item=>`<li><strong>${esc(item.quantity)} ×</strong> <span>${esc(item.description)}</span></li>`).join('')}</ul>`;
      return `<section class="equipment-draft-remaining-inline ${pending.length?'':'is-complete'}" data-draft-remaining-inline="${esc(card.toEventId)}"><div><strong>Equipo que falta para completar el destino</strong><span>${pending.length?`${pending.length} ${pending.length===1?'referencia pendiente':'referencias pendientes'} · ${esc(completion.pendingPercentageLabel)}`:'No falta equipo · Equipo al 100%'}</span></div>${coverageBusy?'<p role="status">Actualizando el equipo pendiente de este destino…</p>':pending.length?`${rows(pending.slice(0,6))}${pending.length>6?`<details><summary>Ver las ${pending.length-6} referencias restantes</summary>${rows(pending.slice(6))}</details>`:''}<small>Este saldo se reduce con los aportes seleccionados. El equipo pendiente puede salir de otros eventos disponibles o de bodega; solo el faltante de existencias genera renta. Los consumibles se calculan aparte.</small>`:'<p>El equipo reutilizable de este destino está cubierto con las cantidades asignadas.</p>'}</section>`;
    }
    function complementOptionsHtml(card) {
      if(!cardIsSelected(card))return '';
      const options=list(card.destinationCompletion?.complementOptions);
      const pending=list(card.additionalEquipmentItems??card.additionalItems).some(item=>Number(item.quantity)>0);
      if(!pending)return '';
      return `<div class="equipment-draft-complement-selector equipment-draft-safe-complement" data-draft-complement-selector="${esc(card.toEventId)}"><strong>Completar este evento desde otro origen</strong><p>Elige de qué evento tomar el equipo faltante. Cada opción aporta únicamente cantidades disponibles para este destino.</p>${options.length?`<ul>${options.map((option,index)=>`<li class="${option.requiresTimeVerification?'needs-review':''}"><div><strong class="equipment-draft-complement-origin">${esc(option.fromLabel)}</strong><small>${esc(option.fromDayLabel)}${option.deliveryPhase==='event'?` · entrega antes del evento ${esc(localTime(option.deliveryNeededAt).replace('T',' '))}`:' · entrega para el montaje/inicio'}</small><p><strong>Aporta hasta ${esc(option.incrementalPercentageLabel)} · Total al elegirlo: ${esc(option.projectedCoveredPercentageLabel)}</strong></p><small>${index===0?'Mayor aporte disponible · ':''}${option.requiresTimeVerification?'Requiere verificar traslado y preparación':'Disponible según el plan actual'}</small></div><button type="button" data-draft-complete-destination="${esc(card.toEventId)}" data-draft-complement-source="${esc(option.fromEventId)}" data-draft-complement-phase="${esc(option.deliveryPhase||'setup')}" aria-label="Tomar equipo de ${esc(option.fromLabel)} para ${esc(card.toLabel)}" ${workBusy?'disabled':''}>Seleccionar este evento</button></li>`).join('')}</ul><p>Al seleccionarlo se recalcula el saldo y se conservan los demás equipos ya asignados.</p>`:'<p>No hay otro evento con equipo disponible que cubra este faltante y llegue a tiempo. Consulta el equipo pendiente para prepararlo desde bodega o resolver su renta.</p>'}</div>`;
    }
    function renderPlan() {
      if(!overlay)return;
      overlay.querySelectorAll('[data-draft-download]').forEach(button=>{button.disabled=workBusy||!workPlan||typeof options.onDownload!=='function'||list(workPlan.invalidSelections).length>0;});
      const host=overlay.querySelector('[data-draft-routes]'),total=overlay.querySelector('[data-draft-totals]');
      const helper=presentation();
      if(!workPlan){host.innerHTML='<p>Calculando recomendaciones de trasiego…</p>';total.textContent=`Tienes ${workEvents.length} eventos`;overlay.querySelector('[data-draft-apply]').disabled=true;if(editorOpen)renderEditorPlan();return;}
      if(!helper?.build){host.innerHTML='<p>No se pudo mostrar el trasiego. Actualice la página para cargar la versión actual.</p>';overlay.querySelector('[data-draft-apply]').disabled=true;overlay.querySelectorAll('[data-draft-download]').forEach(button=>{button.disabled=true;});return;}
      const view=briefView(),cards=list(view.cards);
      const selectedCount=cards.filter(card=>cardIsSelected(card)).length;
      total.textContent=`Tienes ${view.eventCount} ${view.eventCount===1?'evento':'eventos'} · ${cards.length} ${cards.length===1?'opción de trasiego':'opciones de trasiego'} · ${selectedCount} ${selectedCount===1?'seleccionado':'seleccionados'}`;
      const equipment=(items,empty='<p>Ninguno.</p>')=>list(items).length?`<ul>${list(items).map(item=>`<li><strong>${esc(item.quantity)} ×</strong> <span>${esc(item.description)}</span>${item.note?`<small class="equipment-draft-item-note">${esc(item.note)}</small>`:''}</li>`).join('')}</ul>`:empty;
      host.innerHTML=cards.length?`<p class="equipment-draft-pair-help">Día 1 → día 2 → día 3. El montaje cuenta en la fecha en que necesita el equipo. Selecciona el trasiego principal y después completa su destino con otros orígenes.</p>${workPlan.recommendationPolicy?.complete===false?'<p class="equipment-draft-comparison-pending" role="status">Quedan alternativas pendientes de comparar en esta agenda. Se conservan las asignaciones elegidas; puedes revisar las otras opciones manualmente.</p>':''}${cards.map((card,index)=>{
        const selected=cardIsSelected(card),selectable=card.status!=='confirmed'&&(card.selectable!==false||card.needsVerification||selected);
        const destination=workEvents.find(event=>event.id===card.toEventId)||{};
        return `<article class="equipment-draft-recommendation ${card.needsVerification?'needs-review':''} ${selected?'is-selected':''}" data-draft-recommendation="${esc(card.id)}">
          <div class="equipment-draft-recommendation-heading"><label class="equipment-draft-pair-choice"><input type="checkbox" data-draft-pair="${index}" aria-label="Seleccionar trasiego ${esc(card.fromLabel)} a ${esc(card.toLabel)}" ${selected?'checked':''} ${workBusy||!selectable?'disabled':''}><span><span class="equipment-draft-pair-title">${esc(card.fromLabel)} · ${esc(card.fromDayLabel)}</span><span aria-hidden="true">→</span><span class="equipment-draft-pair-title">${esc(card.toLabel)} · ${esc(card.toDayLabel)}</span>${card.deliveryPhase!=='event'&&destination.setupApplies!==false?`<small class="equipment-draft-target-date">Evento: ${esc(dateLabelForModal(destination.date||localTime(destination.startAt).slice(0,10)))}</small>`:''}</span></label><strong class="equipment-draft-pair-state">${card.status==='confirmed'?'Trasiego confirmado':selected?'Seleccionado en el borrador':card.needsVerification?'Verificar traslado':card.selectable===false?'Sin unidades propias disponibles':card.recommended?'Recomendado':'Alternativa'}</strong></div>
          ${headerCompletionHtml(card)}
          ${remainingEquipmentHtml(card)}
          ${card.showAdditionalItems===false?'':complementOptionsHtml(card)}
          <p class="equipment-draft-recommendation-reason">${esc(card.recommendation)}</p>
          ${card.needsVerification?`<p><button type="button" data-draft-review-recommendation="${index}" ${workBusy?'disabled':''}>Verificar y agregar este trasiego</button></p>`:''}
          <div class="equipment-draft-pair-actions"><button type="button" data-draft-edit-pair="${index}" ${workBusy?'disabled':''}>Editar este trasiego</button><div class="equipment-draft-pair-reports" aria-label="Reportes separados de este trasiego">${[['transfer','PDF de este trasiego'],['unused','PDF de equipo no utilizado'],['completion','PDF de equipo pendiente']].map(([mode,label])=>`<button type="button" data-draft-download="${mode}" data-draft-report-pair="${index}" ${workBusy||typeof options.onDownload!=='function'||list(workPlan.invalidSelections).length?'disabled':''}>${label}</button>`).join('')}</div></div>
          <details class="equipment-draft-pair-equipment"><summary>Ver equipo del trasiego y faltantes</summary><div class="equipment-draft-equipment-lists"><section><h4>Equipo que se utilizará</h4>${equipment(card.usedItems)}</section>${card.showUnusedItems===false?'':`<section><h4>Equipo que no se utilizará</h4>${card.unusedExplanation?`<p class="equipment-draft-additional-note">${esc(card.unusedExplanation)}</p>`:''}${equipment(card.unusedItems)}</section>`}${card.showAdditionalItems===false?'':`<section class="equipment-draft-additional"><h4>Equipo adicional para completar el evento</h4>${card.additionalExplanation?`<p class="equipment-draft-additional-note">${esc(card.additionalExplanation)}</p>`:''}<div data-draft-additional-items="${esc(card.toEventId)}">${equipment(card.additionalEquipmentItems??card.additionalItems,'')}</div></section>`}</div>${card.showAdditionalItems!==false&&list(card.additionalConsumableItems).length?`<section class="equipment-draft-consumables"><h4>Consumibles requeridos · compra por separado</h4><p>Estas son las cantidades requeridas. El reporte de compra descuenta las existencias y muestra únicamente lo que hace falta comprar.</p>${equipment(card.additionalConsumableItems)}</section>`:''}</details>
          <details class="equipment-draft-criteria"><summary>Ver horarios y comparación del origen</summary><p class="equipment-draft-phase-explanation">${esc(phaseDetails(card))}</p><p>Coincidencia del origen: ${esc(card.percentageLabel)}. Indica cuánto de su cuadro puede reutilizarse; la cobertura del destino es el porcentaje principal.</p><small>La cobertura cuenta cada referencia del destino y la parte de su cantidad cubierta. Los consumibles se calculan por separado para compra. Elegir otro destino del mismo origen sustituye su selección anterior.</small></details>
        </article>`;
      }).join('')}`:`<p>${esc(view.pendingMessage||'No hay un trasiego recomendado con los datos actuales.')}</p>`;
      host.querySelectorAll('[data-draft-pair]').forEach(input=>input.addEventListener('change',()=>togglePair(cards[Number(input.dataset.draftPair)])));
      host.querySelectorAll('[data-draft-complete-destination]').forEach(button=>button.addEventListener('click',()=>addSafeComplement(button.dataset.draftCompleteDestination,button.dataset.draftComplementSource,button.dataset.draftComplementPhase)));
      host.querySelectorAll('[data-draft-download][data-draft-report-pair]').forEach(button=>button.addEventListener('click',()=>{
        const card=cards[Number(button.dataset.draftReportPair)];
        return downloadReport(button.dataset.draftDownload,button,{fromEventId:card.fromEventId,toEventId:card.toEventId,...(card.deliveryPhase?{deliveryPhase:card.deliveryPhase}:{})});
      }));
      host.querySelectorAll('[data-draft-edit-pair]').forEach(button=>button.addEventListener('click',()=>openPairEditor(cards[Number(button.dataset.draftEditPair)])));
      host.querySelectorAll('[data-draft-review-recommendation]').forEach(button=>button.addEventListener('click',()=>{
        if(workBusy||confirmation)return;
        try {readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);return;}
        return verifyVisibleRecommendations([cards[Number(button.dataset.draftReviewRecommendation)]],false,true);
      }));
      const apply=overlay.querySelector('[data-draft-apply]');apply.textContent='Guardar y aplicar trasiego';apply.disabled=workBusy||list(workPlan.invalidSelections).length>0;
      if(editorOpen)renderEditorPlan();
    }
    function toggleEditor() {
      if(workBusy||confirmation)return;
      const host=overlay.querySelector('[data-draft-editor]'),button=overlay.querySelector('[data-draft-toggle-editor]');
      if(editorOpen){host.hidden=true;editorOpen=false;button.textContent='Editar trasiego';button.setAttribute?.('aria-expanded','false');return;}
      editorOpen=true;host.hidden=false;button.textContent='Ocultar edición';button.setAttribute?.('aria-expanded','true');
      if(host.querySelector('[data-draft-event]')){renderEditorPlan();return;}
      host.innerHTML=`<details class="equipment-draft-events" ${workEvents.some(event=>!event.mapUrl||!event.startAt||!event.endAt||!event.equipmentInAt||event.setupApplies!==false&&!event.setupAt)?'open':''}><summary>Horarios, lugares y Google Maps de los eventos</summary><p>El equipo se libera al finalizar o al desmontaje programado, si es posterior; debe llegar antes del montaje. El regreso a bodega permite comprobar otras reservas. Use horarios de Guatemala. Pegue la ubicación de Google Maps y confirme los minutos entre lugares; el enlace no proporciona tráfico ni tiempos automáticos.</p>${workEvents.map((event,index)=>`<fieldset><legend>${esc(event.place||event.name||'Evento')} · ${esc(dateLabelForModal(event.date))}</legend><label>Ubicación<input data-draft-event="${index}" data-draft-field="place" value="${esc(event.place||'')}"></label><label>Ubicación en Google Maps (opcional)<input type="url" inputmode="url" data-draft-event="${index}" data-draft-field="mapUrl" placeholder="https://www.google.com/maps/..." value="${esc(event.mapUrl||'')}"></label><label class="equipment-draft-check"><input type="checkbox" data-draft-event="${index}" data-draft-field="setupApplies" ${event.setupApplies!==false?'checked':''}>Requiere montaje</label>${[['setupAt','Montaje'],['startAt','Inicio del evento'],['endAt','Finalización'],['teardownAt','Desmontaje (opcional)'],['equipmentInAt','Regreso a bodega']].map(([field,label])=>`<label>${label}<input type="datetime-local" data-draft-event="${index}" data-draft-field="${field}" value="${esc(localTime(event[field]))}"></label>`).join('')}</fieldset>`).join('')}<button type="button" data-draft-recalculate>Recalcular con estos datos</button></details><div data-draft-calendar></div><div data-draft-substitutions></div><div data-draft-travel></div><div class="equipment-draft-select"><button type="button" data-draft-select-all>Elegir destinos recomendados</button><button type="button" data-draft-select-none>Quitar todos los trasiegos</button></div><div data-draft-edit-routes></div>`;
      overlay.querySelector('[data-draft-recalculate]').addEventListener('click',()=>recalculate(false));
      overlay.querySelector('[data-draft-select-all]').addEventListener('click',()=>recalculate(true));
      overlay.querySelector('[data-draft-select-none]').addEventListener('click',()=>{workIds.forEach(id=>workReleasedDeliveryIds.add(id));for(const event of workEvents)for(const entry of list(event.equipmentDeliveryPlan))if(entry.source==='approved-delivery'&&entry.transferId)workReleasedDeliveryIds.add(entry.transferId);workIds=[];workSplitOrigins=[];list(workPlan?.routeBundles).forEach(bundle=>workReviewedOrigins.add(bundle.fromEventId));recalculate(false);});
      overlay.querySelectorAll('[data-draft-field="setupApplies"]').forEach(input=>{
        const setup=overlay.querySelector(`[data-draft-event="${input.dataset.draftEvent}"][data-draft-field="setupAt"]`);setup.disabled=!input.checked;
        input.addEventListener('change',()=>{if(!input.checked)setup.value='';setup.disabled=!input.checked;});
      });

      renderEditorPlan();
    }
    function readEvents() {
      overlay.querySelectorAll('[data-draft-event]').forEach(input=>{
        const event=workEvents[Number(input.dataset.draftEvent)],field=input.dataset.draftField;
        if(field==='setupApplies')event.setupApplies=input.checked;
        else if(field==='mapUrl') {
          const value=input.value.trim();
          if(value&&!location()?.normalizeMapUrl)throw new Error('No se pudo validar Google Maps. Recargue la página antes de aplicar.');
          const normalized=value?location().normalizeMapUrl(value):'';
          if(normalized!==(event.mapUrl||'')){delete event.location;delete event.coordinates;}
          event.mapUrl=normalized;
        }else event[field]=input.value;
      });
    }
    function readEstimateChanges() {
      if(!overlay||!workPlan)return;
      for(const [index,route] of list(workPlan.routePairs).entries()) {
        const travel=overlay.querySelector(`[data-draft-travel="${index}"]`),handling=overlay.querySelector(`[data-draft-handling="${index}"]`),distance=overlay.querySelector(`[data-draft-distance="${index}"]`);
        if(!travel||![travel,handling,distance].some(input=>input.value!==input.dataset.draftOriginal))continue;
        if([travel,handling].some(input=>input.value===''||!Number.isSafeInteger(Number(input.value))||Number(input.value)<0))throw new Error('Indique minutos enteros, incluyendo 0 cuando corresponda.');
        if(distance.value!==''&&(!Number.isFinite(Number(distance.value))||Number(distance.value)<0))throw new Error('Indique una distancia válida mayor o igual a 0, o deje ese campo vacío.');
        workEstimates=mergeEstimates(workEstimates,[{fromPlace:route.fromPlace,toPlace:route.toPlace,travelMinutes:Number(travel.value),handlingMinutes:Number(handling.value),...(distance.value===''?{}:{distanceKm:Number(distance.value)})}]);
      }
    }
    function reconcileProposals(plan, ids, edits, previousCandidates) {
      const current=new Map(plan.candidates.map(route=>[route.id,route])),previous=new Map(list(previousCandidates).map(route=>[route.id,route]));
      const identity=route=>JSON.stringify([route.warehouseInventoryId,route.fromEventId,route.toEventId,route.deliveryPhase||'']);
      const replacement=id=>{
        if(current.has(id))return current.get(id);
        const before=previous.get(id);if(!before)return null;
        const matches=plan.candidates.filter(route=>identity(route)===identity(before));return matches.length===1?matches[0]:null;
      };
      const nextIds=[],nextEdits=[];let changed=false,overLimit=false,missingSelection=false;
      for(const id of ids){const route=replacement(id);if(route&&!route.requiresManualReview)nextIds.push(route.id);else missingSelection=true;if(!route||route.id!==id)changed=true;}
      for(const edit of edits){const route=replacement(edit.id);if(!route){changed=true;continue;}
        nextEdits.push({...edit,id:route.id});if(route.id!==edit.id)changed=true;if(edit.quantity>Number(route.maxQuantity??route.quantity))overLimit=true;
      }
      return {ids:[...new Set(nextIds)],edits:nextEdits,changed,overLimit,missingSelection};
    }
    async function recalculate(selectAll=false) {
      if(!overlay||workBusy||confirmation)return false;
      try {readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);return false;}
      if(!confirmDelivery(list(workPlan?.candidates).filter(route=>workIds.includes(route.id)),()=>recalculate(selectAll)))return false;
      setBusy(true,true);const version=modalVersion,eventsToCalculate=copy(workEvents),idsToCalculate=[...workIds],estimatesToCalculate=estimates(workEstimates),editsToCalculate=copy(workEdits),splitOriginsToCalculate=[...workSplitOrigins],previousCandidates=copy(workPlan?.candidates||[]);
      status('Analizando eventos y equipo…');
      try {
        let plan=await calculate(eventsToCalculate,idsToCalculate,estimatesToCalculate,editsToCalculate,splitOriginsToCalculate,workDeliveryApprovals,[...workReleasedDeliveryIds]);
        if(!overlay||version!==modalVersion)return;
        const reconciled=reconcileProposals(plan,idsToCalculate,editsToCalculate,previousCandidates);
        if(reconciled.changed||selectAll){
          workEdits=reconciled.edits;workIds=reconciled.ids;
          if(!reconciled.overLimit){const selected=selectAll?recommendedIds(plan,workEdits):reconciled.ids;if(selectAll){workSplitOrigins=[];workEdits=recommendedEdits(plan,selected,reconciled.edits);}plan=await calculate(eventsToCalculate,selected,estimatesToCalculate,selectAll?workEdits:reconciled.edits,selectAll?[]:splitOriginsToCalculate,workDeliveryApprovals,[...workReleasedDeliveryIds]);}
        }
        if(!overlay||version!==modalVersion)return;
        workPlan=plan;if(!reconciled.overLimit)workIds=plan.selectedTransfers.map(route=>route.id);status(reconciled.overLimit?'La cantidad editada supera el nuevo máximo disponible. Redúzcala en el cuadro antes de continuar.':list(plan.invalidSelections).length?'Algunos trasiegos ya no son válidos. Revise la lista y vuelva a calcular.':'Recomendaciones actualizadas.');
        return !reconciled.overLimit&&!list(plan.invalidSelections).length;
      } catch(error){if(overlay&&version===modalVersion){workPlan=null;status(error.message,true);}return false;}
      finally{if(overlay&&version===modalVersion){setBusy(false);renderPlan();}}
    }
    async function downloadReport(mode,button,reportPair=null) {
      if(!overlay||workBusy||confirmation||typeof options.onDownload!=='function')return;
      if(!reportPair?.fromEventId||!reportPair?.toEventId){status('Elija el PDF del trasiego que desea descargar.',true);return;}
      const version=modalVersion;
      const current=()=>!!overlay&&version===modalVersion&&allowed()&&sourceKey()===openedSourceKey;
      if(!current()){status('Los eventos, el inventario o sus permisos cambiaron. Cierre y vuelva a abrir el trasiego antes de descargar.',true);return;}
      // Collect every draft edit and recompute first. Exporting is separate
      // from applying: conditional recommendations never acquire stock credit.
      if(!await recalculate(false))return;
      if(!current()){if(overlay&&version===modalVersion)status('El plan cambió durante el cálculo. Cierre y vuelva a abrir el trasiego antes de descargar.',true);return;}
      const request={...copy(bridge.range?.()||{}),events:copy(workEvents),selectedTransferIds:[...workIds],transferEdits:copy(workEdits),
        routeEstimates:estimates(workEstimates),splitAuthorizedOrigins:[...workSplitOrigins],deliveryAuthorizedTransferIds:workIds.filter(id=>workDeliveryApprovals.has(id)),releasedDeliveryTransferIds:[...workReleasedDeliveryIds],reviewedOriginEventIds:[...workReviewedOrigins],
        reportSnapshotId:workPlan.snapshotId,mode:['used','unused'].includes(mode)?'transfer':mode,transferReportPair:copy(reportPair),...(['used','unused'].includes(mode)?{transferReportView:mode}:{}),format:'pdf'};
      const controller=typeof root.AbortController==='function'?new root.AbortController():null;
      workDownload=controller;setBusy(true);status(mode==='completion'?'Preparando el PDF de equipo pendiente…':mode==='unused'?'Preparando el PDF de equipo no utilizado…':mode==='used'?'Preparando el PDF de equipo que se usará…':'Preparando el PDF de trasiego…');
      try {
        const result=await options.onDownload(request.mode,button,request,{signal:controller?.signal,isCurrent:current});
        if(!current()){if(overlay&&version===modalVersion)status('El plan cambió durante la descarga. Cierre y vuelva a abrir el trasiego antes de generar el PDF.',true);return;}
        status(result?.ok?'PDF descargado. No se aplicaron cambios ni se confirmaron reservas.':result?.message||'No se pudo descargar el PDF. Sus cambios del borrador se conservan.',!result?.ok);
        return result;
      }catch(error){if(current())status(error?.message||'No se pudo descargar el PDF. Puede reintentarlo.',true);}
      finally{if(overlay&&version===modalVersion){workDownload=null;setBusy(false);renderPlan();}}
    }
    function dismissConfirmation(cancelled=true) {
      const cancel=confirmationCancelled;confirmationCancelled=null;
      confirmation?.remove();confirmation=null;
      const dialog=overlay?.querySelector('.equipment-draft-dialog');if(dialog)dialog.inert=false;
      if(overlay)renderPlan();
      overlay?.querySelector('[data-draft-apply]')?.focus?.();
      if(cancelled)cancel?.();
    }
    function confirmAction(title,message,onAccept,onCancel) {
      if(!overlay||confirmation)return;
      const version=modalVersion;confirmationCancelled=onCancel||null;
      confirmation=doc.createElement('div');confirmation.className='equipment-draft-confirm-overlay';
      confirmation.innerHTML=`<section class="equipment-draft-confirm" role="alertdialog" aria-modal="true" aria-labelledby="equipmentDraftConfirmTitle"><button type="button" data-draft-confirm-close aria-label="Cerrar confirmación sin aplicar">×</button><h3 id="equipmentDraftConfirmTitle">${esc(title)}</h3><p>${esc(message)}</p><div><button type="button" data-draft-confirm-cancel>Cancelar</button><button type="button" data-draft-confirm-accept>Aceptar</button></div></section>`;
      overlay.querySelector('.equipment-draft-dialog').inert=true;overlay.append(confirmation);
      const activeConfirmation=confirmation;
      const isCurrent=()=>!!overlay&&modalVersion===version&&confirmation===activeConfirmation;
      confirmation.querySelector('[data-draft-confirm-accept]').addEventListener('click',()=>{if(!isCurrent())return;dismissConfirmation(false);return onAccept();});
      confirmation.querySelectorAll('[data-draft-confirm-cancel],[data-draft-confirm-close]').forEach(button=>button.addEventListener('click',()=>{if(isCurrent())dismissConfirmation();}));
      confirmation.querySelector('[data-draft-confirm-cancel]').focus?.();
    }
    function close() {
      workDownload?.abort();workDownload=null;
      modalVersion++;confirmationCancelled=null;confirmation?.remove();confirmation=null;overlay?.remove();overlay=null;workEvents=null;workReleasedDeliveryIds=new Set();workIds=[];workEdits=[];workEstimates=[];workSplitOrigins=[];workReviewedOrigins=new Set();workPlan=null;workBusy=false;editorOpen=false;focusedPair=null;lastFocus?.focus?.();
    }
    function reset() {
      // A new plan must not inherit a pending response or an accepted choice
      // from the discarded one. Closing alone intentionally keeps selections.
      resetVersion++;requestVersion++;close();
      committedDeliveryApprovals=new Map();workDeliveryApprovals=new Map();committedIds=[];committedEstimates=[];committedEdits=[];committedSplitOrigins=[];committedExplicit=false;
      committedRoutes=new Map();committedReviewedOrigins=[];committedReviewScopes=new Map();
      cached=null;cachedKey='';lastError='';openedSourceKey='';initialDraftKey='';lastFocus=null;
      notify();
    }
    async function commit(snapshot,version) {
      if(!overlay||version!==modalVersion||workBusy)return;
      if(!allowed()){status('Su usuario ya no tiene permiso para aplicar estos cambios.',true);return;}
      if(sourceKey()!==openedSourceKey){status('Los eventos o el inventario cambiaron mientras editaba. Cierre y vuelva a abrir el trasiego para revisar los datos actuales. No se aplicó ningún cambio.',true);return;}
      const generation=resetVersion;
      setBusy(true);status('Validando cambios con el inventario actual antes de aplicarlos…');
      try{
        let plan=await calculate(snapshot.events,snapshot.ids,estimates(snapshot.estimates),snapshot.edits,snapshot.splitOrigins,snapshot.deliveryApprovals,snapshot.releasedDeliveryTransferIds);
        if(!overlay||version!==modalVersion)return;
        const reconciled=reconcileProposals(plan,snapshot.ids,snapshot.edits,workPlan?.candidates);
        if(reconciled.missingSelection){workPlan=plan;workIds=reconciled.ids;workEdits=reconciled.edits;throw new Error('Una ruta elegida dejó de ser viable con los datos editados. Revise los trasiegos y vuelva a calcular antes de aplicar. No se guardó ningún cambio.');}
        if(reconciled.changed){
          if(reconciled.overLimit){workPlan=plan;workEdits=reconciled.edits;workIds=reconciled.ids;throw new Error('La cantidad editada supera el nuevo máximo disponible. Redúzcala antes de continuar.');}
          snapshot.ids=reconciled.ids;snapshot.edits=reconciled.edits;
          plan=await calculate(snapshot.events,snapshot.ids,estimates(snapshot.estimates),snapshot.edits,snapshot.splitOrigins,snapshot.deliveryApprovals,snapshot.releasedDeliveryTransferIds);
        }
        if(!overlay||version!==modalVersion||!allowed())return;
        if(sourceKey()!==openedSourceKey)throw new Error('Los eventos o el inventario cambiaron durante la validación. Cierre y vuelva a abrir el trasiego. No se aplicó ningún cambio.');
        if(list(plan.invalidSelections).length){workPlan=plan;status('Cambió el plan. Revise la lista y aplique nuevamente.',true);return;}
        const patches=eventPatches(snapshot.events,plan.eventDeliveryPlans);
        if(typeof bridge.updateEventDetails!=='function'&&JSON.stringify(patches)!==JSON.stringify(eventPatches(currentEvents())))throw new Error('No se pudieron aplicar los horarios. Actualice la página y vuelva a revisar el plan.');
        const updated=bridge.updateEventDetails?.(patches);
        if(updated===false)throw new Error('No se pudieron guardar los cambios del evento. Su selección anterior se conserva.');
        if(updated&&typeof updated.then==='function')throw new Error('La actualización del evento debe aplicarse de forma inmediata. Recargue la página.');
        committedDeliveryApprovals=new Map(snapshot.deliveryApprovals);committedIds=plan.selectedTransfers.map(route=>route.id);committedEstimates=copy(snapshot.estimates);committedEdits=copy(snapshot.edits);committedSplitOrigins=[...snapshot.splitOrigins];committedExplicit=true;cached=null;cachedKey='';
        const acceptedRouteIds=new Set([...committedIds,...committedEdits.map(edit=>edit.id)]);
        committedRoutes=new Map([...list(plan.candidates),...list(plan.selectedTransfers)].filter(route=>acceptedRouteIds.has(route.id)).map(route=>[route.id,{id:route.id,fromEventId:route.fromEventId,toEventId:route.toEventId}]));
        committedReviewedOrigins=[...snapshot.reviewedOrigins];
        const eventsById=new Map(snapshot.events.map(event=>[event.id,event]));
        // Include related charts that were present but not yet eligible for a
        // bundle. Recovering their schedule reopens the comparison; unrelated
        // charts and later independent batches do not reset the decision.
        committedReviewScopes=new Map(committedReviewedOrigins.map(id=>[id,{origin:reviewEventKey(eventsById.get(id)),
          destinations:snapshot.events.filter(event=>event.id!==id&&(sharesReviewedEquipment(eventsById.get(id),event)||list(plan.routeBundles).some(bundle=>bundle.fromEventId===id&&bundle.toEventId===event.id)))
            .map(destination=>({id:destination.id,key:reviewEventKey(destination)}))}]));
        close();await refresh({force:true});if(generation===resetVersion)options.onStatus?.('Cambios aplicados al plan. Renta y compra usan esta selección; las cargas adicionales siguen siendo recomendaciones. No se registraron salidas físicas.');
      }catch(error){if(overlay&&version===modalVersion)status(error.message,true);}
      finally{if(overlay&&version===modalVersion){setBusy(false);renderPlan();}}
    }
    async function addSafeComplement(toEventId,expectedFromEventId='',expectedPhase='') {
      if(!overlay||workBusy||confirmation)return;
      const version=modalVersion;
      if(sourceKey()!==openedSourceKey){status('Los eventos o el inventario cambiaron. Cierre y vuelva a abrir el trasiego.',true);return;}
      // Recompute before presenting exact quantities. This action adds only a
      // server-validated residual; the ordinary pair chooser may change an
      // origin's destination and is intentionally not used for a complement.
      if(!await recalculate(false)||!overlay||version!==modalVersion)return;
      if(!allowed()||sourceKey()!==openedSourceKey){workPlan=null;renderPlan();status('Los eventos, el inventario o sus permisos cambiaron. Cierre y vuelva a abrir el trasiego.',true);return;}
      const completion=list(briefView()?.cards).find(card=>card.toEventId===toEventId)?.destinationCompletion;
      const choices=list(completion?.complementOptions);
      const displayed=expectedFromEventId?choices.find(option=>option.fromEventId===expectedFromEventId&&(!expectedPhase||(option.deliveryPhase||'setup')===expectedPhase)):choices[0];
      if(!displayed){status('El evento elegido ya no tiene un complemento disponible. Revise el faltante actualizado; se conserva la selección anterior.',true);return;}
      if(displayed?.requiresTimeVerification){
        const sourceCard=list(briefView()?.cards).find(card=>card.fromEventId===displayed.fromEventId&&card.toEventId===toEventId&&(card.deliveryPhase||'setup')===(displayed.deliveryPhase||'setup'));
        if(!sourceCard){status('La propuesta cambió. Revise el complemento actualizado.',true);return;}
        return verifyVisibleRecommendations([sourceCard],false,false,()=>addSafeComplement(toEventId,displayed.fromEventId,displayed.deliveryPhase||'setup'));
      }
      const proposal=list(workPlan?.safeComplementOptions??workPlan?.safeComplementRecommendations).find(entry=>entry.toEventId===toEventId&&entry.validated===true&&entry.fromEventId===displayed.fromEventId&&(entry.deliveryPhase||'setup')===(displayed.deliveryPhase||'setup'));
      if(!proposal||!list(proposal.items).length){status('Ya no hay un complemento disponible que conserve los demás trasiegos. El saldo se mantiene pendiente.',true);return;}
      const snapshot=copy(proposal),before={ids:[...workIds],edits:copy(workEdits),splitOrigins:[...workSplitOrigins],released:[...workReleasedDeliveryIds],approvals:[...workDeliveryApprovals],selected:copy(workPlan.selectedTransfers)},fingerprint=draftKey();
      const source=workEvents.find(event=>event.id===snapshot.fromEventId),target=workEvents.find(event=>event.id===toEventId);
      const label=event=>[event?.name,event?.place].filter(Boolean).join(' · ')||'Evento';
      const amounts=snapshot.items.map(item=>`${item.quantity} × ${item.description}`).join('; ');
      const split=list(snapshot.requiredSplitAuthorizations).length?' Este origen enviará equipo a más de un destino; confirma esta división sin retirar las cantidades ya asignadas.':'';
      const message=`Desde ${label(source)} (${dateLabelForModal(localTime(source?.startAt).slice(0,10))}) hacia ${label(target)}: ${amounts}. ${snapshot.deliveryPhase==='event'?`Confirma que estas cantidades pueden llegar después del montaje y antes del inicio del evento (${localTime(snapshot.deliveryNeededAt).replace('T',' ')}). El equipo ya instalado sigue ocupado.`:`Entrega antes de ${localTime(snapshot.deliveryNeededAt).replace('T',' ')}.`}${split} Los demás trasiegos se conservan. Al aceptar, el equipo de este complemento queda asignado al destino y no se ofrece a otros eventos.`;
      const restore=async message=>{
        if(!overlay||version!==modalVersion)return;
        workIds=before.ids;workEdits=before.edits;workSplitOrigins=before.splitOrigins;workReleasedDeliveryIds=new Set(before.released);workDeliveryApprovals=new Map(before.approvals);
        await recalculate(false);if(overlay&&version===modalVersion)status(message,true);
      };
      confirmAction('Agregar complemento al trasiego',message,async()=>{
        if(!overlay||version!==modalVersion)return;
        if(sourceKey()!==openedSourceKey||draftKey()!==fingerprint){status('El plan cambió. Vuelva a revisar el complemento antes de aceptarlo.',true);return;}
        workIds=[...new Set(list(snapshot.selectedTransferIds))];workEdits=copy(list(snapshot.transferEdits));
        workSplitOrigins=[...new Set([...workSplitOrigins,...list(snapshot.requiredSplitAuthorizations)])];
        for(const item of snapshot.items){
          workReleasedDeliveryIds.delete(item.transferId);
          if(snapshot.deliveryPhase==='event')workDeliveryApprovals.set(item.transferId,Number(item.totalQuantity??item.quantity));
        }
        renderPlan();
        if(!await recalculate(false))return restore('No se pudo validar todo el complemento. Se conserva la selección anterior.');
        if(!overlay||version!==modalVersion)return;
        if(!allowed()||sourceKey()!==openedSourceKey){
          workIds=before.ids;workEdits=before.edits;workSplitOrigins=before.splitOrigins;workReleasedDeliveryIds=new Set(before.released);workDeliveryApprovals=new Map(before.approvals);
          workPlan=null;renderPlan();status('Los eventos, el inventario o sus permisos cambiaron durante el cálculo. Cierre y vuelva a abrir el trasiego.',true);return;
        }
        const selected=new Map(list(workPlan.selectedTransfers).map(route=>[route.id,Number(route.quantity)]));
        const increased=new Map(snapshot.items.map(item=>[item.transferId,Number(item.totalQuantity??item.quantity)]));
        if(before.selected.some(route=>selected.get(route.id)!==(increased.get(route.id)??Number(route.quantity)))||snapshot.items.some(item=>selected.get(item.transferId)!==Number(item.totalQuantity??item.quantity)))return restore('El complemento alteraría cantidades ya asignadas. Se conserva la selección anterior.');
        workReviewedOrigins.add(snapshot.fromEventId);renderPlan();
        status('Complemento seleccionado y equipo apartado en el borrador. Guarde y aplique para actualizar el resumen.');
      },()=>status('Complemento cancelado. Se conserva la selección anterior.'));
    }
    async function selectVisibleRecommendations(cards,replaceOrigins=false) {
      // The short report may show a conditional match before its directed
      // travel time is reviewed. Only the displayed pairs may become a choice;
      // a percentage is never itself an inventory or rental credit.
      const version=modalVersion,before={ids:[...workIds],edits:copy(workEdits),splitOrigins:[...workSplitOrigins],released:[...workReleasedDeliveryIds]};
      if(replaceOrigins){const origins=new Set(cards.map(card=>card.fromEventId)),remove=new Set(list(workPlan?.candidates).filter(route=>origins.has(route.fromEventId)&&!cards.some(card=>card.fromEventId===route.fromEventId&&card.toEventId===route.toEventId)).map(route=>route.id));remove.forEach(id=>workReleasedDeliveryIds.add(id));workIds=workIds.filter(id=>!remove.has(id));workSplitOrigins=workSplitOrigins.filter(id=>!origins.has(id));}
      const restore=async message=>{if(!overlay||version!==modalVersion)return false;workIds=before.ids;workEdits=before.edits;workSplitOrigins=before.splitOrigins;workReleasedDeliveryIds=new Set(before.released);await recalculate(false);if(overlay&&version===modalVersion)status(message,true);return false;};
      if(!await recalculate(false))return replaceOrigins?restore('No se pudo cambiar el destino. Se conserva su selección anterior.'):false;
      if(!overlay||version!==modalVersion)return false;
      const pair=(from,to)=>JSON.stringify([from,to]),selectedPairs=new Set(cards.map(card=>pair(card.fromEventId,card.toEventId))),remaining=new Map();
      for(const row of list(workPlan.rows))for(const card of cards){
        const id=JSON.stringify([card.toEventId,row.warehouseInventoryId]);
        if(!remaining.has(id))remaining.set(id,Math.max(0,Number(row.eventQuantities?.[card.toEventId])||0));
      }
      // Replacing a pair replaces its old quantity. Every other accepted
      // arrival, including confirmed agenda transfers, already occupies the
      // destination demand and cannot be promised again by another origin.
      const arrivals=[...list(workPlan.selectedTransfers).filter(route=>!selectedPairs.has(pair(route.fromEventId,route.toEventId))),...list(workPlan.actualTransfers)];
      for(const route of arrivals)for(const item of Array.isArray(route.items)?route.items:[route]){
        if(route.status==='cancelled')continue;
        const id=JSON.stringify([route.toEventId,item.warehouseInventoryId]);
        if(remaining.has(id))remaining.set(id,Math.max(0,remaining.get(id)-(Number(item.quantity)||0)));
      }
      const chosen=[];
      for(const card of cards){
        const bundle=list(workPlan.routeBundles).find(entry=>entry.fromEventId===card.fromEventId&&entry.toEventId===card.toEventId&&entry.status==='ready');
        if(!bundle)return restore('La ruta propuesta todavía no es viable. Revise sus horarios y minutos de traslado en Editar trasiego. No se aplicó ningún cambio.');
        const shown=new Map(list(card.usedItems).map(item=>[item.warehouseInventoryId,Number(item.quantity)]));
        const routes=list(workPlan.candidates).filter(route=>route.fromEventId===card.fromEventId&&route.toEventId===card.toEventId&&!route.requiresManualReview&&editFor(route)?.quantity!==0);
        const additions=[];
        for(const route of routes){
          const edited=editFor(route)?.quantity;
          const id=JSON.stringify([route.toEventId,route.warehouseInventoryId]),pending=remaining.get(id)||0;
          if(edited!==undefined&&Number(edited)>pending+1e-9)return restore(`La cantidad editada de ${route.description} supera el saldo pendiente (${pending}) de este destino. Revise esa cantidad; se conserva su selección anterior.`);
          const amount=Math.min(Number(route.maxQuantity??route.quantity),shown.get(route.warehouseInventoryId)||0,edited===undefined?Infinity:Number(edited),pending);
          if(amount>0){additions.push({route,quantity:amount});remaining.set(id,Math.max(0,pending-amount));}
        }
        if(!additions.length)return restore('No hay unidades propias disponibles para aplicar la ruta propuesta. Revise las existencias y las demás reservas. No se aplicó ningún cambio.');
        chosen.push(...additions);
      }
      const acceptChosen=async()=>{
      for(const {route,quantity} of chosen){
        workReleasedDeliveryIds.delete(route.id);
        const before=editFor(route);
        workIds=[...new Set([...workIds,route.id])];
        workEdits=workEdits.filter(edit=>edit.id!==route.id);
        // Pin the visible quantity even when it equals the candidate maximum:
        // a later analysis must not replace it with another default allocation.
        workEdits.push({id:route.id,quantity,note:before?.note||''});
        workReviewedOrigins.add(route.fromEventId);
      }
      renderPlan();
      if(!await recalculate(false))return replaceOrigins?restore('El inventario actual no permite cambiar el destino. Se conserva su selección anterior.'):false;
      if(!overlay||version!==modalVersion)return false;
      const acceptedQuantities=new Map(list(workPlan.selectedTransfers).map(route=>[route.id,Number(route.quantity)]));
      if(chosen.some(({route,quantity})=>acceptedQuantities.get(route.id)!==quantity)||!cards.every(card=>list(workPlan.selectedTransfers).some(route=>route.fromEventId===card.fromEventId&&route.toEventId===card.toEventId))){
        return restore('El inventario actual no permite aplicar toda la propuesta. Revise el trasiego antes de continuar. No se guardó ningún cambio.');
      }
      status('Trasiego seleccionado en el borrador. Guarde y aplique para actualizar el resumen.');return true;
      };
      if(!confirmDelivery(chosen.map(({route,quantity})=>({...route,confirmationQuantity:quantity})),acceptChosen,()=>restore('Entrega posterior cancelada. Se conserva su selección anterior.')))return false;
      return acceptChosen();
    }
    function verifyVisibleRecommendations(cards,applyAfter=true,replaceOrigins=false,afterVerification=null) {
      if(!overlay||confirmation)return;
      const version=modalVersion,targets=cards.filter(card=>card.needsVerification),pairs=targets.map(card=>{
        const bundle=list(workPlan.routeBundles).find(entry=>entry.fromEventId===card.fromEventId&&entry.toEventId===card.toEventId);
        const route=bundle?.timing||list(workPlan.routePairs).find(entry=>entry.fromPlace===bundle?.fromPlace&&entry.toPlace===bundle?.toPlace)||{};
        const manual=estimates(workEstimates).find(entry=>pairKey(entry)===pairKey(bundle||{}));
        return {card,fromPlace:bundle?.fromPlace||'',toPlace:bundle?.toPlace||'',...route,...manual};
      });
      confirmation=doc.createElement('div');confirmation.className='equipment-draft-confirm-overlay';
      confirmation.innerHTML=`<section class="equipment-draft-confirm" role="alertdialog" aria-modal="true" aria-labelledby="equipmentDraftVerifyTitle"><button type="button" data-draft-confirm-close aria-label="Cerrar verificación sin aplicar">×</button><h3 id="equipmentDraftVerifyTitle">Verificar traslado antes de aplicar</h3><p>Revise estos minutos estimados. Al aceptarlos se comprobarán el horario de llegada y las existencias para los eventos indicados.</p><div class="equipment-draft-verify-routes">${pairs.map((pair,index)=>`<fieldset><legend>${esc(pair.card.fromLabel)} → ${esc(pair.card.toLabel)}</legend><label>Traslado (min)<input type="number" min="0" step="1" data-draft-verify-travel="${index}" value="${esc(pair.travelMinutes??'')}"></label><label>Desmontaje / preparación (min)<input type="number" min="0" step="1" data-draft-verify-handling="${index}" value="${esc(pair.handlingMinutes??'')}"></label><label>Distancia vial (km, opcional)<input type="number" min="0" step="any" data-draft-verify-distance="${index}" value="${esc(pair.distanceKm??'')}"></label></fieldset>`).join('')}</div><p class="is-error" role="status" data-draft-verify-status></p><div><button type="button" data-draft-confirm-cancel>Cancelar</button><button type="button" data-draft-verify-accept>Verificar y continuar</button></div></section>`;
      overlay.querySelector('.equipment-draft-dialog').inert=true;overlay.append(confirmation);
      const activeConfirmation=confirmation,isCurrent=()=>!!overlay&&version===modalVersion&&confirmation===activeConfirmation;
      confirmation.querySelectorAll('[data-draft-confirm-cancel],[data-draft-confirm-close]').forEach(button=>button.addEventListener('click',()=>{if(isCurrent())dismissConfirmation();}));
      confirmation.querySelector('[data-draft-verify-accept]').addEventListener('click',async()=>{
        if(!isCurrent())return;
        try{
          if(!allowed()||sourceKey()!==openedSourceKey)throw new Error('Los eventos, el inventario o sus permisos cambiaron. Cierre y vuelva a abrir el trasiego. No se aplicó ningún cambio.');
          const next=pairs.map((pair,index)=>{
            const travel=activeConfirmation.querySelector(`[data-draft-verify-travel="${index}"]`).value,handling=activeConfirmation.querySelector(`[data-draft-verify-handling="${index}"]`).value,distance=activeConfirmation.querySelector(`[data-draft-verify-distance="${index}"]`).value;
            if([travel,handling].some(value=>value===''||!Number.isSafeInteger(Number(value))||Number(value)<0))throw new Error('Indique minutos enteros, incluyendo 0 cuando corresponda.');
            if(distance!==''&&(!Number.isFinite(Number(distance))||Number(distance)<0))throw new Error('Indique una distancia válida o deje ese campo vacío.');
            return {fromPlace:pair.fromPlace,toPlace:pair.toPlace,travelMinutes:Number(travel),handlingMinutes:Number(handling),...(distance===''?{}:{distanceKm:Number(distance)})};
          });
          dismissConfirmation();workEstimates=mergeEstimates(workEstimates,next);
          if(typeof afterVerification==='function'){
            if(!await recalculate(false))return;
            if(!overlay||version!==modalVersion)return;
            if(!allowed()||sourceKey()!==openedSourceKey){workPlan=null;renderPlan();status('Los eventos o el inventario cambiaron. Cierre y vuelva a abrir el trasiego.',true);return;}
            return afterVerification();
          }
          if(await selectVisibleRecommendations(cards,replaceOrigins)){if(applyAfter)apply(true);else status('Trasiego verificado y seleccionado en el borrador. Guarde y aplique para actualizar el resumen.');}
        }catch(error){if(isCurrent())activeConfirmation.querySelector('[data-draft-verify-status]').textContent=error.message;else if(overlay&&version===modalVersion)status(error.message,true);}
      });
      confirmation.querySelector('[data-draft-verify-travel]')?.focus?.();
    }
    async function apply(verified=false) {
      if(workBusy||confirmation||!workPlan||list(workPlan.invalidSelections).length)return;
      try {readEvents();readTransferEdits();readEstimateChanges();}catch(error){status(error.message,true);return;}
      if(!verified){
        const cards=list(briefView()?.cards).filter(card=>['verify','recommended'].includes(card.status)&&card.recommended!==false&&!workReviewedOrigins.has(card.fromEventId));
        if(!workIds.length&&cards.some(card=>card.needsVerification&&!card.requiresDeliveryConfirmation))return verifyVisibleRecommendations(cards.filter(card=>!card.requiresDeliveryConfirmation));
        const ready=cards.filter(card=>!card.needsVerification&&!card.requiresDeliveryConfirmation);
        if(ready.length&&!await selectVisibleRecommendations(ready))return;
      }
      const version=modalVersion,snapshot={events:copy(workEvents),ids:[...workIds],estimates:copy(workEstimates),edits:copy(workEdits),splitOrigins:[...workSplitOrigins],reviewedOrigins:[...workReviewedOrigins],deliveryApprovals:new Map(workDeliveryApprovals),releasedDeliveryTransferIds:[...workReleasedDeliveryIds]};
      if(draftKey()===initialDraftKey)return commit(snapshot,version);
      const removing=!snapshot.ids.length&&committedIds.length;
      confirmAction('Hiciste cambios. ¿Estás seguro de que deseas continuar?',removing?'Se quitarán los trasiegos seleccionados del plan y se actualizará la renta. No se cambiarán salidas físicas.':'Se guardará y aplicará el trasiego seleccionado al resumen de equipo, incluidos los eventos de origen y destino. El servidor comprobará el inventario antes de actualizar la renta. No se registrará una salida física.',()=>commit(snapshot,version));
    }
    async function show() {
      if(overlay)return;
      if(!allowed()){options.onStatus?.('Su usuario no tiene permiso para generar reportes de equipo.');return;}
      workEvents=currentEvents();if(!workEvents.length){options.onStatus?.('Cargue al menos un evento con equipo.');return;}
      workReleasedDeliveryIds=new Set();workDeliveryApprovals=new Map(committedDeliveryApprovals);workIds=[...committedIds];workEstimates=copy(committedEstimates);workEdits=copy(committedEdits);workSplitOrigins=[...committedSplitOrigins];openedSourceKey=sourceKey();lastFocus=doc.activeElement;
      workReviewedOrigins=new Set(reviewedOriginsFor(workEvents));initialDraftKey=draftKey();
      overlay=doc.createElement('div');overlay.className='equipment-draft-overlay';overlay.innerHTML=`<section role="dialog" aria-modal="true" aria-labelledby="equipmentDraftTransferTitle" class="equipment-draft-dialog"><header><div><h2 id="equipmentDraftTransferTitle">Generar trasiego</h2></div><button type="button" data-draft-close aria-label="Cerrar sin aplicar">×</button></header><div class="equipment-draft-body"><p class="equipment-draft-event-count" data-draft-totals></p><div data-draft-routes></div><button type="button" data-draft-toggle-editor aria-expanded="false" aria-controls="equipmentDraftTransferEditor">Editar trasiego</button><div id="equipmentDraftTransferEditor" data-draft-editor hidden></div></div><footer><p role="status" aria-live="polite" data-draft-status></p><div><button type="button" data-draft-close>Cancelar</button><button type="button" data-draft-apply disabled>Guardar y aplicar trasiego</button></div></footer></section>`;
      doc.body.append(overlay);
      overlay.querySelectorAll('[data-draft-close]').forEach(button=>button.addEventListener('click',close));
      overlay.querySelector('[data-draft-apply]').addEventListener('click',()=>apply());
      overlay.querySelector('[data-draft-toggle-editor]').addEventListener('click',toggleEditor);
      overlay.addEventListener('keydown',event=>{
        if(event.key==='Escape'){event.preventDefault();if(confirmation)dismissConfirmation();else close();return;}
        if(event.key==='Tab'){
          const container=confirmation||overlay,focusable=[...container.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a,summary,[tabindex="0"]')].filter(element=>element.getClientRects().length);
          const first=focusable[0],last=focusable.at(-1);if(event.shiftKey&&doc.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&doc.activeElement===last){event.preventDefault();first?.focus();}
        }
      });
      overlay.querySelector('[data-draft-close]').focus?.();await recalculate(!committedExplicit);
    }
    const dateLabelForModal=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')?value.split('-').reverse().join('/'):'Fecha pendiente';
    return {show,close,reset,refresh,result,requestOptions,error:()=>lastError,selection:()=>({selectedTransferIds:[...committedIds],transferEdits:copy(committedEdits),routeEstimates:copy(committedEstimates),splitAuthorizedOrigins:[...committedSplitOrigins],deliveryAuthorizedTransferIds:committedIds.filter(id=>committedDeliveryApprovals.has(id))}),isOpen:()=>!!overlay};
  }
  return {create,mergeEstimates,localTime,eventPatches,validateDeliveryPlan,recommendedIds,recommendedEdits,originDestinations};
});
