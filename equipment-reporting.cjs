"use strict";

// Read-only report generation. This module never opens an event store or writes
// to the warehouse: its only inputs are selected current events and the active
// warehouse snapshot supplied by the authenticated server endpoint.
const { calculateEquipmentAvailability, normalizeEvent, localTime, eventReservationStartAt, resolveEquipmentPurchasedLine, effectiveEquipmentProcurementChoice } = require("./equipment-event-store.cjs");
const EquipmentIdentity = require("./equipment-identity.js");
const EquipmentDocumentAudit = require("./equipment-document-audit.js");
const EquipmentHandoffs = require("./equipment-handoffs.js");
const EquipmentTransferPresentation = require("./equipment-transfer-presentation.js");

const DISCLAIMER = "PROVISIONAL · Sin reservas ni movimientos de inventario. Solo se aplican los horarios indicados y los trasiegos propios seleccionados que siguen siendo válidos. Los consumibles se cuentan por evento y el consumo ya registrado no se solicita otra vez. Los pendientes no constituyen órdenes de compra o renta.";
const TRANSFER_DISCLAIMER = "PLAN PROVISIONAL DE TRASIEGO · Sin reservas ni movimientos de inventario. Incluye únicamente los trasiegos propios seleccionados y válidos y las decisiones vigentes de la agenda. La renta usa esta misma selección. Revise los horarios y los tiempos de transporte antes de ejecutar el traslado.";
const MAX_CELL_TEXT = 30000;
const ORIGIN_COMPARISON_HEADERS = ["Destino operativo", "Día requerido", "Origen comparado", "Día del evento de origen", "Liberación real del origen", "Coincidencia del origen", "Cobertura del destino", "Prioridad", "Aporte útil comparado por referencia", "Motivo y revisión"];
function invalid(message) { return Object.assign(new Error(message), { statusCode: 400 }); }
function text(value) { return String(value ?? ""); }
function html(value) { return text(value).replace(/[&<>\"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character])); }
function finite(value) { const number = Number(value); return Number.isFinite(number) ? number : 0; }
function list(value) { return Array.isArray(value) ? value : []; }
function eventScheduleLabel(event, field, pending = "Pendiente") {
  if (field === "setupAt" && event.setupApplies === false) return event.setupAt
    ? `No aplica; dato de montaje por revisar: ${text(event.setupAt)}` : "No aplica";
  if (event[field]) return text(event[field]);
  const prefix = { setupAt: "setup", startAt: "start", endAt: "end", equipmentInAt: "equipmentIn" }[field];
  const date = text(event[`${prefix}Date`] || (field === "startAt" ? event.date : ""));
  const time = text(event[`${prefix}Time`]);
  if (date && time) return `${date} · ${time} (por confirmar)`;
  if (date) return `${date} · hora pendiente`;
  if (time) return `Fecha pendiente · ${time}`;
  return pending;
}
function summaryHeaderMetadata(model) {
  return new Map(EquipmentTransferPresentation.summaryHeaders(model).map(header => [header.eventId, header]));
}
function summaryEventHeader(event, metadata) {
  return [event.date || "Sin fecha", event.place || event.name || event.id, metadata?.setupLabel,
    ...list(metadata?.transfers).map(transfer => transfer.displayLabel || transfer.label)].filter(Boolean).join("\n");
}
function originalCellValue(cell) {
  if (Object.hasOwn(cell, "value")) return cell.value;
  if (Object.hasOwn(cell, "literal")) return cell.literal;
  if (cell.effectiveValue) return cell.effectiveValue.numberValue ?? cell.effectiveValue.stringValue ?? cell.effectiveValue.boolValue ?? "";
  return cell.formattedValue ?? cell.text ?? "";
}
function primitive(value) {
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") return value;
  return value === null || value === undefined ? "" : JSON.stringify(value);
}
function displayTimestamp(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return text(value);
  return new Intl.DateTimeFormat("es-GT", { timeZone: "America/Guatemala", dateStyle: "short", timeStyle: "short" }).format(date) + " (Guatemala)";
}
function displayOperationalTimestamp(value, dateOnly = false) {
  const at = localTime(dateOnly ? `${text(value).slice(0, 10)}T12:00` : value);
  if (!Number.isFinite(at)) return value ? "Fecha por revisar" : "Pendiente";
  return new Intl.DateTimeFormat("es-GT", { timeZone: "America/Guatemala", day: "numeric", month: "long", year: "numeric",
    ...(dateOnly ? {} : { hour: "numeric", minute: "2-digit", hour12: true }) }).format(new Date(at));
}
function chunks(value) {
  const source = text(value); const result = [];
  // Keep UTF-16 surrogate pairs together, so rejoining the JSON is lossless.
  for (let start = 0; start < source.length;) {
    let end = Math.min(source.length, start + MAX_CELL_TEXT);
    if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end -= 1;
    result.push(source.slice(start, end)); start = end;
  }
  return result.length ? result : [""];
}
function losslessJson(value) {
  // ASCII JSON also avoids splitting an astral character inside the XLSX XML
  // writer's own internal stream buffers. JSON.parse restores every code unit.
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}
function sourceCellsForEvent(event) {
  const output = [], seen = new Set();
  function visit(node, path = "event") {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((entry, index) => visit(entry, `${path}[${index}]`)); return; }
    for (const [name, value] of Object.entries(node)) {
      if (["sourceCells", "cells"].includes(name) && Array.isArray(value)) {
        value.forEach((cell, index) => {
          if (!cell || typeof cell !== "object") return;
          const ref = text(cell.ref || cell.sourceRef || cell.address || cell.a1 || `${path}.${name}[${index}]`);
          const original = originalCellValue(cell);
          const key = JSON.stringify([cell.sheet || cell.sheetName || event.sourceSheet || "", ref, original]);
          if (!seen.has(key)) { seen.add(key); output.push({ eventId: event.id, event: event.place || event.name || event.id,
            sheet: cell.sheet || cell.sheetName || event.sourceSheet || "", ref, value: original, cell }); }
        });
      } else if (name !== "inventory" && name !== "warehouseInventory") visit(value, `${path}.${name}`);
    }
  }
  visit(event); return output;
}
function sourceRefs(line, section) {
  const refs = [...list(line.sourceRefs), ...list(line.sourceCells).map(cell => cell.ref || cell.address),
    ...list(line.cells).map(cell => cell.ref || cell.address)];
  const sourceRow = list(section.rows).find(row => row.sourceItemIndex === line.sourceItemIndex);
  refs.push(...list(sourceRow?.sourceRefs), ...list(sourceRow?.cells).map(cell => cell.ref || cell.address));
  return [...new Set(refs.filter(Boolean))].join("; ");
}
function warningRefs(message) {
  const refs = [message?.sourceRefs, message?.refs].flatMap(value => typeof value === "string" ? [value] : list(value));
  return [...new Set(refs.filter(Boolean))];
}
function sourceDocuments(event) {
  const documents = [], seen = new Set();
  function visit(document, reference = false) {
    if (!document || typeof document !== "object" || seen.has(document)) return;
    seen.add(document); documents.push({ document, reference });
    for (const entry of [...list(document.referenceTables), ...list(document.sourceImport?.referenceTables)]) visit(entry, true);
  }
  visit(event); return documents;
}
function sourceWarningRows(event) {
  const unique = new Map();
  for (const { document, reference } of sourceDocuments(event)) {
    const source = document.sourceImport || {};
    const eventIds = new Set([event.id, event.sourceImport?.sourceEventId, document.id, source.sourceEventId].filter(Boolean));
    const messages = [...list(document.warnings), ...list(document.issues), ...list(source.warnings),
      ...list(source.sourceIssues), ...list(source.sourceWarnings), ...list(source.acceptedWarnings)];
    for (const message of messages) {
      // A reference copy has no separate event schedule or location to finish.
      if (reference && ["pending_times", "missing_date", "missing_place"].includes(message?.code)) continue;
      if (list(message?.eventIds).length && !message.eventIds.some(id => eventIds.has(id))) continue;
      const reason = typeof message === "string" ? message : message?.message || message?.reason || message?.description || message?.code || (message && JSON.stringify(message)) || "";
      if (!reason) continue;
      const key = message?.code === "pending_times" ? "pending_times" : reason;
      const refs = warningRefs(message);
      if (unique.has(key)) {
        const row = unique.get(key); row.refs = [...new Set([...row.refs, ...refs])];
        continue;
      }
      unique.set(key, { kind: "FUENTE", eventId: event.id, event: event.place || event.name || event.id,
        description: typeof message === "object" ? message.description || message.code || "Aviso del archivo" : "Aviso del archivo",
        quantity: ["number", "string"].includes(typeof message?.quantity) ? message.quantity : null, reason, refs });
    }
  }
  return [...unique.values()].map(({ refs, ...row }) => ({ ...row,
    reason: event.sourceImport?.warningsAccepted ? `Aviso del archivo aceptado al cargar: ${row.reason}` : row.reason,
    sourceRefs: refs.join("; ") }));
}
function unresolvedSourceRow(event, row, reference = false) {
  const literal = text(row.description) || list(row.cells || row.sourceCells).map(cell => text(originalCellValue(cell))).join(" | ");
  return { kind: "FUENTE", eventId: event.id, event: event.place || event.name || event.id,
    description: reference ? "Fila de referencia sin interpretar" : "Fila del archivo sin interpretar", quantity: row.quantity ?? null,
    reason: `Revise la fila original: ${literal}. Su cantidad no se convirtió en cero ni se incluyó en la demanda de equipo.`,
    sourceRefs: [...new Set([...warningRefs(row), ...list(row.cells || row.sourceCells).map(cell => cell.ref || cell.address)].filter(Boolean))].join("; ") };
}
function warehouseRows(inventory) {
  const state = inventory?.state || inventory || {};
  const changes = { salida: ["out", 1], ingreso_evento: ["out", -1], consumo: ["consumed", 1], taller: ["workshop", 1], danado: ["workshop", 1], devolucion_taller: ["workshop", -1], renta: ["rented", 1], devolucion_renta: ["rented", -1], perdido: ["lost", 1], recuperado: ["lost", -1] };
  return list(state.items).filter(item => item && !item.archived).map(item => {
    const buckets = { out: 0, consumed: 0, workshop: 0, rented: 0, lost: 0 };
    for (const movement of list(state.movements)) {
      if (String(movement.itemId) !== String(item.id) || movement.sourceUnmatched || movement.procurementChoice) continue;
      const change = changes[movement.type];
      if (change) buckets[change[0]] += change[1] * Math.max(0, finite(movement.quantity));
    }
    for (const name of Object.keys(buckets)) buckets[name] = Math.max(0, buckets[name]);
    return { id: String(item.id), name: item.name || "", category: item.category || "", itemType: EquipmentIdentity.itemType(item),
      registered: Math.max(0, finite(item.quantity)), ...buckets,
      available: Math.max(0, finite(item.quantity) - Object.values(buckets).reduce((sum, value) => sum + value, 0)), original: item };
  });
}

// Other current server reservations are context, never extra imported events
// or a source catalog. Until they are included in the reviewed plan, do not
// claim that their simultaneously reserved physical references are free.
function outsideReservationConflicts(events, details, inventory, storedEvents) {
  const included = new Set(events.map(event => event.id));
  const byId = new Map((inventory.state || inventory).items.filter(item => item && !item.archived).map(item => [String(item.id), item]));
  const inventoryResolver = EquipmentIdentity.createResolver([...byId.values()]);
  const window = event => {
    const start = localTime(eventReservationStartAt(event));
    const returned = localTime(event.equipmentInAt);
    const preparation = Math.max(120, Number(event.preparationMinutes) || 120) * 60000;
    const end = Number.isFinite(returned) ? returned + preparation : NaN;
    return Number.isFinite(start) && Number.isFinite(end) && end < start ? { start: NaN, end: NaN } : { start, end };
  };
  const overlaps = (left, right) => !(Number.isFinite(left.end) && Number.isFinite(right.start) && left.end <= right.start
    || Number.isFinite(right.end) && Number.isFinite(left.start) && right.end <= left.start);
  const selectedByReference = new Map();
  for (const detail of details) {
    if (!detail.resolvedInventoryId || !(detail.quantity > 0)) continue;
    if (!selectedByReference.has(detail.resolvedInventoryId)) selectedByReference.set(detail.resolvedInventoryId, new Set());
    selectedByReference.get(detail.resolvedInventoryId).add(detail.eventId);
  }
  const result = [];
  for (const outside of list(storedEvents)) {
    if (!outside || outside.status !== "confirmed" || included.has(outside.id)) continue;
    const quantities = new Map();
    for (const section of list(outside.sections)) for (const raw of list(section.items)) {
      const line = Array.isArray(raw) ? { quantity: raw[0], description: raw[1] } : raw;
      if (!line || !(Number(line.quantity) > 0) || !Number.isFinite(Number(line.quantity))) continue;
      const purchased = resolveEquipmentPurchasedLine(outside, line, inventory);
      const identity = purchased !== line ? { item: byId.get(String(purchased.warehouseInventoryId)) } : inventoryResolver.resolve(line);
      if (effectiveEquipmentProcurementChoice(purchased, inventory, identity)) continue;
      const resolved = identity.item;
      if (!resolved || !selectedByReference.has(String(resolved.id))) continue;
      const id = String(resolved.id);
      quantities.set(id, (quantities.get(id) || 0) + Number(line.quantity));
    }
    for (const [id, quantity] of quantities) {
      const selectedEventIds = [...selectedByReference.get(id)].filter(eventId => overlaps(window(events.find(event => event.id === eventId)), window(outside)));
      if (!selectedEventIds.length) continue;
      result.push({ warehouseInventoryId: id, description: byId.get(id).name || id, eventId: outside.id,
        eventName: outside.name || outside.place || outside.id, place: outside.place || "", quantity, selectedEventIds,
        setupAt: eventReservationStartAt(outside), equipmentInAt: outside.equipmentInAt || "", source: "current-server-agenda",
        reason: "Hay reservas vigentes fuera de este plan; incluya/revise esos eventos antes de cerrar disponibilidad." });
    }
  }
  return result;
}

function createEquipmentReportModel(payload, inventory, options = {}) {
  if (!payload || !Array.isArray(payload.events) || !payload.events.length) throw invalid("Cargue al menos un evento para descargar el reporte.");
  if (!inventory || !Array.isArray((inventory.state || inventory).items)) throw invalid("No se pudo consultar el inventario activo de Contabilidad de Equipo.");
  if (payload.transferReportView !== undefined && !["unused", "used"].includes(payload.transferReportView)) throw invalid("La vista del reporte de trasiego no es válida.");
  const transferReportView = payload.transferReportView || "";
  let transferReportPair;
  if (payload.transferReportPair !== undefined) {
    const pair = payload.transferReportPair;
    if (!pair || typeof pair !== "object" || Array.isArray(pair)
      || [pair.fromEventId, pair.toEventId].some(id => typeof id !== "string" || !id.trim() || id.length > 240)
      || pair.fromEventId.trim() === pair.toEventId.trim()) throw invalid("El trasiego solicitado para el reporte no es válido.");
    if(pair.deliveryPhase!==undefined&&!['setup','event'].includes(pair.deliveryPhase))throw invalid("La fase del trasiego solicitado no es válida.");
    transferReportPair = { fromEventId: pair.fromEventId.trim(), toEventId: pair.toEventId.trim(),...(pair.deliveryPhase?{deliveryPhase:pair.deliveryPhase}:{}) };
  }
  for (const field of ["from", "to"]) {
    if (payload[field] && (typeof payload[field] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(payload[field]) || !Number.isFinite(localTime(`${payload[field]}T00:00`)))) throw invalid("El período del reporte no es válido.");
  }
  if (payload.from && payload.to && payload.from > payload.to) throw invalid("El inicio del período debe ser anterior o igual a su finalización.");
  const originalEvents = JSON.parse(JSON.stringify(payload.events));
  const identifiers = new Set();
  const events = payload.events.map((event, index) => {
    const id = text(event?.id || `reporte-evento-${index + 1}`).trim();
    if (identifiers.has(id)) throw invalid("Hay identificadores de evento repetidos. Actualice los cuadros antes de descargar.");
    identifiers.add(id);
    // Provisional exports must also be possible while correcting a schedule.
    // Validate lines and IDs independently; retain the literal dates in the
    // report, but never feed them into a reuse/transfer calculation here.
    const validated = normalizeEvent(id, { ...event, setupAt: "", startAt: "", endAt: "", teardownAt: "", equipmentInAt: "", equipmentOutAt: "" });
    for (const name of ["setupAt", "startAt", "endAt", "teardownAt", "equipmentInAt", "equipmentOutAt"]) {
      if (Object.hasOwn(event, name)) validated[name] = event[name]; else delete validated[name];
    }
    // Validation must not turn an unsaved draft into a confirmed reservation.
    validated.status = event.status || "draft";
    return validated;
  }).filter(event => event.status !== "cancelled");
  if (!events.length) throw invalid("No hay eventos activos para descargar.");
  if (transferReportPair && [transferReportPair.fromEventId, transferReportPair.toEventId].some(id => !events.some(event => event.id === id))) {
    throw invalid("El trasiego solicitado ya no pertenece a los eventos actuales. Vuelva a calcular el plan.");
  }
  require("./equipment-draft-logistics.js").assertUniquePlanEvents(events);
  // UI review, HTML, PDF and Excel use the same calculation. Only IDs are
  // accepted from the browser with optional quantity/note edits. Their upper
  // bounds, identity and stock are recalculated against the server warehouse.
  // Actual agenda decisions are server-only.
  const stocks = warehouseRows(inventory), byId = new Map(stocks.map(item => [item.id, item]));
  const inventoryResolver = EquipmentIdentity.createResolver((inventory.state || inventory).items);
  const pending = [], details = [], sourceCells = [], preservedRows = [];
  const metadataNames = { setupAt: "Fecha y hora de montaje", startAt: "Fecha y hora de inicio", endAt: "Fecha y hora de finalización", equipmentInAt: "Regreso a bodega" };
  for (const event of events) {
    pending.push(...sourceWarningRows(event));
    pending.push(...EquipmentDocumentAudit.audit(event));
    const applicableTimes = Object.entries(metadataNames).filter(([field]) => field !== "setupAt" || event.setupApplies !== false);
    for (const [field, label] of applicableTimes) if (!event[field] || !Number.isFinite(localTime(event[field]))) pending.push({ kind: "HORARIO", eventId: event.id, event: event.place || event.name || event.id,
      description: label, quantity: null, reason: event[field] ? "Corrija esta fecha u hora. Su valor literal se conserva; no se usa para reducir renta." : "Pendiente: no se presupone ningún trasiego o retorno.", sourceRefs: "" });
    if (event.setupApplies === false && event.setupAt) pending.push({ kind: "HORARIO", eventId: event.id, event: event.place || event.name || event.id,
      description: metadataNames.setupAt, quantity: null, reason: "El evento indica que no aplica montaje y conserva un dato de montaje. Confirme cuál corresponde antes de reservar; ambos valores se muestran en el reporte.", sourceRefs: "" });
    const suppliedTimes = applicableTimes.map(([field]) => localTime(event[field])).filter(Number.isFinite);
    if (suppliedTimes.some((time, index) => index > 0 && time < suppliedTimes[index - 1])) pending.push({ kind: "HORARIO", eventId: event.id, event: event.place || event.name || event.id,
      description: "Orden de fechas y horas", quantity: null, reason: "Revise el orden: montaje, inicio, finalización y regreso a bodega. El reporte conserva los valores originales y no supone reutilización.", sourceRefs: "" });
    if (!text(event.place).trim()) pending.push({ kind: "UBICACIÓN", eventId: event.id, event: event.name || event.id, description: "Ubicación del evento", quantity: null, reason: "Indique el lugar para evaluar logística.", sourceRefs: "" });
    sourceCells.push(...sourceCellsForEvent(event));
    list(event.sections).forEach((section, sectionIndex) => {
      list(section.items).forEach((raw, itemIndex) => {
        const line = Array.isArray(raw) ? { quantity: raw[0], description: raw[1] } : raw;
        const purchasedLine = resolveEquipmentPurchasedLine(event, line, inventory);
        const resolved = purchasedLine !== line
          ? { item: (inventory.state || inventory).items.find(item => !item.archived && String(item.id) === String(purchasedLine.warehouseInventoryId)) }
          : inventoryResolver.resolve(line);
        const effectiveChoice = effectiveEquipmentProcurementChoice(purchasedLine, inventory, resolved);
        details.push({ eventId: event.id, event: event.place || event.name || event.id, date: event.date || "", sectionIndex, itemIndex,
          category: line.inventoryCategory || line.category || section.title || "", quantity: Number(line.quantity), description: line.description,
          warehouseInventoryId: line.warehouseInventoryId || "", resolvedInventoryId: !effectiveChoice && resolved.item ? String(resolved.item.id) : "", notes: list(line.notes).join("\n") || line.notes || line.observations || "",
          sourceRefs: sourceRefs({ ...line, sourceItemIndex: line.sourceItemIndex ?? itemIndex }, section), original: line });
      });
      list(section.rows).forEach((row, rowIndex) => {
        preservedRows.push({ eventId: event.id, event: event.place || event.name || event.id, sectionIndex,
          section: section.title || "", rowIndex, type: row.type || row.kind || "", quantity: row.quantity ?? "", description: row.description ?? "",
          notes: list(row.notes).join("\n") || row.notes || "", refs: [...list(row.sourceRefs), ...list(row.cells).map(cell => cell.ref || cell.address)].filter(Boolean).join("; "), original: row });
        if ((row.type || row.kind) === "unresolved") pending.push(unresolvedSourceRow(event, row));
      });
      if (section.notes?.length) preservedRows.push({ eventId: event.id, event: event.place || event.name || event.id, sectionIndex, section: section.title || "", rowIndex: "", type: "notes", quantity: "", description: "Notas de la sección", notes: list(section.notes).join("\n"), refs: "", original: section.notes });
    });
    for (const { document, reference } of sourceDocuments(event)) {
      if (!reference) continue;
      list(document.sections).forEach((section, sectionIndex) => list(section.rows).forEach((row, rowIndex) => {
        preservedRows.push({ eventId: event.id, event: event.place || event.name || event.id, sectionIndex,
          section: `Referencia del archivo · ${section.title || document.sourceSheet || ""}`, rowIndex, type: row.type || row.kind || "", quantity: row.quantity ?? "", description: row.description ?? "",
          notes: list(row.notes).join("\n") || row.notes || "", refs: [...list(row.sourceRefs), ...list(row.cells).map(cell => cell.ref || cell.address)].filter(Boolean).join("; "), original: row });
        if ((row.type || row.kind) === "unresolved") pending.push(unresolvedSourceRow(event, row, true));
      }));
    }
    for (const row of list(event.nonEquipmentRows)) preservedRows.push({ eventId: event.id, event: event.place || event.name || event.id, sectionIndex: "", section: "Fuente del evento", rowIndex: row.row ?? "", type: row.type || "fuente", quantity: row.quantity ?? "", description: row.description || "", notes: list(row.notes).join("\n") || "", refs: list(row.sourceCells).map(cell => cell.ref || cell.address).filter(Boolean).join("; "), original: row });
  }
  const physicalHistory = planningPerformedHandoffs({ events, stocks, details }, inventory);
  // A document pointer posted by a draft is not ownership proof. In particular,
  // another event's consumption must not fulfill this event's demand. Custody
  // proofs retain their original root movement, so check the verified holder
  // before rejecting a legitimately received reusable unit.
  let verifiedCustody;
  const invalidDocumentEvents = new Set();
  for (const event of events) {
    if (!event.warehouseDispatchId) continue;
    const itemIds = new Set(details.filter(line => line.eventId === event.id && line.quantity > 0).map(line => line.resolvedInventoryId).filter(Boolean));
    const claimed = list((inventory.state || inventory).movements).filter(movement => !movement.sourceUnmatched && !movement.procurementChoice
      && ["salida", "ingreso_evento", "consumo"].includes(movement.type) && finite(movement.quantity) > 0
      && text(movement.sourceDocumentId) === event.warehouseDispatchId && itemIds.has(text(movement.itemId)));
    for (const movement of claimed) {
      if (text(movement.sourceEventId) === event.id) continue;
      const canonicalOwner = !text(movement.sourceEventId) && list(options.storedEvents).some(stored => stored.id === event.id && stored.warehouseDispatchId === event.warehouseDispatchId);
      if (canonicalOwner) continue;
      let receivedByThisEvent = false;
      if (movement.type !== "consumo" && list((inventory.state || inventory).equipmentHandoffs).length) {
        try { verifiedCustody ||= EquipmentHandoffs.getCustodyRecords(inventory.state || inventory); }
        catch (_) { verifiedCustody = []; }
        receivedByThisEvent = verifiedCustody.some(record => record.handoffId && record.holderEventId === event.id
          && record.holderDocumentId === event.warehouseDispatchId && text(record.rootMovement.itemId) === text(movement.itemId)
          && record.rootMovementId === text(movement.type === "salida" ? movement.id : movement.relatedMovementId));
      }
      if (!receivedByThisEvent) {
        invalidDocumentEvents.add(event.id);
        physicalHistory.reasons.set(text(movement.itemId), "La salida de bodega indicada pertenece a otro evento o no tiene un propietario verificable. Revise su vínculo antes de descontar consumo o acreditar equipo propio; no se usó ese crédito para cerrar la renta o compra.");
      }
    }
  }
  // A receipt is physical evidence even if its original planned route was
  // later cancelled. Count that quantity once, not again as an agenda decision.
  const actualReceipts = list((inventory.state || inventory).equipmentHandoffs);
  const agendaTransfers = list(options.transfers).map(transfer => ({ ...transfer, items: list(transfer.items).map(item => {
    const delivered = actualReceipts.filter(receipt => receipt.transferId === transfer.id && receipt.itemId === item.warehouseInventoryId
      && receipt.fromEventId === transfer.fromEventId && receipt.toEventId === transfer.toEventId).reduce((sum, receipt) => sum + finite(receipt.quantity), 0);
    return { ...item, quantity: Math.max(0, finite(item.quantity) - delivered) };
  }).filter(item => item.quantity > 0) })).filter(transfer => transfer.items.length);
  const calculationEvents = events.map(event => invalidDocumentEvents.has(event.id) ? { ...event, warehouseDispatchId: "" } : event);
  const externalReservationConflicts = outsideReservationConflicts(events, details, inventory, options.storedEvents);
  const inventoryBlocks = new Map(physicalHistory.reasons);
  for (const conflict of externalReservationConflicts) {
    const reason = `${conflict.reason} Reserva: ${conflict.eventName}${conflict.place && conflict.place !== conflict.eventName ? ` (${conflict.place})` : ""}.`;
    inventoryBlocks.set(conflict.warehouseInventoryId, [inventoryBlocks.get(conflict.warehouseInventoryId), reason].filter(Boolean).join(" "));
  }
  const draftLogistics = require("./equipment-draft-logistics.js").analyze(calculationEvents, inventory, {
    selectedTransferIds: payload.selectedTransferIds === undefined ? [] : payload.selectedTransferIds,
    transferEdits: payload.transferEdits, splitAuthorizedOrigins: payload.splitAuthorizedOrigins, deliveryAuthorizedTransferIds: payload.deliveryAuthorizedTransferIds, releasedDeliveryTransferIds: payload.releasedDeliveryTransferIds,
    expectedSnapshotId: payload.expectedSnapshotId, routeEstimates: payload.routeEstimates,
    transfers: [...agendaTransfers, ...physicalHistory.transfers],
    inventoryBlockReasons: [...inventoryBlocks].map(([warehouseInventoryId, reason]) => ({ warehouseInventoryId, reason })),
    globalInventoryBlockReason: physicalHistory.globalReason,
    ...(options.now === undefined ? {} : { now: options.now })
  });
  // Preserve the submitted pointer for review; only its unverified credit was
  // removed from the calculation copy above.
  draftLogistics.events = JSON.parse(JSON.stringify(events));
  draftLogistics.externalReservationConflicts = externalReservationConflicts;
  // A discarded suggestion is a display decision only. It never changes
  // candidate validation, stock, selected transfers, rental or purchasing.
  if (payload.reviewedOriginEventIds !== undefined) {
    const reviewed = payload.reviewedOriginEventIds;
    if (!Array.isArray(reviewed) || reviewed.length > 10000
      || reviewed.some(id => typeof id !== "string" || !id.trim() || id.length > 240)) {
      throw invalid("Los eventos revisados del trasiego no son válidos.");
    }
    const activeIds = new Set(events.map(event => event.id));
    draftLogistics.reviewedOriginEventIds = [...new Set(reviewed.filter(id => activeIds.has(id)))];
  }
  for (const selection of list(draftLogistics.invalidSelections)) pending.push({ kind: "TRASIEGO", eventId: selection.eventId || "", event: selection.event || "",
    description: selection.id || selection.transferId || "Selección de trasiego por revisar", quantity: null,
    reason: selection.reason || selection.message || "El trasiego seleccionado ya no es válido. No se utilizó para reducir la renta.", sourceRefs: selection.sourceRefs || "" });
  const rows = draftLogistics.rows.map(row => {
    const stock = byId.get(row.warehouseInventoryId), explicit = row.procurementChoice;
    const demand = Number(row.demand ?? row.quantity);
    const pendingIdentity = demand > 0 && Boolean(row.pendingIdentification || (!stock && !["rent", "purchase"].includes(explicit)));
    const pendingClassification = demand > 0 && Boolean(row.pendingClassification);
    const available = stock ? stock.available : null;
    // Diagnostic only: unresolved classification must never create an order.
    const potential = stock ? Math.max(0, demand - available) : null;
    const action = demand === 0 ? "SIN USO (0)" : pendingIdentity ? "IDENTIFICAR EQUIPO" : pendingClassification ? "REVISAR CLASIFICACIÓN" : row.purchase > 0 ? "COMPRA" : row.rental > 0 ? "RENTA" : row.shortage === null ? "POR REVISAR" : "CUBIERTO";
    const shortage = demand === 0 ? 0 : pendingIdentity || pendingClassification ? null : row.shortage;
    const matchingDetails = details.filter(line => stock ? line.resolvedInventoryId === stock.id : line.description === row.description && line.category === row.category);
    const refs = matchingDetails.map(line => line.sourceRefs).filter(Boolean);
    const result = { ...row, demand, available, shortage, potential, action, pendingIdentification: pendingIdentity, pendingClassification, sourceRefs: [...new Set(refs)].join("; "),
      originalDescriptions: [...new Set(matchingDetails.map(line => line.description))].join("\n") || row.description };
    if (pendingIdentity || pendingClassification) pending.push({ kind: pendingIdentity ? "IDENTIDAD" : "CLASIFICACIÓN", eventId: "", event: list(row.events).map(event => event.place || event.name || event.eventId).join("; "), description: row.description,
      quantity: demand, reason: pendingIdentity ? "No hay una referencia física inequívoca. Existencia y faltante quedan pendientes; no se supone existencia cero." : list(row.classificationWarnings).map(warning => warning.message || warning).join(" ") || "Revise la clasificación en Contabilidad antes de emitir una orden.", sourceRefs: result.sourceRefs });
    return result;
  }).sort((a, b) => text(a.category).localeCompare(text(b.category), "es") || text(a.description).localeCompare(text(b.description), "es"));
  for (const item of list(draftLogistics.pending)) {
    const row = rows.find(entry => entry.id === item.rowId);
    if (!row || row.pendingIdentification || row.pendingClassification) continue;
    pending.push({ kind: "PLAN", eventId: "", event: list(row.events).map(event => event.place || event.name || event.eventId).join("; "),
      description: row.description, quantity: row.demand, reason: list(item.reasons).join(" ") || item.reason || "Revise los datos del plan antes de cerrar este pedido.", sourceRefs: row.sourceRefs });
  }
  return { provisional: true, disclaimer: DISCLAIMER, createdAt: options.createdAt || new Date().toISOString(), from: payload.from || "", to: payload.to || "", transferReportView, transferReportPair,
    inventorySavedAt: inventory.savedAt || "", events, rows, stocks, details, sourceCells, preservedRows, pending, externalReservationConflicts,
    rental: rows.filter(row => row.action === "RENTA" && row.shortage > 0), purchase: rows.filter(row => row.action === "COMPRA" && row.shortage > 0),
    counts: { events: events.length, equipmentRows: details.length, zeroQuantityRows: details.filter(row => row.quantity === 0).length, sourceCells: sourceCells.length, references: rows.length },
    originalEvents, originalInventory: inventory, transfers: list(draftLogistics.selectedTransfers), draftLogistics, physicalHistory, productionMutations: 0 };
}

function createEquipmentTransferReportModel(payload, inventory, options = {}) {
  const model = createEquipmentReportModel(payload, inventory, options);
  return transferReportFromBase(model);
}

function transferReportFromBase(model) {
  const draft = model.draftLogistics;
  const eventsById = new Map(model.events.map(event => [event.id, event]));
  const eventSummary = event => ({ id: event.id, client: event.client || event.name || "", name: event.name || "", place: event.place || "", date: event.date || "", type: event.type || "",
    setupApplies: event.setupApplies, mapUrl: event.mapUrl || "", setupAt: event.setupAt || "", startAt: event.startAt || "", endAt: event.endAt || "", teardownAt: event.teardownAt || "", equipmentInAt: event.equipmentInAt || "" });
  const routes = [];
  const proposed = list(draft.selectedTransfers);
  const receiptIds = new Set(list(model.physicalHistory?.performed).map(receipt => receipt.id));
  const actual = list(draft.actualTransfers).filter(transfer => !receiptIds.has(transfer.id)).flatMap(transfer => list(transfer.items).map(item => ({ ...transfer, ...item, agendaDecision: true })));
  for (const route of [...proposed, ...actual]) {
    const from = eventsById.get(route.fromEventId), to = eventsById.get(route.toEventId);
    const row = model.rows.find(entry => entry.warehouseInventoryId === route.warehouseInventoryId && entry.itemType !== "consumible" && !entry.external);
    if (!from || !to || !row || row.pending || !(route.quantity > 0)) continue;
    const refs = model.details.filter(line => [from.id, to.id].includes(line.eventId) && line.resolvedInventoryId === row.warehouseInventoryId).map(line => line.sourceRefs).filter(Boolean);
    routes.push({ ...route, source: "warehouse", description: row.description, category: row.category || "Sin categoría", warehouseInventoryId: row.warehouseInventoryId,
      departureAt: route.departureAt || from.endAt, setupAt: route.deliveryNeededAt || route.setupAt || eventReservationStartAt(to), from: eventSummary(from), to: eventSummary(to),
      sourceRefs: [...new Set(refs)].join("; "), provisional: true, requiresConfirmation: !route.agendaDecision });
  }
  const order = (a, b) => text(a.departureAt).localeCompare(text(b.departureAt)) || text(a.fromEventId).localeCompare(text(b.fromEventId))
    || text(a.toEventId).localeCompare(text(b.toEventId)) || text(a.category).localeCompare(text(b.category), "es") || text(a.description).localeCompare(text(b.description), "es");
  routes.sort(order);
  const excluded = model.events.filter(event => planningEventIssue(event) || !text(event.place).trim()).map(event => ({ eventId: event.id,
    event: event.place || event.name || event.id, reason: planningEventIssue(event) || "Falta la ubicación del evento." }));
  const warnings = [...new Set(list(draft.warnings))];
  if (excluded.length) warnings.push("Los eventos con datos de logística pendientes se conservan en el detalle, pero no participan en las propuestas de trasiego.");
  if (!routes.length) warnings.push("No hay trasiegos propios seleccionados y válidos. Abra el listado de Generar trasiego y marque únicamente las rutas que realizará.");
  return { ...model, reportMode: "transfer", disclaimer: TRANSFER_DISCLAIMER, transferRoutes: routes, rentalTransferRoutes: [],
    transferExcludedEvents: excluded, transferWarnings: [...new Set(warnings)], logistics: { routePairs: draft.routePairs, warnings: draft.warnings, routePolicy: draft.routePolicy, operationalCalendar: draft.operationalCalendar },
    transferPlanningEventIds: model.events.filter(event => !excluded.some(entry => entry.eventId === event.id)).map(event => event.id), productionMutations: 0 };
}

function planningEventIssue(event) {
  const values = [eventReservationStartAt(event), event.startAt, event.endAt, event.equipmentInAt];
  const times = values.map(localTime);
  if (event.setupApplies === false && text(event.setupAt)) return "El montaje indica que no aplica y conserva una fecha de montaje.";
  if (times.some(time => !Number.isFinite(time))) return "Faltan fechas u horas válidas de montaje o salida, inicio, finalización o regreso a bodega.";
  if (times.some((time, index) => index && time < times[index - 1])) return "Las fechas de montaje, inicio, finalización y regreso a bodega se contradicen.";
  return "";
}

function planningPerformedHandoffs(base, inventory) {
  const state = inventory.state || inventory, receipts = state.equipmentHandoffs;
  const transfers = [], performed = [], reasons = new Map();
  if (receipts === undefined || Array.isArray(receipts) && !receipts.length) return { transfers, performed, reasons, globalReason: "" };
  let custody;
  try { custody = EquipmentHandoffs.getCustodyRecords(state); }
  catch (_) { return { transfers, performed, reasons, globalReason: "Revise el historial de trasiegos y devoluciones. No se calcularon cantidades que podrían contar dos veces el mismo equipo." }; }
  const events = new Map(base.events.map(event => [event.id, event]));
  const stock = new Map(base.stocks.map(item => [item.id, item]));
  const byItem = new Map();
  for (const receipt of receipts) {
    const itemId = text(receipt.itemId);
    if (!byItem.has(itemId)) byItem.set(itemId, []);
    byItem.get(itemId).push(receipt);
  }
  for (const [itemId, itemReceipts] of byItem) {
    const touched = new Set(itemReceipts.flatMap(receipt => [text(receipt.fromEventId), text(receipt.toEventId)]));
    const rowStock = stock.get(itemId);
    let reason = "";
    if (!rowStock || rowStock.itemType === "consumible") reason = "El historial de traslado no corresponde a un equipo reutilizable vigente. Revise su identificación y tipo.";
    else if (itemReceipts.some(receipt => !events.has(text(receipt.fromEventId)) || !events.has(text(receipt.toEventId)))) reason = "Falta un evento del historial de trasiego en esta selección. Incluya todos los eventos vinculados antes de cerrar sus cantidades.";
    else if (itemReceipts.some(receipt => {
      const from = events.get(text(receipt.fromEventId)), to = events.get(text(receipt.toEventId));
      return from.warehouseDispatchId && from.warehouseDispatchId !== text(receipt.fromDocumentId)
        || to.warehouseDispatchId && to.warehouseDispatchId !== text(receipt.toDocumentId);
    })) reason = "Un cuadro del reporte no coincide con la salida o recepción real del trasiego. Revise sus documentos de bodega.";
    else if (base.details.some(line => line.quantity > 0 && line.resolvedInventoryId === itemId && !touched.has(line.eventId))) reason = "Este equipo combina trasiegos ya realizados y otros eventos. Revise sus devoluciones reales antes de asignarlo de nuevo; no se supone que las unidades ya regresaron.";
    else {
      const held = custody.filter(record => text(record.rootMovement.itemId) === itemId).reduce((sum, record) => sum + record.remainingQuantity, 0);
      const physicalPool = Math.max(0, rowStock.registered - rowStock.consumed - rowStock.workshop - rowStock.rented - rowStock.lost);
      if (held > physicalPool) reason = "Los movimientos físicos exceden las existencias vigentes. Revise el historial antes de calcular otra renta o salida.";
    }
    if (reason) { reasons.set(itemId, reason); continue; }
    for (const receipt of itemReceipts) {
      // Zero minutes here is evidence of an ALREADY performed handoff, never
      // a new travel estimate. The allocation engine treats it as a fixed arc.
      transfers.push({ id: receipt.id, status: "confirmed", fromEventId: receipt.fromEventId, toEventId: receipt.toEventId,
        items: [{ warehouseInventoryId: itemId, quantity: Number(receipt.quantity) }], travelMinutes: 0, handlingMinutes: 0 });
      performed.push({ id: receipt.id, itemId, description: rowStock.name, category: rowStock.category, quantity: Number(receipt.quantity),
        from: events.get(text(receipt.fromEventId)), to: events.get(text(receipt.toEventId)), alreadyPerformed: true });
    }
  }
  return { transfers, performed, reasons, globalReason: "" };
}

function createEquipmentPlanningReportModel(payload, inventory, options = {}) {
  const base = createEquipmentReportModel(payload, inventory, options);
  const transfer = transferReportFromBase(base);
  const eventById = new Map(base.events.map(event => [event.id, event]));
  const physicalHistory = base.physicalHistory;
  const scenarioRows = base.rows.map(row => {
    const consumable = row.itemType === "consumible", empty = row.demand === 0;
    const equipmentPurchase = !consumable && (row.procurementChoice === "purchase" || row.preferredPurchase);
    const alreadyPerformed = !physicalHistory.globalReason && !physicalHistory.reasons.has(row.warehouseInventoryId)
      && physicalHistory.performed.some(receipt => receipt.itemId === row.warehouseInventoryId);
    const relatedEvents = list(row.events).map(entry => eventById.get(entry.eventId)).filter(Boolean);
    const routes = transfer.transferRoutes.filter(route => route.warehouseInventoryId === row.warehouseInventoryId);
    const reasons = [...list(row.reasons)];
    if (equipmentPurchase) reasons.push("Este equipo tiene una decisión de compra; no se convirtió en una renta ni en un consumible.");
    if (alreadyPerformed) reasons.push("Estas unidades ya fueron trasladadas físicamente; no se simula deshacer su entrega ni otra salida de bodega.");
    const pending = !empty && Boolean(row.pending || row.shortage === null);
    return { ...row, ownedCapacity: row.capacity, equipmentPurchase, events: relatedEvents,
      requiredWithoutTransfer: consumable ? row.remainingConsumption : alreadyPerformed ? null : row.baselineRequired,
      rentWithoutTransfer: consumable || equipmentPurchase || row.hardBlocked || alreadyPerformed ? null : Math.max(0, row.baselineRequired - row.capacity),
      requiredWithTransfer: row.required, rentWithTransfer: consumable || equipmentPurchase ? null : row.rental,
      purchaseQuantity: consumable ? row.purchase : null,
      withoutTransferAlreadyPerformed: alreadyPerformed, pending, pendingWithoutTransfer: pending, pendingWithTransfer: pending,
      reason: [...new Set(reasons)].join(" "), routes, rentalRoutes: [], requiresRentalSupplierConfirmation: false, requiresTimeConfirmation: false };
  });
  const physicalSummary = scenarioRows.filter(row => row.itemType !== "consumible" && !row.equipmentPurchase).map(row => ({
    id: row.id, warehouseInventoryId: row.warehouseInventoryId, category: row.category, description: row.description,
    totalRequested: row.demand, uniquePhysicalNeeded: row.required,
    ownUnitsPlanned: row.required === null || row.capacity === null ? null : Math.min(row.required, row.capacity),
    rentalUnitsNeeded: row.rental, transferMovements: row.required === null ? null : row.routes.reduce((sum, route) => sum + Number(route.quantity), 0),
    rentalTransferMovements: row.required === null ? null : 0, pending: row.pending, reason: row.reason, eventQuantities: { ...row.eventQuantities }
  }));
  return { ...base, reportMode: "planning", disclaimer: DISCLAIMER,
    scenarioRows, physicalSummary, performedHandoffs: physicalHistory.performed.filter(receipt => !physicalHistory.reasons.has(receipt.itemId) && !physicalHistory.globalReason),
    rentalComparison: scenarioRows.filter(row => row.itemType !== "consumible" && !row.equipmentPurchase),
    consumablePurchases: scenarioRows.filter(row => row.itemType === "consumible"), otherEquipmentPurchases: scenarioRows.filter(row => row.equipmentPurchase),
    transferRoutes: transfer.transferRoutes, rentalTransferRoutes: [], scenarioWarnings: [...new Set([...transfer.transferWarnings, ...scenarioRows.flatMap(row => row.reason ? [row.reason] : [])])],
    scenarioExcludedEvents: transfer.transferExcludedEvents, logistics: transfer.logistics, productionMutations: 0 };
}

function addTableSheet(workbook, name, headers, values, options = {}) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 4, xSplit: options.freezeColumns || 0 }], pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  sheet.getCell(1, 1).value = name.toLocaleUpperCase("es-GT") + " · PROVISIONAL";
  sheet.getCell(1, 1).font = { name: "Arial", size: 16, bold: true, color: { argb: "FF12233D" } };
  sheet.mergeCells(1, 1, 1, Math.max(2, headers.length));
  sheet.getCell(2, 1).value = DISCLAIMER; sheet.mergeCells(2, 1, 2, Math.max(2, headers.length));
  sheet.getCell(2, 1).font = { name: "Arial", size: 10, color: { argb: "FF7A4A00" } }; sheet.getCell(2, 1).alignment = { wrapText: true, vertical: "top" }; sheet.getRow(2).height = 34;
  sheet.getRow(4).values = headers;
  sheet.getRow(4).font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(4).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF12233D" } }; sheet.getRow(4).height = 28;
  for (const valuesRow of values) {
    const row = sheet.addRow(valuesRow.map(value => {
      if (value === undefined || value === null) return "";
      if (typeof value === "string" && value.length > 32700) return chunks(value)[0] + "\n[Continúa: texto íntegro conservado en Datos completos, dividido en partes numeradas.]";
      return value;
    }));
    row.font = { name: "Arial", size: 10 }; row.alignment = { vertical: "top", wrapText: true };
    row.eachCell(cell => { cell.border = { bottom: { style: "hair", color: { argb: "FFDCE2EA" } } }; if (typeof cell.value === "number" || cell.value?.formula) { cell.numFmt = "0.##"; cell.alignment = { horizontal: "right", vertical: "top", wrapText: true }; } });
    if (row.number % 2) row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4F7FB" } };
  }
  headers.forEach((header, index) => { sheet.getColumn(index + 1).width = options.widths?.[index] || (/descrip|observ|motivo|nota|fuente|original|JSON/i.test(header) ? 42 : /evento|categor/i.test(header) ? 27 : 18); });
  sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: Math.max(4, sheet.rowCount), column: headers.length } };
  sheet.headerFooter.oddFooter = "PROVISIONAL · Sin reservas ni movimientos de inventario | Página &P de &N";
  sheet.pageSetup.printTitlesRow = "1:4";
  return sheet;
}
function columnName(index) { let name = ""; for (; index > 0; index = Math.floor((index - 1) / 26)) name = String.fromCharCode(65 + (index - 1) % 26) + name; return name; }

async function createEquipmentMasterWorkbook(model) {
  const ExcelJS = require("exceljs"); const workbook = new ExcelJS.Workbook();
  const summaryHeaders = summaryHeaderMetadata(model);
  workbook.creator = "Live Productions · Requerimiento de Equipo"; workbook.subject = "Resumen provisional de eventos e inventario activo";
  workbook.description = model.disclaimer; workbook.created = new Date(model.createdAt); workbook.calcProperties.fullCalcOnLoad = true;
  const info = [
    ["Estado", "PROVISIONAL"], ["Criterio", model.disclaimer], ["Generado", displayTimestamp(model.createdAt)], ["Inventario activo consultado", displayTimestamp(model.inventorySavedAt)],
    ["Eventos", model.counts.events], ["Renglones de equipo", model.counts.equipmentRows], ["Renglones con cantidad cero", model.counts.zeroQuantityRows], ["Celdas fuente incluidas", model.counts.sourceCells],
    ["Referencias del resumen", model.counts.references], ["Referencias para renta provisional", model.rental.length], ["Referencias para compra provisional", model.purchase.length],
    ["Pendientes", model.pending.length], ["Reservas confirmadas por esta descarga", 0], ["Movimientos de inventario por esta descarga", 0],
    ["Fuente de inventario", "Inventario activo del servidor de Contabilidad de Equipo; no se acepta existencia enviada por el navegador."],
    ["Trasiegos seleccionados válidos", list(model.draftLogistics?.selectedTransfers).length], ["Selecciones de trasiego rechazadas", list(model.draftLogistics?.invalidSelections).length],
    ["Importante", "Los consumibles se suman por evento y se descuenta solo su consumo ya registrado. Los reutilizables respetan los horarios indicados, las decisiones vigentes y únicamente los trasiegos seleccionados y válidos. No se suman cantidades de unidades distintas en un total general."],
    ["Datos originales", "Las hojas Celdas fuente, Filas originales y Datos completos conservan la información recibida. Datos completos contiene JSON dividido en partes, sin truncar celdas largas."]
  ];
  addTableSheet(workbook, "Control", ["Concepto", "Detalle"], info, { widths: [42, 110] });
  addTableSheet(workbook, "Eventos", ["ID", "Ubicación", "Nombre", "Tipo", "Fecha", "Montaje", "Inicio", "Finalización", "Regreso a bodega", "Observaciones", "Ubicación Google Maps", "Trasiegos aplicados", "Aviso de montaje"], model.events.map(event => [event.id, event.place || "", event.name || "", event.type || "", event.date || "", eventScheduleLabel(event, "setupAt", "PENDIENTE"), eventScheduleLabel(event, "startAt", "PENDIENTE"), eventScheduleLabel(event, "endAt", "PENDIENTE"), eventScheduleLabel(event, "equipmentInAt", "PENDIENTE"), event.notes || "", event.mapUrl || "", list(summaryHeaders.get(event.id)?.transfers).map(transfer => transfer.label).join("\n"), summaryHeaders.get(event.id)?.setupNotice || ""]));
  addTableSheet(workbook, "Calendario operativo", ["Fecha operativa", "Operación", "ID del evento vinculado", "Evento", "Ubicación", "Fecha y hora", "Ocupación"], operationalCalendarRows(model));
  addTableSheet(workbook, "Comparativa de destinos", ["Origen", "Destino operativo", "Estado", "Coincidencia del cuadro de origen", "Referencias compartidas", "Unidades compartidas", "Cobertura del destino", "Explicación"], routingComparisonRows(model));
  const originsSheet = addTableSheet(workbook, "Comparativa de orígenes", ORIGIN_COMPARISON_HEADERS, originComparisonRows(model), { widths: [30, 25, 30, 25, 29, 18, 18, 35, 45, 65] });
  originsSheet.getCell(3, 1).value = "El día del evento de origen y su liberación física son datos distintos. El aporte comparado organiza prioridades; solo las unidades elegidas y validadas en Trasiegos elegidos reducen la renta. Montaje y celebración mantienen una sola demanda.";
  originsSheet.mergeCells(3, 1, 3, ORIGIN_COMPARISON_HEADERS.length);
  originsSheet.getRow(3).height = 30;
  originsSheet.getCell(3, 1).alignment = { wrapText: true, vertical: "top" };
  originsSheet.getCell(3, 1).font = { name: "Arial", size: 10, color: { argb: "FF52647A" } };
  if (equipmentChangeRows(model).length) addTableSheet(workbook, "Sustituciones aceptadas", ["Evento", "Confirmación", "Equipo original", "ID original", "Cantidad original", "Reemplazo", "ID del reemplazo", "Cantidad del reemplazo", "Motivo", "Validación"], equipmentChangeRows(model));
  const headers = ["Categoría", "Descripción del equipo", "ID físico", ...model.events.map(event => summaryEventHeader(event, summaryHeaders.get(event.id))), "Total solicitado", "Inventario disponible", "Faltante provisional", "Acción", "Observaciones", "Descripciones originales", "Celdas de origen",
    "Consumo ya registrado", "Demanda pendiente", "Unidades físicas sin trasiego", "Cubierto por trasiego seleccionado", "Retención adicional por trasiego", "Capacidad propia para estos eventos"];
  const totalColumn = 4 + model.events.length;
  const consumedColumn = totalColumn + 7, remainingColumn = consumedColumn + 1, baselineColumn = consumedColumn + 2,
    reusedColumn = consumedColumn + 3, additionalColumn = consumedColumn + 4, capacityColumn = consumedColumn + 5;
  const summarySheet = addTableSheet(workbook, "Resumen de equipo", headers, model.rows.map((row, index) => {
    const spreadsheetRow = index + 5;
    const sum = `SUM(D${spreadsheetRow}:${columnName(totalColumn - 1)}${spreadsheetRow})`;
    const total = { formula: sum, result: row.demand };
    const reference = column => `${columnName(column)}${spreadsheetRow}`;
    const shortageFormula = row.demand === 0 ? `MAX(0,${reference(totalColumn)})`
      : row.itemType === "consumible" ? `MAX(0,${reference(remainingColumn)}-${reference(capacityColumn)})`
      : `MAX(0,${reference(baselineColumn)}-${reference(reusedColumn)}+${reference(additionalColumn)}-${reference(capacityColumn)})`;
    const shortage = row.shortage === null ? "POR REVISAR" : { formula: shortageFormula, result: row.shortage };
    const delta = row.selectedTransferReduction;
    const notes = row.pendingClassification ? list(row.classificationWarnings).map(warning => warning.message || warning).join(" ")
      : row.pendingIdentification ? "No se supone existencia cero." : list(row.reasons).join(" ") || "Solo se aplican los trasiegos seleccionados y válidos.";
    return [row.category || "Sin categoría", row.description, row.warehouseInventoryId || "PENDIENTE / EXTERNO", ...model.events.map(event => finite(row.eventQuantities?.[event.id])), total, row.available === null ? "POR IDENTIFICAR" : row.available,
      shortage, row.action, notes, row.originalDescriptions, row.sourceRefs,
      row.alreadyConsumed ?? 0, row.remainingDemand ?? Math.max(0, row.demand - (row.alreadyConsumed || 0)), row.baselineRequired ?? "POR REVISAR",
      delta === null || delta === undefined ? "POR REVISAR" : Math.max(0, delta), delta === null || delta === undefined ? "POR REVISAR" : Math.max(0, -delta), row.capacity ?? "POR REVISAR"];
  }), { freezeColumns: 2 });
  summarySheet.getRow(4).height = Math.max(42, ...model.events.map(event => Math.min(180, summaryEventHeader(event, summaryHeaders.get(event.id)).split("\n").length * 28)));
  const procurementHeaders = ["Categoría", "Descripción", "ID físico", "Total solicitado", "Inventario disponible", "Cantidad provisional", "Acción", "Celdas de origen", "Consumo ya registrado", "Demanda pendiente", "Unidades físicas necesarias", "Capacidad propia para estos eventos", "Trasiegos seleccionados"];
  const procurementValues = rows => rows.map(row => [row.category || "", row.description, row.warehouseInventoryId || "EXTERNO", row.demand, row.available === null ? "NO IDENTIFICADO / EXTERNO" : row.available, row.shortage, row.action, row.sourceRefs,
    row.alreadyConsumed ?? 0, row.remainingDemand ?? row.demand, row.required, row.capacity, list(row.selectedTransferIds).join("; ")]);
  addTableSheet(workbook, "Renta provisional", procurementHeaders, procurementValues(model.rental));
  addTableSheet(workbook, "Compra provisional", procurementHeaders, procurementValues(model.purchase));
  addTableSheet(workbook, "Trasiegos elegidos", ["Sale del evento", "Va al evento", "ID físico", "Equipo", "Cantidad elegida", "Máximo comprobado", "Salida", "Llegar antes de", "Nota del trasiego"], list(model.draftLogistics?.selectedTransfers).map(route => [route.fromPlace, route.toPlace, route.warehouseInventoryId, route.description, route.quantity, route.maxQuantity ?? route.quantity, route.departureAt, route.setupAt, route.note || ""]));
  addTableSheet(workbook, "Preparar camión", ["Cargar / salir de", "Para el evento", "Acción", "Equipo", "Cantidad", "Indicación", "Criterio de cercanía"], truckManifestRows(model));
  addTableSheet(workbook, "Pendientes", ["Tipo", "Evento", "Descripción", "Cantidad solicitada", "Motivo / acción", "Celdas de origen"], model.pending.map(row => [row.kind, row.event, row.description, row.quantity ?? "", row.reason, row.sourceRefs]));
  addTableSheet(workbook, "Detalle por evento", ["Evento", "Fecha", "Categoría", "Cantidad", "Descripción original", "ID físico recibido", "Observaciones", "Celdas de origen"], model.details.map(row => [row.event, row.date, row.category, row.quantity, row.description, row.warehouseInventoryId, primitive(row.notes), row.sourceRefs]));
  addTableSheet(workbook, "Inventario consultado", ["ID físico", "Categoría", "Descripción", "Tipo registrado", "Registrado", "En eventos", "Consumido", "En taller", "En renta", "Perdido", "Disponible"], model.stocks.map(row => [row.id, row.category, row.name, row.itemType, row.registered, row.out, row.consumed, row.workshop, row.rented, row.lost, row.available]));
  addTableSheet(workbook, "Celdas fuente", ["Evento", "Hoja", "Celda original", "Valor original", "Parte", "Total de partes"], model.sourceCells.flatMap(cell => {
    const value = primitive(cell.value); const parts = typeof value === "string" ? chunks(value) : [value];
    return parts.map((part, index) => [cell.event, cell.sheet, cell.ref, part, index + 1, parts.length]);
  }));
  addTableSheet(workbook, "Filas originales", ["Evento", "Sección", "Orden de sección", "Orden de fila", "Tipo", "Cantidad", "Descripción original", "Observaciones", "Celdas de origen"], model.preservedRows.map(row => [row.event, row.section, row.sectionIndex, row.rowIndex, row.type, row.quantity, row.description, primitive(row.notes), row.refs]));
  const raw = [...model.originalEvents.map((event, index) => ({ kind: "Evento", id: event.id || model.events[index]?.id || "", data: event })),
    { kind: "Inventario activo", id: model.inventorySavedAt, data: model.originalInventory },
    { kind: "Plan validado", id: model.draftLogistics?.snapshotId || "", data: model.draftLogistics }];
  addTableSheet(workbook, "Datos completos", ["Tipo", "ID / versión", "Parte", "Total de partes", "JSON original · unir partes en orden"], raw.flatMap(entry => { const parts = chunks(losslessJson(entry.data)); return parts.map((part, index) => [entry.kind, entry.id, index + 1, parts.length, part]); }), { widths: [20, 32, 12, 18, 120] });
  return workbook;
}

function reportTable(headers, rows, className = "") {
  const classes = [headers[0] === "Tipo" ? "pending-table" : "", className].filter(Boolean).join(" ");
  return `<table${classes ? ` class="${html(classes)}"` : ""}><thead><tr>${headers.map(value => `<th>${html(value)}</th>`).join("")}</tr></thead><tbody>${rows.length ? rows.map(row => `<tr>${row.map((value, index) => `<td${typeof value === "number" ? ' class="number"' : ""}>${html(value)}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${headers.length}">No hay referencias en esta sección.</td></tr>`}</tbody></table>`;
}
function truckManifestRows(model) {
  const selectedRoutes = list(model.draftLogistics?.selectedTransfers);
  const selectedOrigins = new Set(selectedRoutes.map(route => route.fromEventId));
  const reviewedOrigins = new Set(list(model.draftLogistics?.reviewedOriginEventIds));
  return list(model.draftLogistics?.routeBundles).filter(bundle => selectedOrigins.has(bundle.fromEventId)
    ? selectedRoutes.some(route => route.fromEventId === bundle.fromEventId && route.toEventId === bundle.toEventId)
    : !reviewedOrigins.has(bundle.fromEventId) && bundle.recommended).flatMap(bundle => {
    const proximity = bundle.proximity || {};
    const label = `${proximity.distanceKm === null || proximity.distanceKm === undefined ? '' : `${Number(proximity.distanceKm).toFixed(2)} km · `}${proximity.label || 'Cercanía por revisar'}`;
    const selected = list(model.draftLogistics?.selectedTransfers).filter(route => route.fromEventId === bundle.fromEventId && route.toEventId === bundle.toEventId);
    const common = list(bundle.commonItems).filter(item => item.ownTransferQuantity > 0 || item.selectedQuantity > 0).map(item => {
      const actual = selected.find(route => route.warehouseInventoryId === item.warehouseInventoryId);
      return [bundle.fromPlace, bundle.toPlace, actual ? 'Trasiego seleccionado' : 'Propuesta de trasiego por revisar', item.description, actual?.quantity ?? item.ownTransferQuantity,
        actual ? `Mismas unidades propias del plan.${actual.note ? ` ${actual.note}` : ''}` : 'Seleccione este equipo en Generar trasiego antes de usarlo para reducir la renta.', label];
    });
    const preload = list(bundle.preloadItems).filter(item => item.quantity > 0).map(item => [bundle.fromPlace, bundle.toPlace, 'Cargar adicional desde el primer evento', item.description, item.quantity,
      `${item.reason || ''} Recomendación de preparación; no es una reserva ni una salida de inventario.`, label]);
    const missing = list(bundle.missingItems).filter(item => item.quantity > 0).map(item => [bundle.fromPlace, bundle.toPlace, 'No disponible para precargar', item.description, item.quantity,
      `${item.reason || ''} Revise las cantidades del reporte de renta o compra; esta fila no suma otro pedido.`, label]);
    return [...common, ...preload, ...missing];
  });
}
function operationalCalendarRows(model) {
  return list(model.draftLogistics?.operationalCalendar).flatMap(day => list(day.operations).map(operation => [
    displayOperationalTimestamp(day.date, true), operation.kind === "setup" ? "Montaje" : "Evento", operation.eventId, operation.name || operation.eventId,
    operation.place || "Pendiente", displayOperationalTimestamp(operation.at), "Mismo evento y mismas unidades: el montaje no duplica la demanda."
  ]));
}
function equipmentChangeRows(model) {
  return model.events.flatMap(event => list(event.planEquipmentChanges).map(change => {
    const before = Array.isArray(change.before) ? { quantity: change.before[0], description: change.before[1] } : change.before || {};
    return [event.name || event.place || event.id,
      displayOperationalTimestamp(change.confirmedAt), before.description || "", before.warehouseInventoryId || "", before.quantity ?? "",
      change.after?.description || "", change.after?.warehouseInventoryId || change.operation?.replacementInventoryId || "",
      change.after?.quantity ?? change.operation?.quantity ?? "", change.operation?.reason || change.note || "",
      change.operation?.compatibilityConfirmed === true ? "Compatibilidad declarada por el usuario; disponibilidad recalculada para este plan."
        : "Compatibilidad pendiente de verificar; no inferida por el nombre."
    ];
  }));
}
function renderEquipmentChanges(model) {
  const rows = equipmentChangeRows(model);
  return rows.length ? `<section class="equipment-change-audit"><h2>Sustituciones aceptadas en este plan</h2><p>Los datos y celdas de origen se conservan para revisar los cambios. La compatibilidad técnica se confirma expresamente; no se deduce de nombres parecidos.</p><div class="table-scroll">${reportTable(["Evento", "Confirmado", "Original", "ID original", "Cantidad", "Reemplazo", "ID reemplazo", "Cantidad", "Motivo", "Revisión"], rows)}</div></section>` : "";
}
function routingComparisonRows(model) {
  const draft = model.draftLogistics || {}, selected = list(draft.selectedTransfers);
  return list(draft.routeBundles).map(bundle => {
    const chosen = selected.some(route => route.fromEventId === bundle.fromEventId && route.toEventId === bundle.toEventId);
    const ownCoverage = bundle.sourceCoverage ?? bundle.sourceReuse ?? bundle.similarity;
    const percentage = value => Number.isFinite(Number(value)) ? `${Math.round(Number(value) * 1000) / 10}%` : "Pendiente";
    const explanation = bundle.similarityExplanation || bundle.coverageExplanation || (bundle.sourceCoverage !== undefined || bundle.sourceReuse !== undefined
      ? "Porcentaje del cuadro de origen aprovechable en este destino."
      : "Coincidencia: cantidades compartidas divididas entre la unión de cantidades de ambos cuadros; no es un porcentaje fijo.");
    return [bundle.fromName || bundle.fromPlace, `${bundle.toOperation === "setup" ? "Montaje · " : ""}${bundle.toName || bundle.toPlace}`,
      chosen ? "Elegido y validado" : bundle.recommended ? "Recomendado; pendiente de selección" : bundle.status === "blocked" ? "No viable" : bundle.status === "review" ? "Pendiente de verificar" : "Alternativa",
      percentage(ownCoverage), bundle.sharedReferences ?? list(bundle.commonItems).length, bundle.sharedEquipmentQuantity ?? "Pendiente",
      percentage(bundle.destinationCoverage), [explanation, ...list(bundle.reasons)].filter(Boolean).join(" ")];
  });
}
function originComparisonRows(model) {
  const draft = model.draftLogistics || {}, events = new Map(model.events.map(event => [event.id, event]));
  const descriptions = new Map(list(model.rows).map(row => [row.warehouseInventoryId, row.description]));
  const selected = list(draft.selectedTransfers);
  const percentage = value => Number.isFinite(Number(value)) ? `${Math.round(Number(value) * 1000) / 10}%` : "Pendiente";
  return list(draft.routePolicy?.originComparisons).flatMap(group => list(group.comparisons).map(comparison => {
    const from = events.get(comparison.fromEventId) || {}, to = events.get(comparison.toEventId || group.toEventId) || {};
    const fromName = from.place || from.name || comparison.fromEventId;
    const toName = to.place || to.name || comparison.toEventId || group.toEventId;
    const setup = to.setupApplies !== false;
    const fromDate = comparison.fromDate || text(comparison.fromOperationalAt || from.startAt || from.date).slice(0, 10);
    const toDate = comparison.toDate || group.toDate || text(setup ? to.setupAt : to.startAt).slice(0, 10);
    const teardown = localTime(from.teardownAt), end = localTime(from.endAt);
    const release = comparison.fromAt || (Number.isFinite(teardown) && (!Number.isFinite(end) || teardown > end) ? from.teardownAt : from.endAt);
    const chosen = selected.some(route => route.fromEventId === comparison.fromEventId && route.toEventId === (comparison.toEventId || group.toEventId));
    const priority = chosen ? "Elegido y validado" : comparison.preferred ? "Origen prioritario recomendado"
      : Number.isInteger(comparison.priorityLayer) && comparison.priorityLayer > 0 ? "Complementario: solo el saldo útil"
        : comparison.ready === false ? "Pendiente de verificar" : "Alternativa; sin carga automática";
    const quantities = Object.entries(comparison.quantityByReference || {}).filter(([, quantity]) => Number.isFinite(Number(quantity)) && Number(quantity) >= 0)
      .map(([id, quantity]) => `${quantity} × ${descriptions.get(id) || id}`).join("; ") || "Sin cantidad automática asignada";
    const timing = comparison.timing || {};
    const reason = [comparison.reason, timing.requiresTimeConfirmation ? "Verifique viaje y preparación antes de elegir esta ruta." : "",
      timing.feasible === false ? "La liberación real no permite llegar a tiempo al destino." : ""].filter(Boolean).join(" ");
    return [`${setup ? "Montaje" : "Evento"} · ${toName}`, displayOperationalTimestamp(toDate, true), fromName,
      displayOperationalTimestamp(fromDate, true), displayOperationalTimestamp(release), percentage(comparison.sourceCoverage),
      percentage(comparison.destinationCoverage), priority, quantities, reason];
  }));
}
function renderRoutingAnalysis(model) {
  const calendar = operationalCalendarRows(model), comparisons = routingComparisonRows(model), origins = originComparisonRows(model);
  if (!calendar.length && !comparisons.length && !origins.length) return "";
  return `<section class="routing-analysis"><h2>Calendario y comparación entre días consecutivos</h2><p>Se compara cada origen con los destinos del día siguiente, incluidos sus montajes. Un montaje y su celebración pertenecen al mismo evento y no duplican equipo. Las propuestas pendientes no reducen la renta.</p>${calendar.length ? `<div class="table-scroll">${reportTable(["Día", "Operación", "ID vinculado", "Evento", "Lugar", "Hora", "Ocupación"], calendar)}</div>` : ""}${origins.length ? `<h3>Orígenes comparados para cada montaje o evento</h3><p>Se concentra primero el cuadro que cubre las referencias y cantidades de las alternativas comparables; los demás aportan solo el saldo útil. El día del evento de origen y su liberación real se muestran por separado: terminar después de medianoche no cambia el día operativo del evento. Las cantidades comparadas sirven para organizar prioridades; solo las unidades elegidas y validadas en el manifiesto reducen la renta.</p><div class="table-scroll">${reportTable(ORIGIN_COMPARISON_HEADERS, origins)}</div>` : ""}${comparisons.length ? `<h3>Destinos comparados para cada cuadro</h3><div class="table-scroll">${reportTable(["Origen", "Destino", "Decisión", "Coincidencia", "Referencias", "Unidades", "Cobertura destino", "Criterio y revisión"], comparisons)}</div>` : ""}</section>`;
}
function renderTruckManifest(model) {
  const rows = truckManifestRows(model);
  return rows.length ? `<section class="truck-manifest"><h2>Preparar el camión para el siguiente evento</h2><p>Estas sugerencias agrupan equipo compatible y comparan ubicaciones y horarios. La distancia de coordenadas es en línea recta; el tiempo de viaje debe revisarse por carretera. La carga adicional se comprueba desde la salida del primer evento y no modifica sus cuadros, reservas, renta ni compra. Confirme la carga con bodega antes de salir.</p><div class="table-scroll">${reportTable(['Cargar / salir de', 'Para el evento', 'Acción', 'Equipo', 'Cantidad', 'Indicación', 'Cercanía'], rows)}</div></section>` : '';
}
function transferReportPresentation(model) {
  const pair = model.transferReportPair;
  // Always calculate against the whole plan first. Filtering the input events
  // would erase other accepted allocations and invent available equipment.
  const presentation = EquipmentTransferPresentation.build(model, undefined, { includeAlternatives: Boolean(pair) });
  if (!pair) return presentation;
  const cards = presentation.cards.filter(card => card.fromEventId === pair.fromEventId && card.toEventId === pair.toEventId && (!pair.deliveryPhase || (card.deliveryPhase || 'setup') === pair.deliveryPhase));
  if (!cards.length) throw invalid("El trasiego solicitado ya no es una ruta válida del plan actual. Vuelva a calcularlo antes de descargar.");
  return { ...presentation, cards, pendingMessage: "", pairScoped: true };
}
function transferPhaseAndCoverageHtml(card, model) {
  const destination=list(model.events).find(event=>event.id===card.toEventId)||{};
  const deadline=card.deliveryNeededAt||(card.deliveryPhase==='event'?destination.startAt:eventReservationStartAt(destination));
  const phase=card.deliveryPhase==='event'
    ? `Complemento posterior al montaje. Entregar antes del inicio: ${displayTimestamp(deadline)}. ${card.selected&&!card.requiresDeliveryConfirmation?'Estas cantidades están autorizadas para llegar después del montaje':'Estas cantidades solo podrán llegar después del montaje si confirma la entrega parcial'}; el equipo ya instalado sigue ocupado.`
    : `Carga para ${destination.setupApplies===false?'inicio':'montaje'}. Entregar antes de ${displayTimestamp(deadline)}. El equipo queda ocupado hasta su liberación en este destino.`;
  const coverage=card.destinationCompletion;
  if(!coverage?.applicable)return `<p>${html(phase)}</p>`;
  const origins=list(coverage.contributions).filter(origin=>!model.transferReportPair||origin.fromEventId===card.fromEventId).map(origin=>`<li><strong>${html(origin.percentageLabel)}</strong> desde ${html(origin.fromLabel)} · ${html(origin.fromDayLabel)}${origin.deliveryPhase==='event'?' · complemento antes del evento':' · carga para montaje/inicio'}</li>`).join('');
  const otherContribution=model.transferReportPair?list(coverage.contributions).filter(origin=>origin.fromEventId!==card.fromEventId).reduce((sum,origin)=>sum+Number(origin.coverage??Number(origin.percentage||0)/100),0):0;
  const otherRounded=Math.round(otherContribution*1000)/10;
  const otherLabel=otherContribution>0&&otherRounded===0?'<0.1%':otherContribution<1&&otherRounded===100?'>99.9%':`${otherRounded}%`;
  const proposed=!card.selected&&card.projectedDestinationCompletion?.applicable?`<p>Si elige este tramo: cobertura ${html(card.projectedDestinationCompletion.coveredPercentageLabel)}; pendiente ${html(card.projectedDestinationCompletion.pendingPercentageLabel)}. Propuesta sin aplicar.</p>`:'';
  return `<div class="delivery-coverage"><p>${html(phase)}</p><h3>Cobertura del equipo del destino</h3>${origins?`<ul>${origins}</ul>`:'<p>Sin aporte seleccionado desde este origen.</p>'}${otherContribution?`<p>Otros trasiegos seleccionados aportan: ${html(otherLabel)}.</p>`:''}<p><strong>Cubierto: ${html(coverage.coveredPercentageLabel)} · Pendiente: ${html(coverage.pendingPercentageLabel)}</strong></p>${proposed}<p>Porcentaje por referencia y proporción de cantidad cubierta. Los consumibles se calculan por separado para compra.</p></div>`;
}
function renderEquipmentTransferReportHtml(model) {
  if (model.transferReportView === "unused") return renderEquipmentUnusedTransferReportHtml(model);
  if (model.transferReportView === "used") return renderEquipmentUsedTransferReportHtml(model);
  const presentation = transferReportPresentation(model);
  const itemsTable = (items, empty) => items.length
    ? reportTable(["Cantidad", "Equipo"], items.map(item => [item.quantity, item.note ? `${item.description} · ${item.note}` : item.description]), "transfer-items")
    : `<p class="empty">${html(empty)}</p>`;
  const completion = card => card.showAdditionalItems === false ? "" : `<section class="destination-completion"><h3>Equipo adicional para completar el evento</h3>${card.additionalExplanation ? `<p>${html(card.additionalExplanation)}</p>` : ""}${itemsTable(card.additionalItems || [], "No hace falta equipo adicional para este evento.")}</section>`;
  const unused = card => card.showUnusedItems === false ? "" : `<h3>Equipo que no se utilizará en el destino</h3>${list(card.unusedDestinations).length > 1 ? `<p>Saldo del origen después de los trasiegos hacia: ${html(card.unusedDestinations.join("; "))}.</p>` : ""}${itemsTable(card.unusedItems, "No queda equipo del origen fuera del trasiego mostrado.")}`;
  const cards = presentation.cards.map(card => `<section class="transfer-card"><header><h2>${html(card.fromLabel)} → ${html(card.toLabel)}</h2><p class="days">${html(card.fromDayLabel)} → ${html(card.toDayLabel)}</p><p class="recommendation">${html(card.recommendation)}</p><p class="coincidence">Coincidencia del origen: <strong>${html(card.percentageLabel)}</strong></p></header>${transferPhaseAndCoverageHtml(card,model)}<h3>Equipo que se utilizará</h3>${itemsTable(card.usedItems, "No hay equipo asignado a este trasiego.")}${presentation.pairScoped ? "" : unused(card) + completion(card)}</section>`).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Trasiego de equipo · Live Productions</title><style>
  @page{size:letter portrait;margin:14mm}*{box-sizing:border-box}body{margin:0;background:#fff;color:#172638;font:13px Arial,sans-serif;line-height:1.45}.equipment-pdf-document{max-width:1000px;padding:24px;margin:auto}.brand{font-size:11px;letter-spacing:2px;color:#52647a;font-weight:700}h1{font-size:26px;margin:8px 0}h2{font-size:19px;margin:0 0 6px}h3{font-size:14px;margin:18px 0 6px}.event-count{font-size:15px;color:#52647a}.transfer-card{margin:24px 0;padding:18px;border:1px solid #d9e2eb;border-radius:8px}.days{font-weight:700;margin:4px 0}.recommendation{margin:8px 0}.coincidence{font-size:15px;margin:8px 0}.pending{border-left:3px solid #b58b28;padding:9px 12px;background:#fff9ea}.empty{color:#52647a}table{width:100%;border-collapse:collapse;table-layout:fixed;margin:8px 0}thead{display:table-header-group}th,td{padding:8px;border-bottom:1px solid #d9e2eb;text-align:left;overflow-wrap:anywhere}th{background:#18324f;color:#fff}th:first-child{width:18%}.number{text-align:right}tr{break-inside:avoid}h2,h3{break-after:avoid}header{break-inside:avoid}@media(max-width:600px){.equipment-pdf-document{padding:14px}.transfer-card{padding:12px}h2{font-size:17px}}@media print{body{font-size:10px}.equipment-pdf-document{padding:0}.transfer-card{padding:12px;margin:18px 0;border-radius:0}h2{font-size:16px}th,td{padding:5px}}
  </style></head><body><main class="equipment-pdf-document"><div class="brand">LIVE PRODUCTIONS</div><h1>Trasiego de equipo</h1><p class="event-count">${presentation.eventCount} eventos analizados</p>${cards}${presentation.pendingMessage ? `<p class="pending">${html(presentation.pendingMessage)}</p>` : ""}</main></body></html>`;
}

function renderEquipmentUsedTransferReportHtml(model) {
  // Resolve the complete plan before filtering the pair. The current edited
  // allocation is the only equipment listed here; complementary origins remain
  // coverage context and never become another load on this truck.
  const presentation = transferReportPresentation(model);
  const cards = presentation.cards.map(card => {
    const conditional = card.selected ? "Cantidades del trasiego seleccionado en el borrador actual."
      : "Propuesta provisional: estas cantidades no se han asignado; dependen de elegir y verificar este trasiego.";
    const rows = list(card.usedItems).filter(item => Number.isFinite(Number(item.quantity)) && Number(item.quantity) > 0)
      .map(item => `<tr><td class="number">${html(item.quantity)}</td><td>${html(item.description)}${item.note ? `<br><small>${html(item.note)}</small>` : ""}</td></tr>`).join("");
    const heading = `<h2>${html(card.fromLabel)} → ${html(card.toLabel)}</h2><p>${html(card.fromDayLabel)} → ${html(card.toDayLabel)}</p>`;
    return `<section class="used-card">${transferPhaseAndCoverageHtml(card, model)}<p class="conditional">${html(conditional)}</p><table class="used-items"><colgroup><col style="width:22%"><col style="width:78%"></colgroup><thead><tr><th class="route-heading" colspan="2">${heading}</th></tr><tr><th>Cantidad a utilizar</th><th>Equipo de este trasiego</th></tr></thead><tbody>${rows || '<tr><td colspan="2">No hay equipo asignado a este trasiego.</td></tr>'}</tbody></table></section>`;
  }).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Equipo que se utilizará · Live Productions</title><style>
  @page{size:letter portrait;margin:14mm}*{box-sizing:border-box}body{margin:0;color:#172638;font:13px Arial,sans-serif;line-height:1.45}.equipment-pdf-document{max-width:1000px;margin:auto;padding:24px}.brand{font-weight:700;font-size:11px;letter-spacing:2px;color:#52647a}h1{font-size:25px;margin:8px 0}h2{font-size:18px;margin:0 0 5px}h3{font-size:14px;margin:18px 0 6px}.meta,.empty{color:#52647a}.used-card{margin:22px 0}.conditional,.pending{padding:9px 12px;background:#fff9ea;border-left:3px solid #b58b28}.conditional{break-after:avoid}table{width:100%;table-layout:fixed;border-collapse:collapse}thead{display:table-header-group}th,td{padding:8px;border-bottom:1px solid #d9e2eb;text-align:left;overflow-wrap:anywhere;vertical-align:top}th{background:#18324f;color:#fff}.route-heading{background:#e7edf4;color:#172638;font-weight:400}.route-heading p{margin:4px 0}.number{text-align:right}tr{break-inside:avoid}.route-heading{break-inside:avoid}@media(max-width:600px){.equipment-pdf-document{padding:14px}}@media print{body{font-size:10px}.equipment-pdf-document{padding:0}h2{font-size:16px}th,td{padding:5px}}
  </style></head><body><main class="equipment-pdf-document"><div class="brand">LIVE PRODUCTIONS</div><h1>Equipo que se utilizará</h1><p class="meta">PROVISIONAL · ${presentation.eventCount} eventos analizados · ${presentation.cards.length} trasiegos mostrados · Generado: ${html(displayTimestamp(model.createdAt))}</p><p>Lista exclusiva del equipo reutilizable de cada tramo mostrado. Los otros aportes al mismo destino se indican como cobertura; sus equipos se descargan en su propio reporte. Los consumibles se gestionan en el reporte separado de compra. Descargar no registra reservas, salidas ni compras.</p>${cards}${!presentation.cards.length ? '<p class="empty">No hay trasiegos recomendados o elegidos para calcular este reporte.</p>' : ""}${presentation.pendingMessage ? `<p class="pending">${html(presentation.pendingMessage)}</p>` : ""}</main></body></html>`;
}

function renderEquipmentUnusedTransferReportHtml(model) {
  // A global download uses the same chosen/recommended routes as the compact
  // report. A route-specific download may show the exact reviewed alternative,
  // without making it a selection or granting any stock/rental credit.
  const pair = model.transferReportPair;
  const presentation = transferReportPresentation(model);
  const matches = presentation.cards;
  const origins = new Map();
  for (const card of matches) if (!origins.has(card.fromEventId)) origins.set(card.fromEventId, card);
  const cards = [...origins.values()].map(card => {
    // The presentation computes the balance from the current source vector
    // and edited quantities. Split routes share one balance for the origin;
    // equipment sent to another chosen destination is never listed twice.
    const destinations = pair ? [card.toLabel] : list(card.unusedDestinations).length ? card.unusedDestinations : [card.toLabel];
    const conditional = (pair && card.selected ? "Saldo del origen después de descontar todos sus trasiegos elegidos. El equipo enviado por otro tramo no se cuenta como sobrante." : card.unusedExplanation) || (["recommended", "verify", "alternative"].includes(card.status) ? "Propuesta provisional: el saldo depende de que se realice este trasiego." : "");
    const rows = list(card.unusedItems).filter(item => Number.isFinite(Number(item.quantity)) && Number(item.quantity) > 0)
      .map(item => `<tr><td class="number">${html(item.quantity)}</td><td>${html(item.description)}</td></tr>`).join("");
    const head = `<h2>${html(card.fromLabel)}</h2><p>${html(card.fromDayLabel)} → ${html(card.toDayLabel)}</p><p>Trasiego hacia: ${html(destinations.join("; "))}</p>`;
    return `<section class="unused-card">${transferPhaseAndCoverageHtml(card,model)}${conditional ? `<p class="conditional">${html(conditional)}</p>` : ""}<table class="unused-items"><colgroup><col style="width:25%"><col style="width:75%"></colgroup><thead><tr><th class="route-heading" colspan="2">${head}</th></tr><tr><th>Cantidad que no se enviará</th><th>Equipo del origen</th></tr></thead><tbody>${rows || '<tr><td colspan="2">No queda equipo del origen fuera de los trasiegos mostrados.</td></tr>'}</tbody></table></section>`;
  }).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Equipo que no se utilizará en el trasiego · Live Productions</title><style>
  @page{size:letter portrait;margin:14mm}*{box-sizing:border-box}body{margin:0;color:#172638;font:13px Arial,sans-serif;line-height:1.45}.equipment-pdf-document{max-width:1000px;margin:auto;padding:24px}.brand{font-weight:700;font-size:11px;letter-spacing:2px;color:#52647a}h1{font-size:25px;margin:8px 0}h2{font-size:18px;margin:0 0 5px}.meta,.empty{color:#52647a}.unused-card{margin:22px 0;break-inside:avoid}.conditional,.pending{padding:9px 12px;background:#fff9ea;border-left:3px solid #b58b28}.conditional{break-after:avoid}table{width:100%;table-layout:fixed;border-collapse:collapse}thead{display:table-header-group}th,td{padding:8px;border-bottom:1px solid #d9e2eb;text-align:left;overflow-wrap:anywhere;vertical-align:top}th{background:#18324f;color:#fff}.route-heading{background:#e7edf4;color:#172638;font-weight:400}.route-heading p{margin:4px 0}.number{text-align:right}tr{break-inside:avoid}.route-heading{break-inside:avoid}@media(max-width:600px){.equipment-pdf-document{padding:14px}}@media print{body{font-size:10px}.equipment-pdf-document{padding:0}h2{font-size:16px}th,td{padding:5px}}
  </style></head><body><main class="equipment-pdf-document"><div class="brand">LIVE PRODUCTIONS</div><h1>Equipo que no se utilizará en el trasiego</h1><p class="meta">PROVISIONAL · ${presentation.eventCount} eventos analizados · ${matches.length} trasiegos mostrados · Generado: ${html(displayTimestamp(model.createdAt))}</p><p>Equipo del cuadro de origen que no se enviará a los destinos indicados. Se descuentan las cantidades actuales de los trasiegos y sus cambios; cada origen se presenta una sola vez. Este reporte no registra devoluciones, salidas, rentas ni compras.</p>${cards}${!origins.size ? '<p class="empty">No hay trasiegos recomendados o elegidos para calcular este reporte.</p>' : ""}${presentation.pendingMessage ? `<p class="pending">${html(presentation.pendingMessage)}</p>` : ""}</main></body></html>`;
}

function renderEquipmentCompletionReportHtml(model) {
  // Use the same validated, consecutive-day routes shown in the transfer
  // dialog. The shared presentation subtracts all unique arrivals before it
  // exposes the destination's remaining demand, including edited quantities.
  const presentation = transferReportPresentation(model);
  const destinations = presentation.cards.filter(card => presentation.pairScoped || card.showAdditionalItems !== false);
  const sections = destinations.map(card => {
    const origins = [...new Set(presentation.cards.filter(route => route.toEventId === card.toEventId)
      .map(route => `${route.fromLabel} · ${route.fromDayLabel}`))];
    const rows = list(card.additionalEquipmentItems).map(item => [item.quantity, item.description]);
    return `<section class="completion-card"><header><h2>${html(presentation.pairScoped ? `${card.fromLabel} → ${card.toLabel}` : card.toLabel)}</h2><p class="days">${html(card.toDayLabel)}</p><p>${presentation.pairScoped ? "Saldo del destino después de este tramo y de los demás trasiegos seleccionados hacia el mismo evento." : `Recibe equipo desde: ${html(origins.join("; "))}`}</p>${card.additionalExplanation ? `<p class="conditional">${html(card.additionalExplanation)}</p>` : ""}</header>${transferPhaseAndCoverageHtml(card,model)}<h3>Equipo pendiente para completar este evento</h3>${rows.length ? reportTable(["Cantidad pendiente", "Equipo"], rows, "completion-items") : '<p class="empty">No hace falta equipo adicional para este evento.</p>'}</section>`;
  }).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Equipo pendiente para completar el evento · Live Productions</title><style>
  @page{size:letter portrait;margin:14mm}*{box-sizing:border-box}body{margin:0;background:#fff;color:#172638;font:13px Arial,sans-serif;line-height:1.45}.equipment-pdf-document{max-width:1000px;padding:24px;margin:auto}.brand{font-size:11px;letter-spacing:2px;color:#52647a;font-weight:700}h1{font-size:25px;margin:8px 0}h2{font-size:19px;margin:0 0 6px}h3{font-size:14px;margin:18px 0 6px}.meta,.empty{color:#52647a}.completion-card{margin:24px 0;padding:18px;border:1px solid #d9e2eb;border-radius:8px}.days{font-weight:700;margin:4px 0}.conditional,.pending{border-left:3px solid #b58b28;padding:9px 12px;background:#fff9ea}table{width:100%;border-collapse:collapse;table-layout:fixed;margin:8px 0}thead{display:table-header-group}th,td{padding:8px;border-bottom:1px solid #d9e2eb;text-align:left;overflow-wrap:anywhere}th{background:#18324f;color:#fff}th:first-child{width:23%}.number{text-align:right}tr{break-inside:avoid}h2,h3{break-after:avoid}header{break-inside:avoid}@media(max-width:600px){.equipment-pdf-document{padding:14px}.completion-card{padding:12px}h2{font-size:17px}}@media print{body{font-size:10px}.equipment-pdf-document{padding:0}.completion-card{padding:12px;margin:18px 0;border-radius:0}h2{font-size:16px}th,td{padding:5px}}
  </style></head><body><main class="equipment-pdf-document"><div class="brand">LIVE PRODUCTIONS</div><h1>Equipo pendiente para completar el evento</h1><p class="meta">PROVISIONAL · ${presentation.eventCount} eventos analizados · Generado: ${html(displayTimestamp(model.createdAt))}</p><p>Estas cantidades completan el equipo reutilizable del destino después de los trasiegos seleccionados. Bodega debe preparar o gestionar ese equipo; no significan automáticamente que deba rentarse. Los consumibles y sus faltantes se presentan en el reporte separado de compra; no forman parte de este pendiente de equipo.</p>${sections}${!destinations.length ? '<p class="empty">No hay destinos con un trasiego recomendado o elegido que permita calcular el equipo pendiente.</p>' : ""}${presentation.pendingMessage ? `<p class="pending">${html(presentation.pendingMessage)}</p>` : ""}</main></body></html>`;
}

function renderEquipmentReportHtml(model, mode = "summary") {
  if (mode === "transfer") return renderEquipmentTransferReportHtml(model);
  if (mode === "completion") return renderEquipmentCompletionReportHtml(model);
  const title = mode === "rent" ? "Resumen de renta" : mode === "purchase" ? "Resumen de compra de insumos" : "Resumen de equipo";
  const summaryHeaders = summaryHeaderMetadata(model);
  const selected = mode === "rent" ? model.rental : mode === "purchase" ? model.purchase : model.rows;
  let category = "";
  const categoryRows = selected.map(row => {
    const prefix = row.category !== category ? `<tr class="category"><td colspan="6">${html(row.category || "Sin categoría")}</td></tr>` : ""; category = row.category;
    return prefix + `<tr><td>${html(row.description)}</td><td class="number">${html(row.demand)}</td><td class="number">${html(row.available === null ? "Por identificar / externo" : row.available)}</td><td class="number">${html(row.shortage === null ? "Por revisar" : row.shortage)}</td><td>${html(row.action)}</td><td>${html(row.sourceRefs || "Ver detalle en Excel máster")}</td></tr>`;
  }).join("");
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${html(title)} provisional</title><style>
  @page{size:letter landscape;margin:12mm;@bottom-center{content:"PROVISIONAL - Sin reservas ni movimientos de inventario";font:8px Arial,sans-serif;color:#586777}}*{box-sizing:border-box}body{font:10px Arial,sans-serif;color:#182638;margin:0}.equipment-pdf-document{width:100%;min-height:140px}.banner{border:2px solid #bd8600;background:#fff6dc;padding:9px;font-size:11px;margin:10px 0}h1{font-size:25px;margin:4px 0}h2{font-size:15px;margin:18px 0 6px}p{line-height:1.45}.brand{letter-spacing:2px;font-weight:700;color:#53677d}.meta{color:#53677d}table{width:100%;border-collapse:collapse;table-layout:auto;margin:8px 0}thead{display:table-header-group}th{background:#152b46;color:#fff;text-align:left;padding:7px}td{padding:6px;border-bottom:1px solid #d7e0e8;vertical-align:top;overflow-wrap:anywhere}tr:nth-child(even) td{background:#f3f6fa}tr{break-inside:avoid}.category td{background:#dae3ef!important;font-weight:bold}.number{text-align:right;white-space:nowrap}.pending-table td:first-child,.pending-table th:first-child{white-space:nowrap}.pending td{background:#fff8e8}.events-summary-table td:nth-child(2){white-space:pre-line;min-width:210px}</style></head><body><main class="equipment-pdf-document"><div class="brand">LIVE PRODUCTIONS · REQUERIMIENTO DE EQUIPO</div><h1>${html(title)} · PROVISIONAL</h1><div class="meta">Generado: ${html(displayTimestamp(model.createdAt))} · Inventario consultado: ${html(displayTimestamp(model.inventorySavedAt))} · ${model.counts.events} eventos · ${model.counts.equipmentRows} renglones de equipo (${model.counts.zeroQuantityRows} en cero) · Fuente: Contabilidad de Equipo</div><div class="banner">${html(model.disclaimer)}</div>
  ${renderEquipmentChanges(model)}<h2>Eventos incluidos</h2>${reportTable(["Fecha", "Ubicación / trasiego aplicado", "Tipo", "Montaje", "Inicio", "Finalización", "Regreso a bodega"], model.events.map(event => {
    const metadata = summaryHeaders.get(event.id);
    return [event.date || "Pendiente", [event.place || event.name || event.id, ...list(metadata?.transfers).map(transfer => transfer.label), metadata?.setupNotice].filter(Boolean).join("\n"), event.type || "", eventScheduleLabel(event, "setupAt"), eventScheduleLabel(event, "startAt"), eventScheduleLabel(event, "endAt"), eventScheduleLabel(event, "equipmentInAt")];
  }), "events-summary-table")}
  <h2>${html(title)}: ${selected.length} referencias</h2><table><thead><tr><th>Descripción</th><th>Total solicitado</th><th>Inventario disponible</th><th>Faltante provisional</th><th>Acción</th><th>Celdas de origen</th></tr></thead><tbody>${categoryRows || '<tr><td colspan="6">No hay faltantes confirmados en esta sección.</td></tr>'}</tbody></table>
  <h2>Pendientes por resolver (${model.pending.length})</h2><p>Estos casos se excluyen de las órdenes de compra o renta hasta identificarlos o confirmar su clasificación. Las cantidades con horarios pendientes son conservadoras y podrían disminuir al confirmar una logística viable.</p>${reportTable(["Tipo", "Evento", "Descripción", "Cantidad", "Motivo / acción", "Celdas"], model.pending.map(row => [row.kind, row.event, row.description, row.quantity ?? "", row.reason, row.sourceRefs]))}
  </main></body></html>`;
}

function renderEquipmentPlanningReportHtml(model, mode = "transfer") {
  if (!["transfer", "completion", "rent", "purchase"].includes(mode)) throw invalid("Seleccione trasiego, equipo pendiente, renta o compra de consumibles.");
  if (mode === "transfer") return renderEquipmentTransferReportHtml(model);
  if (mode === "completion") return renderEquipmentCompletionReportHtml(model);
  const titles = { transfer: "Trasiego de equipo", rent: "Renta con y sin trasiego", purchase: "Consumo y compra por evento" };
  const amount = value => value === null || value === undefined ? "Pendiente" : value;
  const eventName = event => event.client || event.name || event.place || event.id;
  const dateOnly = value => {
    const ms = localTime(`${text(value).slice(0, 10)}T12:00`);
    return Number.isFinite(ms) ? new Intl.DateTimeFormat("es-GT", { timeZone: "America/Guatemala", day: "numeric", month: "long", year: "numeric" }).format(new Date(ms)) : "Por revisar";
  };
  const dateTime = value => {
    const ms = localTime(value);
    return Number.isFinite(ms) ? new Intl.DateTimeFormat("es-GT", { timeZone: "America/Guatemala", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms)) : "Por revisar";
  };
  const scheduleLabel = (event, field) => {
    if (field === "setupAt" && event.setupApplies === false) return "No aplica";
    if (event[field]) return dateTime(event[field]);
    const prefix = { setupAt: "setup", startAt: "start", endAt: "end", equipmentInAt: "equipmentIn" }[field];
    const date = event[prefix + "Date"] || (field === "startAt" ? event.date : "");
    const time = event[prefix + "Time"];
    if (date && time && Number.isFinite(localTime(`${date}T${time}`))) return `${dateTime(`${date}T${time}`)} (por confirmar)`;
    return date ? `${dateOnly(date)} · hora pendiente` : "Pendiente";
  };
  const table = (headers, rows, className = "") => `<div class="table-scroll">${reportTable(headers, rows, className)}</div>`;
  const groups = routes => {
    const result = new Map();
    for (const route of routes) {
      const id = JSON.stringify([route.fromEventId, route.toEventId]);
      if (!result.has(id)) result.set(id, []);
      result.get(id).push(route);
    }
    return [...result.values()];
  };
  const ownGroups = groups(model.transferRoutes), rentalGroups = groups(model.rentalTransferRoutes);
  const timingLabel = route => `${route.travelMinutes} min de viaje + ${route.handlingMinutes} min para desmontar y preparar${route.requiresTimeConfirmation ? " (tiempos estimados: revisar)" : " (tiempos indicados)"}.`;
  // Keep the route identity inside THEAD: it repeats when the equipment list
  // crosses a printed page, so its destination can never become ambiguous.
  const routeMarkup = (routeGroups, rental = false) => routeGroups.map(entries => {
    const route = entries[0], from = route.from, to = route.to;
    return `<section class="route"><div class="table-scroll"><table class="route-items"><thead><tr class="route-repeat"><th colspan="3"><h3>${html(eventName(from))} → ${html(eventName(to))}</h3><p>Sale de ${html(from.place)} desde ${html(dateTime(route.departureAt || from.teardownAt || from.endAt))} · Llegar a ${html(to.place)} antes de ${html(dateTime(route.setupAt))}</p><p>${html(timingLabel(route))}${rental ? " Coordinar estas mismas unidades con el proveedor de renta." : " Trasladar las mismas unidades; no solicitar otra salida de bodega por ellas."}</p></th></tr><tr><th>Categoría</th><th>Equipo</th><th>Cantidad a trasladar</th></tr></thead><tbody>${entries.map(entry => `<tr><td>${html(entry.category)}</td><td>${html(entry.description)}${entry.note ? `<br><small>${html(entry.note)}</small>` : ""}</td><td class="number">${html(entry.quantity)}</td></tr>`).join("")}</tbody></table></div></section>`;
  }).join("");
  const pendingRows = model.scenarioRows.filter(row => row.pending);
  const pendingBanner = pendingRows.length ? `<p class="warning"><strong>Falta revisar ${pendingRows.length} equipos o materiales.</strong> Estos datos pueden cambiar las cantidades finales. La lista «Datos por revisar» se incluye al final de este reporte.</p>` : "";
  const pendingSection = pendingRows.length ? `<section class="report-pending"><h2>Datos por revisar (${pendingRows.length})</h2><p>Resuelva estos datos antes de cerrar las cantidades de renta, compra o traslado. Pendiente no significa cero.</p>${table(["Categoría", "Equipo o material", "Solicitado", "Qué falta revisar"], pendingRows.map(row => [row.category, row.description, row.demand, row.reason || "Revise su identificación, clasificación o datos de los eventos."]), "review-table")}</section>` : "";
  const physicalSummary = mode === "purchase" ? "" : `<section class="physical-summary"><h2>Resumen final: equipo físico que se necesita</h2><p>Si las mismas 2 unidades se usan en el evento A y después en el B, se necesitan <strong>2 unidades físicas, no 4</strong>. El traslado no vuelve a descontarlas de bodega. Solo se renta el faltante real; si otro evento necesita más unidades o coincide en horario, ese adicional sí puede generar renta.</p>${table(["Categoría", "Equipo", "Solicitado entre eventos", "Unidades físicas necesarias", "Unidades propias que se usan", "Unidades por rentar"], list(model.physicalSummary).map(row => [row.category, row.description, row.totalRequested, amount(row.uniquePhysicalNeeded), amount(row.ownUnitsPlanned), amount(row.rentalUnitsNeeded)]), "physical-summary-table")}<p>«Propias que se usan» cuenta las unidades una sola vez a lo largo de su recorrido; no es una nueva orden de salida.</p></section>`;
  const overviewRow = (entries, source) => [source, eventName(entries[0].from), eventName(entries[0].to), dateTime(entries[0].departureAt || entries[0].from.teardownAt || entries[0].from.endAt), dateTime(entries[0].setupAt)];
  const overviewRows = [...ownGroups.map(entries => overviewRow(entries, "Propio")), ...rentalGroups.map(entries => overviewRow(entries, "Del proveedor"))];
  const overview = overviewRows.length ? `<section class="route-overview"><h2>De dónde sale y a dónde va</h2>${table(["Tipo de equipo", "Sale del evento", "Va al evento", "Disponible desde", "Llegar antes de"], overviewRows, "route-overview-table")}</section>` : "";
  const rentalValues = rows => rows.map(row => [row.category, row.description, amount(row.ownedCapacity), row.withoutTransferAlreadyPerformed ? "Ya trasladado" : amount(row.rentWithoutTransfer), amount(row.rentWithTransfer),
    row.rentWithoutTransfer === null || row.rentWithTransfer === null ? "Pendiente" : row.rentWithoutTransfer - row.rentWithTransfer,
    row.events.map(event => `${eventName(event)}: ${row.eventQuantities[event.id] || 0}`).join("; "),
    row.reason || (row.requiresRentalSupplierConfirmation ? "Coordinar la continuidad con el proveedor." : row.requiresTimeConfirmation ? "Revisar tiempos estimados de traslado." : row.routes.length ? "Realizar los trasiegos indicados." : "Cubierto con los horarios indicados.")]);
  let content;
  if (mode === "transfer") {
    content = `<p class="lead">${ownGroups.length} trasiegos propuestos con equipo propio.</p>${pendingBanner}${overview}<h2>Qué equipo llevar en cada trasiego</h2>`
      + (ownGroups.length ? routeMarkup(ownGroups) : '<p>No hay trasiegos propios calculables con los datos actuales. Revise el resumen final y los datos pendientes.</p>')
      + (rentalGroups.length ? `<h2>Traslado de equipo del proveedor</h2><p>Este equipo es rentado y se coordina aparte. No se suma como equipo propio de bodega.</p>${routeMarkup(rentalGroups, true)}` : "")
      + (model.scenarioExcludedEvents.length ? `<h2>Eventos con datos pendientes</h2>${table(["Evento", "Qué falta revisar"], model.scenarioExcludedEvents.map(event => [event.event, event.reason]))}` : "")
      + renderTruckManifest(model) + physicalSummary;
  } else if (mode === "rent") {
    const relevant = model.rentalComparison.filter(row => !row.hardBlocked && row.rentWithTransfer !== null && (row.rentWithoutTransfer > 0 || row.rentWithTransfer > 0));
    const covered = model.rentalComparison.filter(row => !row.pending && !relevant.includes(row));
    const headers = ["Categoría", "Equipo", "Propio disponible para el plan", "Rentar sin trasiego", "Rentar con trasiego", "Renta que se evita", "Uso por evento", "Qué hacer"];
    content = `<p class="lead">Cuánto rentar para los mismos ${model.events.length} eventos.</p><p><strong>Sin trasiego:</strong> el equipo vuelve a bodega y cumple su preparación antes de salir otra vez. <strong>Con trasiego:</strong> las mismas unidades pasan directamente de un evento al siguiente.</p>${pendingBanner}<section class="rental-results"><h2>Equipo por rentar calculado</h2>${!relevant.length ? `<p>${pendingRows.length ? "La renta todavía tiene datos pendientes; no se debe interpretar la tabla vacía como renta cero." : "No hay renta adicional para las referencias calculadas."}</p>` : ""}${table(headers, rentalValues(relevant), "rental-table")}</section>${physicalSummary}${overview}`
      + (ownGroups.length || rentalGroups.length ? `<h2>Trasiegos necesarios para este resultado</h2>${routeMarkup(ownGroups)}${rentalGroups.length ? `<h3>Coordinar con el proveedor de renta</h3>${routeMarkup(rentalGroups, true)}` : ""}` : "")
      + (covered.length ? `<details class="optional-appendix"><summary>Consultar ${covered.length} equipos cubiertos o con cantidad cero</summary>${table(headers, rentalValues(covered), "rental-table")}</details>` : "")
      + (model.otherEquipmentPurchases.length ? `<h2>Equipo con decisión de compra</h2>${table(["Categoría", "Equipo", "Solicitado", "Qué revisar"], model.otherEquipmentPurchases.map(row => [row.category, row.description, row.demand, row.reason]))}` : "");
  } else {
    const headers = ["Categoría", "Consumible", ...model.events.map(eventName), "Consumo total", "Ya consumido", "Falta consumir", "Disponible ahora", "Comprar"];
    const values = model.consumablePurchases.map(row => [row.category, row.description, ...model.events.map(event => row.eventQuantities[event.id] || 0), row.demand, amount(row.alreadyConsumed), amount(row.remainingConsumption), amount(row.available), amount(row.purchaseQuantity)]);
    content = `<p class="lead">Los consumibles se cuentan por cada evento, aunque el equipo se trasiegue.</p><p>Ejemplo: 2 unidades para el evento A y 3 para el B son <strong>5 unidades de consumo</strong>. El trasiego del equipo no reduce ese consumo. Si un consumo ya está registrado en Contabilidad, se muestra aparte y no se compra otra vez.</p>${pendingBanner}<section class="purchase-results"><h2>Consumo por evento y compra necesaria</h2>${!values.length ? `<p>${pendingRows.length ? "Primero deben identificarse o clasificarse los materiales pendientes; una tabla vacía no significa consumo cero." : "No hay consumibles en los eventos incluidos."}</p>` : ""}${table(headers, values, "consumables-table")}</section>`
      + (model.otherEquipmentPurchases.length ? `<h2>Compra de equipo reutilizable</h2><p>Se muestra aparte; no forma parte del consumo por evento.</p>${table(["Categoría", "Equipo", "Solicitado", "Qué revisar"], model.otherEquipmentPurchases.map(row => [row.category, row.description, row.demand, row.reason]))}` : "");
  }
  const eventsTable = table(["Evento", "Fecha", "Lugar", "Montaje", "Inicio", "Termina", "Regresa a bodega"], model.events.map(event => [eventName(event), dateOnly(event.date), event.place || "Pendiente", scheduleLabel(event, "setupAt"), scheduleLabel(event, "startAt"), scheduleLabel(event, "endAt"), scheduleLabel(event, "equipmentInAt")]), "events-table");
  const allSourceDetails = `<details class="source-appendix optional-appendix"><summary>Consultar el archivo original completo</summary><p>${model.counts.equipmentRows} líneas de equipo, ${model.counts.zeroQuantityRows} cantidades en cero y ${model.counts.sourceCells} celdas originales conservadas.</p><h2>Equipos por evento</h2>${table(["Evento", "Fecha original", "Categoría original", "Equipo", "Cantidad", "Observaciones", "Celdas"], model.details.map(row => [row.event, row.date, row.category, row.description, row.quantity, primitive(row.notes), row.sourceRefs]))}<h2>Encabezados, notas y filas originales</h2>${table(["Evento", "Sección", "Tipo", "Cantidad", "Contenido", "Observaciones", "Celdas"], model.preservedRows.map(row => [row.event, row.section, row.type, row.quantity, row.description, primitive(row.notes), row.refs]))}<h2>Celdas originales</h2>${table(["Evento", "Hoja", "Celda", "Valor", "Dato original completo"], model.sourceCells.map(cell => [cell.event, cell.sheet, cell.ref, primitive(cell.value), primitive(cell.cell)]))}</details>`;
  const sourcePending = `<details class="optional-appendix"><summary>Consultar avisos del archivo y sus referencias (${model.pending.length})</summary>${table(["Tipo", "Evento", "Descripción", "Cantidad", "Motivo", "Celdas"], model.pending.map(row => [row.kind, row.event, row.description, row.quantity ?? "", row.reason, row.sourceRefs]), "pending-table")}</details>`;
  const assumptions = model.scenarioWarnings.length ? `<details class="optional-appendix"><summary>Consultar detalles del cálculo y tiempos estimados</summary><ul>${model.scenarioWarnings.map(warning => `<li>${html(warning)}</li>`).join("")}</ul></details>` : "";
  const movementDetail = mode === "purchase" ? "" : `<details class="optional-appendix"><summary>Consultar movimientos entre eventos (no son unidades nuevas de bodega)</summary>${table(["Equipo", "Movimientos de unidades propias entre tramos", "Movimientos de unidades del proveedor"], list(model.physicalSummary).map(row => [row.description, amount(row.transferMovements), amount(row.rentalTransferMovements)]))}<p>Una unidad que pasa de A a B y de B a C aparece en dos movimientos, pero sigue siendo una sola unidad física.</p></details>`;
  const performedSection = list(model.performedHandoffs).length ? `<section class="performed-handoffs"><h2>Equipo que ya fue trasladado</h2><p>Estas entregas ya están registradas. No son nuevas propuestas ni otra salida de bodega. Para ellas, el escenario «sin trasiego» dice «Ya trasladado» porque no se deshace una entrega real.</p>${table(["Categoría", "Equipo", "Cantidad ya entregada", "Salió del evento", "Se recibió en"], model.performedHandoffs.map(receipt => [receipt.category, receipt.description, receipt.quantity, eventName(receipt.from), eventName(receipt.to)]))}</section>` : "";
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(titles[mode])} · Live Productions</title><style>
  @page{size:letter landscape;margin:12mm}*{box-sizing:border-box}body{margin:0;background:#fff;color:#172638;font:13px Arial,sans-serif;line-height:1.45}.equipment-pdf-document{max-width:1200px;padding:22px;margin:auto}.brand{font-weight:700;letter-spacing:2px;color:#52647a;font-size:11px}h1{font-size:26px;margin:8px 0}h2{font-size:18px;margin:22px 0 9px}h3{font-size:15px;margin:16px 0 6px}.meta{font-size:12px;color:#52647a}.banner,.warning{padding:12px;border:1px solid #d7bf80;background:#fff9e9;border-radius:7px}.lead{font-size:15px;font-weight:600}.table-scroll{max-width:100%;overflow-x:auto}table{width:100%;border-collapse:collapse;margin:10px 0;table-layout:auto}th,td{padding:7px;text-align:left;vertical-align:top;overflow-wrap:anywhere;border-bottom:1px solid #d9e2eb}th{background:#18324f;color:#fff}thead{display:table-header-group}.number{text-align:right}tr:nth-child(even) td{background:#f3f6fa}.route{margin:18px 0}.route-repeat th{background:#e7edf4;color:#172638}.route-repeat h3{margin:0}.route-repeat p{margin:5px 0;font-weight:400}.route-items{table-layout:fixed}.route-items th:nth-child(1){width:20%}.route-items th:nth-child(2){width:65%}.route-items th:nth-child(3){width:15%}details{margin:18px 0;padding:12px;border:1px solid #d9e2eb;border-radius:7px}summary{cursor:pointer;font-weight:700}.rental-table{min-width:1100px;table-layout:fixed}.rental-table th:nth-child(1){width:10%}.rental-table th:nth-child(2){width:24%}.rental-table th:nth-child(3){width:10%}.rental-table th:nth-child(4),.rental-table th:nth-child(5),.rental-table th:nth-child(6){width:8%}.rental-table th:nth-child(7){width:17%}.rental-table th:nth-child(8){width:15%}.physical-summary-table{table-layout:fixed;min-width:850px}.physical-summary-table th:nth-child(1){width:12%}.physical-summary-table th:nth-child(2){width:32%}.physical-summary-table th:nth-child(n+3){width:14%}.consumables-table{table-layout:fixed;min-width:1100px}.consumables-table th:first-child{width:10%}.consumables-table th:nth-child(2){width:24%}.review-table{table-layout:fixed}.review-table th:nth-child(2){width:28%}.review-table th:nth-child(4){width:40%}.source-appendix td{font-size:11px}.pending-table{table-layout:fixed}.pending-table th:nth-child(5){width:35%}.pending-table th:nth-child(6){width:20%}
  @media(max-width:600px){.equipment-pdf-document{padding:14px}h1{font-size:23px}.events-table,.route-overview-table{min-width:850px}}@media print{body{font-size:10px}.equipment-pdf-document{padding:0;max-width:none}.table-scroll{overflow:visible}table,.rental-table,.events-table,.physical-summary-table,.consumables-table,.route-overview-table{min-width:0}th,td{padding:4px}tr{break-inside:avoid}h1,h2,h3{break-after:avoid}.route-items thead{display:table-header-group;break-inside:avoid}.route-items tbody tr:first-child{break-before:avoid}.optional-appendix:not([open]){display:none!important}details[open]>summary{display:none}.banner{padding:7px}.meta{font-size:9px}}
  </style></head><body><main class="equipment-pdf-document"><div class="brand">LIVE PRODUCTIONS · REQUERIMIENTO DE EQUIPO</div><h1>${html(titles[mode])}</h1><p class="meta">${model.events.length} eventos · Generado: ${html(displayTimestamp(model.createdAt))} · Inventario consultado: ${html(displayTimestamp(model.inventorySavedAt))}</p><p class="banner">PROPUESTA PROVISIONAL · Plan para organizar el equipo. Revise los horarios y los tiempos de traslado antes de ejecutarlo. Abrir o imprimir este reporte no registra salidas de bodega, rentas ni compras.</p>${performedSection}${content}${mode !== "purchase" ? renderRoutingAnalysis(model) : ""}${renderEquipmentChanges(model)}${pendingSection}<section><h2>Eventos incluidos</h2>${eventsTable}</section>${movementDetail}${assumptions}${sourcePending}${allSourceDetails}</main></body></html>`;
}

module.exports = { createEquipmentReportModel, createEquipmentTransferReportModel, createEquipmentPlanningReportModel, createEquipmentMasterWorkbook, renderEquipmentReportHtml, renderEquipmentTransferReportHtml, renderEquipmentUsedTransferReportHtml, renderEquipmentUnusedTransferReportHtml, renderEquipmentCompletionReportHtml, renderEquipmentPlanningReportHtml, sourceCellsForEvent, warehouseRows, eventScheduleLabel, DISCLAIMER, TRANSFER_DISCLAIMER };
