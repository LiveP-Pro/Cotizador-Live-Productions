const equipmentCatalog = window.requerimientoEquipoCatalog || { services: {}, groups: [] };
const equipmentCatalogBaseVersion = String(equipmentCatalog.version || "");
const equipmentServices = equipmentCatalog.services;
const equipmentServiceGroups = equipmentCatalog.groups;
const equipmentInventoryCatalog = window.requerimientoEquipoInventory || { categories: [] };
const equipmentInventorySourceCategories = Array.isArray(equipmentInventoryCatalog.categories)
  ? equipmentInventoryCatalog.categories
  : [];

const equipmentWarehouseInventoryState = {
  loaded: false,
  fingerprint: "",
  freshness: 0,
  records: [],
  stockReceipts: [],
  recordsById: new Map(),
  recordsByLookupKey: new Map(),
  recordsByStableKey: new Map(),
  refreshPromise: null,
  refreshTimer: null,
  broadcastChannel: null
};

const equipmentState = {
  selectedServiceId: "",
  selectedServiceIds: new Set(),
  djAudioType: "qsc",
  djAudioSelections: {},
  events: [],
  selectedExtraIds: new Set(),
  manualMainItems: [],
  manualMainSections: [],
  documentSections: [],
  documentServiceName: "",
  manualExtras: [],
  itemOverrides: new Map(),
  sectionAddedItems: new Map(),
  removedItemIds: new Set(),
  inventory: new Map(),
  observations: new Map(),
  deletedStack: [],
  selectedEventId: "",
  activeWindow: "review",
  rentPreviewVisible: false,
  purchasePreviewVisible: false,
  rentalOverrides: new Map(),
  pendingStockIngressRequest: null,
  completedStockIngressBySourceId: new Map(),
  stockIngressSaving: false,
  servicePickerOpen: false,
  summarySearchTerm: "",
  summaryTransferEnabled: false,
  summaryTransferAutomatic: true,
  summaryTransferRoutes: [],
  activeSummaryTransferRouteId: "",
  expandedEquipmentSectionIds: new Set(),
  draftWarehouseDispatchId: createEquipmentWarehouseDispatchId()
};

const equipmentCatalogEditorState = {
  loaded: false,
  serviceRevisions: {},
  loadingPromise: null,
  open: false,
  saving: false,
  mode: "edit",
  serviceId: "",
  audioType: "",
  draft: null
};

let equipmentEventCounter = 1;
let equipmentManualMainCounter = 1;
let equipmentManualSectionCounter = 1;
let equipmentExtraCounter = 1;
let equipmentTransferRouteCounter = 1;
let equipmentLogisticsDecision = null;
let equipmentUnknownItemDecision = null;
let equipmentDjAudioDecision = null;
let equipmentDjServiceSelectionBusy = false;
let equipmentExtraEntryBusy = false;
const equipmentSharedWorkspace = { enabled: false, client: null, state: null, dirty: false, saving: false, refreshTimer: null, personalizer: null, batchImport: null, extras: null, purchaseSyncPromise: null, renderFingerprint: null };

const equipmentPlannerDirtyIds = new Set();
// null follows the agenda. A set is the explicitly assembled/imported plan;
// a background agenda refresh must never add another booking to that plan.
let equipmentPlanEventIds = null;
let equipmentPlannerInstance = null;
let equipmentPlanResetPending = false;
const EQUIPMENT_TRANSFER_BUFFER_MINUTES = 120;

function createEquipmentWarehouseDispatchId() {
  if (globalThis.crypto?.randomUUID) return `cuadro-${globalThis.crypto.randomUUID()}`;
  return `cuadro-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function equipmentQuery(selector) {
  return document.querySelector(selector);
}

function equipmentEventsInCurrentPlan(events) {
  return equipmentPlanEventIds === null ? events : events.filter(event => equipmentPlanEventIds.has(event.id));
}

function includeEquipmentPlanEvents(events) {
  if (equipmentPlanEventIds === null) {
    equipmentPlanEventIds = new Set(equipmentState.events.filter(event => !event.updatedAt || equipmentPlannerDirtyIds.has(event.id)).map(event => event.id));
  }
  events.forEach(event => equipmentPlanEventIds.add(event.id));
  equipmentState.events = equipmentEventsInCurrentPlan(equipmentState.events);
}

function invalidateEquipmentRentalPreview() {
  equipmentState.rentalOverrides.clear();
  equipmentState.rentPreviewVisible = false;
  equipmentState.purchasePreviewVisible = false;
}

function markEquipmentSharedDirty() {
  if (!equipmentSharedWorkspace.enabled) return;
  equipmentSharedWorkspace.dirty = true;
  if (equipmentState.selectedEventId) equipmentPlannerDirtyIds.add(equipmentState.selectedEventId);
  equipmentSharedStatus("Cambios sin guardar. Confirme la ventana para actualizar sus reservas.");
}

function equipmentSharedDraftBlocksNavigation() {
  if (!equipmentSharedWorkspace.enabled || !equipmentSharedWorkspace.saving) return false;
  const message = "Espere a que termine el guardado actual antes de cambiar de ventana.";
  equipmentSharedStatus(message, true);
  if (equipmentQuery("#equipmentSaveStatus")) equipmentQuery("#equipmentSaveStatus").textContent = message;
  return true;
}

function escapeEquipmentHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeEquipmentKey(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[“”"']/g, "")
    .replace(/\bno\.\s*/g, "no ")
    .replace(/[.,;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const equipmentInventoryAliases = {}; // Equivalencias sólo tras aprobación explícita en Contabilidad.

function equipmentInventoryCanonicalKey(value) {
  return window.EquipmentIdentity?.normalizeName(value) || String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g," ").trim();
}

function equipmentWarehouseRecordLookupKeys(item, staticItem = null) {
  if (window.EquipmentIdentity) return window.EquipmentIdentity.namesFor(item);
  return [equipmentInventoryCanonicalKey(item?.name)].filter(Boolean);
}

function equipmentWarehouseRecordsForDescription(description, category = "") {
  const key = equipmentInventoryCanonicalKey(description);
  if (!key) return [];
  // This index is rebuilt atomically with every accepted inventory payload.
  // Its keys contain only current names and explicitly approved aliases.
  const matches = equipmentWarehouseInventoryState.recordsByLookupKey.get(key) || [];
  const exact = matches.filter(record => equipmentInventoryCanonicalKey(record.item?.name) === key);
  const resolved = exact.length ? exact : matches;
  return resolved.length === 1 ? resolved : [];
}

function equipmentWarehouseRecordIdentity(record) {
  return record?.id ? `inventario-bodega-${record.id}` : "";
}

function equipmentWarehouseRecordsForItem(item, section = {}) {
  const description = item?.description ?? item?.name;
  const explicitId = String(item?.warehouseInventoryId ?? "").trim();
  if (!explicitId) return equipmentWarehouseRecordsForDescription(description);
  const record = equipmentWarehouseInventoryState.recordsById.get(explicitId);
  if (!record) return []; // A stale ID never falls through to a same-name item.
  const key = equipmentInventoryCanonicalKey(description);
  const namedRecords = key ? equipmentWarehouseInventoryState.recordsByLookupKey.get(key) || [] : [];
  if (namedRecords.includes(record) || window.EquipmentIdentity?.identityConfirmed(item, record.item)) return [record];
  return []; // An automatically assigned, contradictory model needs review.
}

function equipmentItemInventoryMetadata(item) {
  return {
    ...(item?.inventoryIdentityConfirmed ? { inventoryIdentityConfirmed: JSON.parse(JSON.stringify(item.inventoryIdentityConfirmed)) } : {}),
    ...(item?.procurementPreference === "purchase" ? { procurementPreference: "purchase" } : {}),
    ...(item?.libraryExtraId ? { libraryExtraId: String(item.libraryExtraId) } : {}),
    ...(["equipo", "consumible"].includes(item?.itemType) ? { itemType: item.itemType } : {}),
    ...(item?.warehouseInventoryId ? { warehouseInventoryId: String(item.warehouseInventoryId) } : {}),
    ...(item?.inventoryCategory ? { inventoryCategory: String(item.inventoryCategory) } : {}),
    ...(["save", "rent", "purchase"].includes(item?.procurementChoice) ? { procurementChoice: item.procurementChoice } : {}),
    ...(Array.isArray(item?.inventoryIngressReceipts) && item.inventoryIngressReceipts.length ? {
      inventoryIngressReceipts: item.inventoryIngressReceipts.map((receipt) => ({
        requestId: String(receipt.requestId || ""), itemId: String(receipt.itemId || ""),
        quantity: Math.max(0, Number(receipt.quantity) || 0), index: Number(receipt.index) || 0
      }))
    } : {})
  };
}

function equipmentPendingProcurementChoice(item) {
  const choice = item?.procurementChoice;
  if (!["save", "rent", "purchase"].includes(choice)) return "";
  if (choice !== "save") {
    const current = equipmentWarehouseRecordsForItem(item);
    if (current.length === 1 && window.EquipmentIdentity?.itemType(current[0].item) === "consumible") return "";
    if (!current.length && choice === "rent" && (item.itemType === "consumible" || item.consumable === true)) return "purchase";
  }
  if (equipmentSharedWorkspace.enabled) {
    if (choice !== "save") return choice;
    const itemId = String(item?.warehouseInventoryId || "");
    if (!equipmentWarehouseInventoryState.recordsById.has(itemId)) return choice;
    const verified = (item.inventoryIngressReceipts || []).some(claimed => {
      if (!Number.isInteger(claimed.index) || claimed.index < 0 || String(claimed.itemId) !== itemId) return false;
      const receipt = equipmentWarehouseInventoryState.stockReceipts.find(stored => stored.requestId === claimed.requestId);
      const received = receipt?.items?.[claimed.index];
      return received && String(received.itemId) === itemId && Number.isFinite(Number(received.quantity))
        && Number(received.quantity) >= 0 && Number(received.quantity) === Number(claimed.quantity);
    });
    return verified ? "" : choice;
  }
  if (choice === "rent") return choice;
  if (choice === "save" && item?.inventoryIngressReceipts?.length) return "";
  const records = equipmentWarehouseRecordsForItem(item);
  return records.length === 1 || (!equipmentWarehouseInventoryState.loaded && equipmentRecognizedInventoryChoice(item?.description)) ? "" : choice;
}

function equipmentFallbackCategoryMap(additionalSections = []) {
  const categories = new Map();
  const sections = [...additionalSections, ...activeEquipmentEvents().flatMap((event) =>
    equipmentState.events.length ? sectionsForEquipmentEvent(event) : selectedEquipmentSections())];
  sections.forEach((section) => (section.items || []).forEach((rawItem) => {
    const item = normalizeEquipmentItem(rawItem);
    const key = equipmentInventoryCanonicalKey(item.description);
    if (!categories.has(key)) categories.set(key, new Set());
    categories.get(key).add(normalizeEquipmentKey(item.inventoryCategory || section.inventoryCategory || section.title));
  }));
  return categories;
}

function equipmentFallbackIdentityForItem(item, section, categories) {
  const choice = equipmentPendingProcurementChoice(item);
  if (choice) return `extra-${choice}:${equipmentInventoryCanonicalKey(item.description)}`;
  if (item.warehouseInventoryId) return `inventario-bodega-${item.warehouseInventoryId}`;
  const key = equipmentInventoryCanonicalKey(item.description);
  const category = normalizeEquipmentKey(item.inventoryCategory || section.inventoryCategory || section.title);
  return categories.get(key)?.size > 1 ? `fuente-equipo:${encodeURIComponent(category).toLowerCase()}:${encodeURIComponent(key).toLowerCase()}` : key;
}

function equipmentInventoryIdentityForDescription(description, category = "") {
  const key = equipmentInventoryCanonicalKey(description);
  if (!category && key.startsWith("inventario-bodega-")) {
    const id = key.slice("inventario-bodega-".length);
    if (equipmentWarehouseInventoryState.recordsById.has(id)) return `inventario-bodega-${id}`;
  }
  const records = equipmentWarehouseRecordsForDescription(description, category);
  const identities = [...new Set(records.map(equipmentWarehouseRecordIdentity))];
  return identities.length === 1 ? identities[0] : key;
}

function equipmentDescriptionEndsWithConsumable(value) {
  return /(?:^|\s)consumible$/.test(normalizeEquipmentKey(value));
}

function equipmentRowIsConsumable(row) {
  const authoritativeItem = row?.inventorySourceItem?.warehouseRecord?.item || row?.item;
  if (authoritativeItem && window.EquipmentIdentity) return window.EquipmentIdentity.itemType(authoritativeItem) === "consumible";
  const currentType = String(row?.inventorySourceItem?.warehouseRecord?.item?.itemType || row?.item?.itemType || "").trim().toLowerCase();
  if (["equipo", "consumible"].includes(currentType)) return currentType === "consumible";
  if ([
    row?.itemType,
    row?.inventorySourceItem?.itemType,
    row?.inventorySourceItem?.warehouseRecord?.item?.itemType,
    row?.item?.itemType
  ].some((value) => String(value || "").trim().toLowerCase() === "consumible")) return true;
  return [
    row?.inventorySourceItem?.description,
    row?.inventorySourceItem?.warehouseRecord?.item?.name,
    row?.description,
    row?.key,
    row?.item?.name
  ].some(equipmentDescriptionEndsWithConsumable);
}

function equipmentProcurementActionFor(row) {
  if (["COMPRA", "RENTA"].includes(row?.sharedPlanning?.action)) return row.sharedPlanning.action;
  if (row?.procurementPreference === "purchase") return "COMPRA";
  if (row?.procurementChoice === "save") return "GUARDAR";
  if (equipmentRowIsConsumable(row)) return "COMPRA";
  if (row?.procurementChoice === "rent") return "RENTA";
  if (row?.procurementChoice === "purchase") return "COMPRA";
  return equipmentRowIsConsumable(row) ? "COMPRA" : "RENTA";
}

function cleanEquipmentFilePart(value, fallback) {
  const clean = String(value || fallback || "equipo")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean || fallback || "equipo";
}

function formatEquipmentDate(value) {
  if (!value) return "Por definir";
  const [year, month, day] = String(value).split("-");
  if (!year || !month || !day) return value;
  return `${day}/${month}/${year}`;
}

function formatEquipmentDateForFile(value) {
  if (!value) return "Fecha por definir";
  const [year, month, day] = String(value).split("-");
  if (!year || !month || !day) return value;
  return `${day}-${month}-${year}`;
}

function formatEquipmentDateTimeForFile(value) {
  const clean = String(value || "").trim();
  if (!clean) return "Montaje por definir";
  const [datePart, timePart = ""] = clean.split("T");
  const dateLabel = formatEquipmentDateForFile(datePart);
  const [hour, minute] = timePart.split(":");
  return hour && minute ? `${dateLabel} ${hour}-${minute}` : dateLabel;
}

function currentEquipmentDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatEquipmentDateTime(value, fallback = "Por definir") {
  const clean = String(value || "").trim();
  if (!clean) return fallback;
  const [datePart, timePart = ""] = clean.split("T");
  const dateLabel = formatEquipmentDate(datePart);
  const [hour, minute] = timePart.split(":");
  const timeLabel = hour && minute ? `${hour}:${minute}` : "Hora por definir";
  return `${dateLabel} · ${timeLabel}`;
}

function equipmentDateKeyFromDateTime(value) {
  return String(value || "").split("T")[0] || "";
}

function equipmentEventOperationalDateKey(event) {
  return event?.date
    || equipmentDateKeyFromDateTime(equipmentEventSetupAt(event))
    || equipmentDateKeyFromDateTime(event?.equipmentInAt)
    || "";
}

function equipmentDateTimeInputValue(value) {
  const clean = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(clean) ? clean.slice(0, 16) : "";
}

function equipmentEventSetupAt(event) {
  if (event?.setupApplies === false) return "";
  return equipmentDateTimeInputValue(event?.setupAt || event?.mountingAt || event?.phone);
}

function equipmentEventReservationStartAt(event) {
  return event?.setupApplies === false
    ? equipmentDateTimeInputValue(event?.equipmentOutAt || event?.startAt)
    : equipmentEventSetupAt(event) || equipmentDateTimeInputValue(event?.equipmentOutAt);
}

function equipmentEventChronologicalKey(event) {
  const setupAt = equipmentEventReservationStartAt(event);
  const dateKey = event?.date
    || equipmentDateKeyFromDateTime(setupAt)
    || equipmentDateKeyFromDateTime(event?.equipmentInAt)
    || "9999-12-31";
  const sequenceTime = setupAt
    || (event?.date ? `${event.date}T23:59` : "")
    || event?.equipmentInAt
    || "9999-12-31T23:59";
  return `${dateKey}|${sequenceTime}`;
}

function sortEquipmentEventsByDate(events = []) {
  return [...events]
    .map((event, index) => ({ event, index, key: equipmentEventChronologicalKey(event) }))
    .sort((first, second) => first.key.localeCompare(second.key) || first.index - second.index)
    .map(({ event }) => event);
}

function equipmentEventSortDateTime(event) {
  const dateKey = equipmentEventOperationalDateKey(event);
  return equipmentEventReservationStartAt(event) || event?.equipmentInAt || (dateKey ? `${dateKey}T00:00` : "9999-12-31T23:59");
}

function equipmentEventTransferDateTime(event) {
  const setupAt = equipmentEventReservationStartAt(event);
  if (setupAt) return formatEquipmentDateTime(setupAt);
  const dateKey = equipmentEventOperationalDateKey(event);
  return dateKey ? `${formatEquipmentDate(dateKey)} · Hora por definir` : "Fecha y hora por definir";
}

function equipmentEventSetupDateTimeLabel(event) {
  if (event?.setupApplies === false) return "No aplica";
  return formatEquipmentDateTime(equipmentEventSetupAt(event));
}

function equipmentDateOnlyFromDateTime(value) {
  const dateKey = equipmentDateKeyFromDateTime(value);
  return dateKey ? formatEquipmentDate(dateKey) : "Por definir";
}

function equipmentEventDateLabel(event) {
  return event?.date ? formatEquipmentDate(event.date) : "Por definir";
}

function equipmentDateTimeMillis(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(raw)
      || !Number.isFinite(Date.parse(raw))) return Number.NaN;
  const clean = equipmentDateTimeInputValue(raw);
  if (!clean) return Number.NaN;
  const [datePart, timePart] = clean.split("T");
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute] = timePart.split(":").map(Number);
  const parsed = new Date(0);
  parsed.setFullYear(year, month - 1, day);
  parsed.setHours(hour, minute, 0, 0);
  if (parsed.getFullYear() !== year || parsed.getMonth() + 1 !== month || parsed.getDate() !== day
      || parsed.getHours() !== hour || parsed.getMinutes() !== minute) return Number.NaN;
  return parsed.getTime();
}

function equipmentEventUsageWindow(event) {
  const setupAt = equipmentEventReservationStartAt(event);
  const eventDate = String(event?.date || "").trim();
  const returnAt = equipmentDateTimeInputValue(event?.equipmentInAt);
  const startValue = setupAt || (eventDate ? `${eventDate}T00:00` : "");
  let endValue = returnAt || (eventDate ? `${eventDate}T23:59` : "");
  let startMs = equipmentDateTimeMillis(startValue);
  let endMs = equipmentDateTimeMillis(endValue);
  if (Number.isFinite(startMs) && !Number.isFinite(endMs)) {
    endMs = startMs + (24 * 60 * 60 * 1000);
    endValue = "";
  }
  if (!Number.isFinite(startMs) && Number.isFinite(endMs)) {
    startMs = endMs - (24 * 60 * 60 * 1000);
  }
  const chronologyValid = !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs >= startMs;
  const availableAtMs = chronologyValid && Number.isFinite(endMs)
    ? endMs + (EQUIPMENT_TRANSFER_BUFFER_MINUTES * 60 * 1000)
    : Number.NaN;
  return {
    startValue,
    endValue,
    startMs,
    endMs,
    availableAtMs,
    hasExactStart: Boolean(setupAt),
    hasExactEnd: Boolean(returnAt),
    chronologyValid
  };
}

function equipmentEventTimelineValidation(event, options = {}) {
  const requireComplete = Boolean(options?.requireComplete);
  const requireEventHours = Boolean(options?.requireEventHours);
  const allowedMissing = new Set(options?.allowMissingEventHours || []);
  const setupAt = equipmentEventSetupAt(event);
  const setupApplies = event?.setupApplies !== false;
  const operationalStart = equipmentEventReservationStartAt(event);
  const eventDate = String(event?.date || "").trim();
  const equipmentInAt = equipmentDateTimeInputValue(event?.equipmentInAt);
  const missingFields = [];
  const missingKeys = [];
  if (setupApplies && !setupAt) missingFields.push("fecha y hora de montaje");
  if (!setupApplies && !operationalStart) missingFields.push("fecha y hora de inicio del evento o salida del equipo");
  if (!eventDate) missingFields.push("fecha del evento");
  if (!equipmentInAt) missingFields.push("fecha y hora de ingreso del equipo");
  if (setupApplies && !setupAt) missingKeys.push("setupAt");
  if (!setupApplies && !operationalStart) missingKeys.push("startAt");
  if (!eventDate) missingKeys.push("date");
  if (!equipmentInAt) missingKeys.push("equipmentInAt");
  if (requireEventHours && !String(event?.startAt || "").trim() && !allowedMissing.has("startAt")) {
    missingFields.push("fecha y hora de inicio del evento"); missingKeys.push("startAt");
  }
  if (requireEventHours && !String(event?.endAt || "").trim() && !allowedMissing.has("endAt")) {
    missingFields.push("fecha y hora de finalización del evento"); missingKeys.push("endAt");
  }
  if (!setupApplies && (event?.setupAt || event?.mountingAt)) {
    return { valid: false, code: "setup-not-applicable-conflict", title: "Revise el montaje",
      summary: "El evento indica que no requiere montaje y también tiene una fecha de montaje.",
      detail: "Quite la fecha de montaje o indique que sí aplica.", invalidFields: ["setupAt", "setupApplies"] };
  }
  const rawSetupAt = operationalStart || (setupApplies ? event?.setupAt || event?.mountingAt || event?.phone : event?.equipmentOutAt || event?.startAt) || "";
  const rawReturnAt = event?.equipmentInAt || "";
  const setupMs = equipmentDateTimeMillis(rawSetupAt);
  const returnMs = equipmentDateTimeMillis(rawReturnAt);
  const eventStartMs = equipmentDateTimeMillis(event?.startAt);
  const eventEndMs = equipmentDateTimeMillis(event?.endAt);
  if ((rawSetupAt && !Number.isFinite(setupMs)) || (rawReturnAt && !Number.isFinite(returnMs))
      || (operationalStart && equipmentInAt && returnMs < setupMs)) {
    return {
      valid: false,
      code: "return-before-setup",
      title: "Rango de fechas incorrecto",
      summary: setupApplies ? "EL INGRESO DEL EQUIPO NO PUEDE SER ANTERIOR AL MONTAJE." : "EL INGRESO DEL EQUIPO NO PUEDE SER ANTERIOR A SU SALIDA O AL INICIO DEL EVENTO.",
      detail: `Inicio de uso: ${formatEquipmentDateTime(operationalStart)}. Ingreso: ${formatEquipmentDateTime(equipmentInAt)}.`,
      invalidFields: ["setupAt", "equipmentInAt"]
    };
  }
  const orderedTimes = [setupMs, eventStartMs, eventEndMs, returnMs].filter(Number.isFinite);
  if ((event?.startAt && !Number.isFinite(eventStartMs)) || (event?.endAt && !Number.isFinite(eventEndMs))
      || orderedTimes.some((at, index) => index > 0 && at < orderedTimes[index - 1])) {
    return { valid: false, code: "event-hours-outside-operation-range", title: "Revise el horario del evento",
      summary: "El orden debe ser: montaje, inicio del evento, finalización y regreso a bodega.",
      detail: "La finalización del evento y el regreso del equipo son momentos diferentes.",
      invalidFields: ["setupAt", "startAt", "endAt", "equipmentInAt"] };
  }
  const setupDate = equipmentDateKeyFromDateTime(operationalStart);
  const returnDate = equipmentDateKeyFromDateTime(equipmentInAt);
  if (eventDate && (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !Number.isFinite(equipmentDateTimeMillis(`${eventDate}T12:00`))
      || (setupDate && eventDate < setupDate) || (returnDate && eventDate > returnDate))) {
    return {
      valid: false,
      code: "event-outside-operation-range",
      title: "Fecha del evento fuera del rango",
      summary: "EL EVENTO SE LLEVARÁ FUERA DE LAS FECHAS ESTABLECIDAS, LO CUAL GENERA UN ERROR.",
      detail: setupDate && returnDate
        ? `La fecha del evento debe estar entre el montaje del ${formatEquipmentDate(setupDate)} y el ingreso del equipo del ${formatEquipmentDate(returnDate)}.`
        : setupDate ? `La fecha del evento no puede ser anterior al montaje del ${formatEquipmentDate(setupDate)}.`
          : `La fecha del evento no puede ser posterior al ingreso del equipo del ${formatEquipmentDate(returnDate)}.`,
      invalidFields: ["date"]
    };
  }
  if (requireComplete && missingFields.length) {
    return {
      valid: false,
      code: "missing-schedule",
      title: "Complete las fechas operativas",
      summary: `Falta completar: ${missingFields.join(", ")}.`,
      detail: "Estos datos son obligatorios para calcular disponibilidad, renta y trasiego sin errores.",
      invalidFields: [...missingFields, ...missingKeys]
    };
  }
  if (missingFields.length) {
    return { valid: true, incomplete: true, code: "incomplete-schedule", invalidFields: [] };
  }
  return { valid: true, incomplete: false, code: "ok", invalidFields: [] };
}

function formatEquipmentMinutes(totalMinutes) {
  if (!Number.isFinite(totalMinutes)) return "tiempo por definir";
  const absoluteMinutes = Math.max(0, Math.round(Math.abs(totalMinutes)));
  const days = Math.floor(absoluteMinutes / 1440);
  const hours = Math.floor((absoluteMinutes % 1440) / 60);
  const minutes = absoluteMinutes % 60;
  return [days ? `${days} d` : "", hours ? `${hours} h` : "", minutes || (!days && !hours) ? `${minutes} min` : ""]
    .filter(Boolean)
    .join(" ");
}

function equipmentLogisticsPairAnalysis(from, to) {
  const fromWindow = equipmentEventUsageWindow(from);
  const toWindow = equipmentEventUsageWindow(to);
  const rawGapMinutes = Number.isFinite(fromWindow.endMs) && Number.isFinite(toWindow.startMs)
    ? (toWindow.startMs - fromWindow.endMs) / 60000
    : Number.NaN;
  const availableGapMinutes = Number.isFinite(fromWindow.availableAtMs) && Number.isFinite(toWindow.startMs)
    ? (toWindow.startMs - fromWindow.availableAtMs) / 60000
    : Number.NaN;
  const timestampsAvailable = Number.isFinite(rawGapMinutes);
  const timingKnown = timestampsAvailable && fromWindow.hasExactEnd && toWindow.hasExactStart;
  const overlaps = timestampsAvailable && rawGapMinutes < 0;
  const tight = timestampsAvailable && rawGapMinutes >= 0 && rawGapMinutes < EQUIPMENT_TRANSFER_BUFFER_MINUTES;
  const returnDateKey = equipmentDateKeyFromDateTime(fromWindow.endValue);
  const destinationSetupDateKey = equipmentDateKeyFromDateTime(toWindow.startValue);
  const sameDayTurnaround = timingKnown
    && Boolean(returnDateKey)
    && returnDateKey === destinationSetupDateKey;
  const rentApplies = overlaps || tight;
  return {
    from,
    to,
    fromWindow,
    toWindow,
    rawGapMinutes,
    availableGapMinutes,
    timingKnown,
    overlaps,
    tight,
    sameDayTurnaround,
    rentApplies
  };
}

function equipmentScheduleAnalysis(events = activeEquipmentEvents()) {
  const orderedEvents = sortEquipmentEventsByDate(events).filter(Boolean);
  const pairs = orderedEvents.slice(0, -1).map((event, index) => (
    equipmentLogisticsPairAnalysis(event, orderedEvents[index + 1])
  ));
  const rankedPairs = [...pairs].sort((first, second) => {
    if (first.rentApplies !== second.rentApplies) return first.rentApplies ? -1 : 1;
    const firstGap = Number.isFinite(first.rawGapMinutes) ? first.rawGapMinutes : Number.POSITIVE_INFINITY;
    const secondGap = Number.isFinite(second.rawGapMinutes) ? second.rawGapMinutes : Number.POSITIVE_INFINITY;
    return firstGap - secondGap;
  });
  return {
    events: orderedEvents,
    pairs,
    focusPair: rankedPairs[0] || null,
    rentApplies: pairs.some((pair) => pair.rentApplies),
    timingIncomplete: pairs.some((pair) => !pair.timingKnown)
  };
}

function equipmentTransferredRouteQuantity(row, events = []) {
  return Math.max(
    0,
    ...events.map((event) => Number(row.eventQuantities.get(event.id)) || 0)
  );
}

function equipmentTransferLegKey(fromId, toId) {
  return `${String(fromId || "")}::${String(toId || "")}`;
}

function normalizeEquipmentTransferLegSelections(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([legKey, selections]) => [
    String(legKey || ""),
    (Array.isArray(selections) ? selections : [])
      .map((selection) => ({
        identity: equipmentInventoryIdentityForDescription(selection?.identity),
        quantity: Math.max(0, Math.floor(Number(selection?.quantity) || 0))
      }))
      .filter((selection) => selection.identity && selection.quantity > 0)
  ]).filter(([legKey]) => legKey));
}

function normalizeEquipmentTransferLegOptions(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).map(([key, option]) => [
    key, { backlineOnly: option?.backlineOnly === true }
  ]));
}

function equipmentEventIsSundayFunday(event) {
  const ids = Array.isArray(event?.serviceIds) ? event.serviceIds : [event?.serviceId];
  return ids.some((id) => /\bsunday[\s-]+funday\b/i.test(`${id || ""} ${equipmentServices[id]?.name || ""}`))
    || /\bsunday\s+funday\b/i.test(String(event?.serviceName || ""));
}

function equipmentTransferBacklineOnly(route, from, to) {
  return equipmentEventIsSundayFunday(from)
    && route?.legOptions?.[equipmentTransferLegKey(from?.id, to?.id)]?.backlineOnly === true;
}

function equipmentEventBacklineQuantities(event) {
  const quantities = new Map();
  const categories = equipmentFallbackCategoryMap(sectionsForEquipmentEvent(event));
  // Use only the event's current sections, never a historical equipment list.
  sectionsForEquipmentEvent(event).forEach((section) => {
    if (!/\bback\s*line\b/.test(normalizeEquipmentKey(section.title))) return;
    (section.items || []).forEach((rawItem) => {
      const item = normalizeEquipmentItem(rawItem);
      const records = equipmentWarehouseRecordsForItem(item, section);
      const identity = records.length === 1 ? equipmentWarehouseRecordIdentity(records[0])
        : equipmentFallbackIdentityForItem(item, section, categories);
      if (identity) quantities.set(identity, (quantities.get(identity) || 0) + Math.max(0, Number(item.quantity) || 0));
    });
  });
  return quantities;
}

function equipmentTransferCandidatesForLeg(route, from, to, comparisonRows) {
  const candidates = equipmentTransferredItemsBetweenEvents(from, to, comparisonRows);
  if (!equipmentTransferBacklineOnly(route, from, to)) return candidates;
  const backline = equipmentEventBacklineQuantities(from);
  return candidates.map((item) => ({
    ...item, quantity: Math.min(item.quantity, backline.get(item.identity) || 0)
  })).filter((item) => item.quantity > 0);
}

// Resolve selections once for all routes. Summary, editor and PDF use this same
// plan, so the same origin units cannot be assigned to two different routes.
function equipmentEffectiveTransferRoutes(transferRoutes, comparisonRows) {
  const outgoing = new Map();
  const incoming = new Map();
  return transferRoutes.map((entry) => {
    const { route, events } = entry;
    const legSelections = {};
    events.slice(0, -1).forEach((from, index) => {
      const to = events[index + 1];
      const candidates = equipmentTransferredItemsBetweenEvents(from, to, comparisonRows);
      const items = equipmentSelectedTransferredItemsBetweenEvents(route, from, to, candidates);
      legSelections[equipmentTransferLegKey(from.id, to.id)] = items.map((item) => {
        const outKey = JSON.stringify([from.id, item.identity]);
        const inKey = JSON.stringify([to.id, item.identity]);
        const quantity = Math.max(0, Math.min(
          item.quantity,
          item.fromQuantity - (outgoing.get(outKey) || 0),
          item.toQuantity - (incoming.get(inKey) || 0)
        ));
        outgoing.set(outKey, (outgoing.get(outKey) || 0) + quantity);
        incoming.set(inKey, (incoming.get(inKey) || 0) + quantity);
        return { identity: item.identity, quantity };
      }).filter((item) => item.quantity > 0);
    });
    return { ...entry, route: { ...route, legSelections } };
  });
}

function createEquipmentSummaryTransferRoute(eventIds = [], routeId = "", legSelections = {}, legOptions = {}, automatic = false) {
  return {
    id: routeId || `transfer-route-${Date.now()}-${equipmentTransferRouteCounter++}`,
    eventIds: [...new Set((Array.isArray(eventIds) ? eventIds : []).map(String).filter(Boolean))],
    legSelections: normalizeEquipmentTransferLegSelections(legSelections),
    legOptions: normalizeEquipmentTransferLegOptions(legOptions),
    automatic: automatic === true
  };
}

// Build the plan while calculating the summary, not only after the transfer
// editor has been opened. Keep route objects (including explicit [] selections)
// when dates temporarily become incompatible, so a redraw never undoes a click.
function syncEquipmentAutomaticTransferRoutes(events, comparisonRows) {
  if (equipmentState.summaryTransferAutomatic === false) return;
  const previous = equipmentState.summaryTransferRoutes;
  if (previous.some((route) => !route.automatic && route.eventIds.length)) return;
  const eventIds = new Set(events.map((event) => event.id));
  const routes = previous.filter((route) => route.automatic
    && route.eventIds.length === 2 && route.eventIds.every((id) => eventIds.has(id)));
  routes.forEach((route) => { route.automaticActive = false; });
  const ordered = sortEquipmentEventsByDate(events);
  ordered.slice(0, -1).forEach((from, index) => {
    const to = ordered[index + 1];
    if (![from, to].every((event) => equipmentEventTimelineValidation(event, { requireComplete: true }).valid)) return;
    const timing = equipmentLogisticsPairAnalysis(from, to);
    // Do not silently approve simultaneous events, unknown times or a turnaround
    // shorter than the existing two-hour rule. These retain the manual decision.
    if (!timing.timingKnown || timing.rentApplies) return;
    if (!equipmentTransferredItemsBetweenEvents(from, to, comparisonRows).length) return;
    let route = routes.find((item) => item.eventIds[0] === from.id && item.eventIds[1] === to.id);
    if (!route) {
      route = createEquipmentSummaryTransferRoute([from.id, to.id], "", {}, {}, true);
      routes.push(route);
    }
    route.automaticActive = true;
  });
  equipmentState.summaryTransferRoutes = routes;
  const activeRoutes = routes.filter((route) => route.automaticActive);
  equipmentState.summaryTransferEnabled = activeRoutes.length > 0;
  if (!activeRoutes.some((route) => route.id === equipmentState.activeSummaryTransferRouteId)) {
    equipmentState.activeSummaryTransferRouteId = activeRoutes[0]?.id || "";
  }
}

function cleanupEquipmentSummaryTransferRoutes(events = activeEquipmentEvents()) {
  const availableIds = new Set(events.map((event) => event.id));
  equipmentState.summaryTransferRoutes = (Array.isArray(equipmentState.summaryTransferRoutes)
    ? equipmentState.summaryTransferRoutes
    : [])
    .map((route) => {
      const eventIds = [...new Set((Array.isArray(route?.eventIds) ? route.eventIds : [])
        .map(String)
        .filter((eventId) => availableIds.has(eventId)))];
      const validLegKeys = new Set(eventIds.slice(0, -1).map((eventId, index) => (
        equipmentTransferLegKey(eventId, eventIds[index + 1])
      )));
      const legSelections = Object.fromEntries(Object.entries(normalizeEquipmentTransferLegSelections(route?.legSelections))
        .filter(([legKey]) => validLegKeys.has(legKey)));
      const normalizedRoute = route && typeof route === "object"
        ? route
        : createEquipmentSummaryTransferRoute();
      normalizedRoute.id = String(normalizedRoute.id || "")
        || `transfer-route-${Date.now()}-${equipmentTransferRouteCounter++}`;
      normalizedRoute.eventIds = eventIds;
      normalizedRoute.legSelections = legSelections;
      normalizedRoute.legOptions = Object.fromEntries(Object.entries(normalizeEquipmentTransferLegOptions(route?.legOptions))
        .filter(([legKey]) => validLegKeys.has(legKey)));
      return normalizedRoute;
    });
  if (equipmentState.summaryTransferEnabled && !equipmentState.summaryTransferRoutes.length) {
    equipmentState.summaryTransferRoutes.push(createEquipmentSummaryTransferRoute());
  }
  const activeRouteExists = equipmentState.summaryTransferRoutes.some(
    (route) => route.id === equipmentState.activeSummaryTransferRouteId
  );
  if (!activeRouteExists) {
    equipmentState.activeSummaryTransferRouteId = equipmentState.summaryTransferRoutes[0]?.id || "";
  }
}

function equipmentActiveSummaryTransferRoute(events = activeEquipmentEvents()) {
  cleanupEquipmentSummaryTransferRoutes(events);
  const routes = equipmentState.summaryTransferRoutes.filter((route) => route.automaticActive !== false);
  return routes.find((route) => route.id === equipmentState.activeSummaryTransferRouteId) || routes[0] || null;
}

function equipmentTransferRouteEvents(route, events = activeEquipmentEvents()) {
  if (!route) return [];
  const eventsById = new Map(events.map((event) => [event.id, event]));
  return route.eventIds.map((eventId) => eventsById.get(eventId)).filter(Boolean);
}

function equipmentSummaryTransferRoutesWithEvents(events = activeEquipmentEvents(), validOnly = false) {
  cleanupEquipmentSummaryTransferRoutes(events);
  return equipmentState.summaryTransferRoutes
    .filter((route) => route.automaticActive !== false)
    .map((route, index) => ({
      route,
      index,
      events: equipmentTransferRouteEvents(route, events)
    }))
    .filter((entry) => !validOnly || entry.events.length >= 2);
}

function equipmentPairHasConfiguredTransfer(from, to, events = activeEquipmentEvents()) {
  if (!from?.id || !to?.id || !equipmentState.summaryTransferEnabled) return false;
  return equipmentSummaryTransferRoutesWithEvents(events, true).some(({ events: routeEvents }) => (
    routeEvents.slice(0, -1).some((routeEvent, index) => (
      routeEvent.id === from.id && routeEvents[index + 1]?.id === to.id
    ))
  ));
}

function equipmentHasConfiguredTransferRoutes(events = activeEquipmentEvents()) {
  return equipmentState.summaryTransferEnabled
    && equipmentSummaryTransferRoutesWithEvents(events, true).length > 0;
}

function equipmentSummaryRowIdentity(row) {
  if (row?.procurementChoice) return row.matchKey || `extra-${row.procurementChoice}:${equipmentInventoryCanonicalKey(row.description)}`;
  const record = equipmentWarehouseInventoryRecordFor(row);
  return equipmentWarehouseRecordIdentity(record)
    || (row?.warehouseInventoryId ? `pendiente:${row.warehouseInventoryId}:${equipmentInventoryCanonicalKey(row.description)}:${equipmentInventoryCanonicalKey(row.categoryTitle)}` : row?.matchKey)
    || equipmentInventoryIdentityForDescription(row?.inventorySourceItem?.description || row?.description || row?.key, row?.categoryTitle || "");
}

function equipmentTransferSelectedQuantity(route, from, to, identity) {
  const legKey = equipmentTransferLegKey(from?.id, to?.id);
  const selections = normalizeEquipmentTransferLegSelections(route?.legSelections)?.[legKey] || [];
  return selections
    .filter((selection) => selection.identity === identity)
    .reduce((total, selection) => total + (Number(selection.quantity) || 0), 0);
}

function equipmentTransferInboundStats(row, eventId, transferRoutes) {
  const identity = equipmentSummaryRowIdentity(row);
  let quantity = 0;
  let adjustmentQuantity = 0;
  const routeIds = new Set();
  transferRoutes.forEach(({ route, events: routeEvents }) => {
    routeEvents.slice(0, -1).forEach((from, index) => {
      const to = routeEvents[index + 1];
      if (to.id !== eventId) return;
      const selectedQuantity = equipmentTransferSelectedQuantity(route, from, to, identity);
      if (selectedQuantity <= 0) return;
      quantity += selectedQuantity;
      // Automatic routes follow non-overlapping schedules. Reuse is already
      // included in the peak calculation; subtracting it again hides shortages.
      if (!route.automatic) adjustmentQuantity += selectedQuantity;
      routeIds.add(route.id);
    });
  });
  return { quantity, adjustmentQuantity, routeIds };
}

function equipmentPeakRequiredQuantity(row, events, transferRoutes = [], applyTransfers = true) {
  if (equipmentRowIsConsumable(row)) {
    return {
      quantity: events.reduce(
        (total, event) => total + Math.max(0, Number(row.eventQuantities.get(event.id)) || 0),
        0
      ),
      appliedRouteIds: new Set()
    };
  }
  const points = [];
  let quantityWithoutDates = 0;
  const appliedRouteIds = new Set();
  events.forEach((event) => {
    const eventQuantity = Math.max(0, Number(row.eventQuantities.get(event.id)) || 0);
    if (!eventQuantity) return;
    if (!equipmentEventTimelineValidation(event, { requireComplete: true }).valid) {
      quantityWithoutDates += eventQuantity;
      return;
    }
    const inbound = applyTransfers
      ? equipmentTransferInboundStats(row, event.id, transferRoutes)
      : { quantity: 0, adjustmentQuantity: 0, routeIds: new Set() };
    const effectiveQuantity = Math.max(0, eventQuantity - inbound.adjustmentQuantity);
    if (inbound.quantity > 0) inbound.routeIds.forEach((routeId) => appliedRouteIds.add(routeId));
    if (!effectiveQuantity) return;
    const usage = equipmentEventUsageWindow(event);
    if (!Number.isFinite(usage.startMs) || !Number.isFinite(usage.availableAtMs)) {
      quantityWithoutDates += effectiveQuantity;
      return;
    }
    points.push({ time: usage.startMs, delta: effectiveQuantity, order: 1 });
    points.push({ time: usage.availableAtMs, delta: -effectiveQuantity, order: 0 });
  });
  points.sort((first, second) => first.time - second.time || first.order - second.order);
  let current = quantityWithoutDates;
  let peak = current;
  points.forEach((point) => {
    current += point.delta;
    peak = Math.max(peak, current);
  });
  return { quantity: Math.max(0, peak), appliedRouteIds };
}

function equipmentTransferAdjustedQuantity(row, events, transferRoutes) {
  const result = equipmentPeakRequiredQuantity(row, events, transferRoutes, true);
  return { quantity: result.quantity, appliedRouteCount: result.appliedRouteIds.size };
}

function equipmentEventReturnDateTime(event) {
  if (event?.equipmentInAt) return formatEquipmentDateTime(event.equipmentInAt);
  const dateKey = equipmentEventOperationalDateKey(event);
  return dateKey ? `${formatEquipmentDate(dateKey)} · Hora por definir` : "Fecha y hora por definir";
}

function equipmentNormalizeServiceIds(value) {
  const values = value instanceof Set ? [...value] : Array.isArray(value) ? value : [value];
  const seen = new Set();
  return values
    .map((serviceId) => String(serviceId || "").trim())
    .filter((serviceId) => {
      if (!serviceId || !equipmentServices[serviceId] || seen.has(serviceId)) return false;
      seen.add(serviceId);
      return true;
    });
}

function selectedEquipmentServiceIds() {
  const selectedIds = equipmentNormalizeServiceIds(equipmentState.selectedServiceIds);
  if (selectedIds.length) return selectedIds;
  return equipmentNormalizeServiceIds(equipmentState.selectedServiceId);
}

function sameEquipmentServiceIds(firstIds, secondIds) {
  const first = equipmentNormalizeServiceIds(firstIds);
  const second = equipmentNormalizeServiceIds(secondIds);
  return first.length === second.length && first.every((serviceId, index) => serviceId === second[index]);
}

function updateNativeEquipmentServiceSelect() {
  const serviceSelect = equipmentQuery("#equipmentServiceSelect");
  if (!serviceSelect) return;
  const selectedIds = new Set(selectedEquipmentServiceIds());
  [...serviceSelect.options].forEach((option) => {
    option.selected = selectedIds.has(option.value);
  });
}

function populateNativeEquipmentServiceSelect() {
  const serviceSelect = equipmentQuery("#equipmentServiceSelect");
  if (!serviceSelect) return;
  serviceSelect.replaceChildren();
  const placeholder = new Option("Seleccione servicios", "", true, false);
  placeholder.disabled = true;
  serviceSelect.add(placeholder);
  equipmentServiceGroups.forEach((group) => {
    const optionGroup = document.createElement("optgroup");
    optionGroup.label = group.label;
    group.serviceIds.forEach((serviceId) => {
      const service = equipmentServices[serviceId];
      if (service) optionGroup.append(new Option(service.name, serviceId, false, false));
    });
    if (optionGroup.children.length) serviceSelect.append(optionGroup);
  });
  updateNativeEquipmentServiceSelect();
}

function equipmentServiceRequiresDjAudio(serviceId) {
  return equipmentServiceGroups.some((group) => normalizeEquipmentKey(group.label) === "dj"
    && group.serviceIds?.includes(serviceId) && Boolean(equipmentServices[serviceId]));
}

function equipmentDjAudioServices() {
  const group = equipmentServiceGroups.find((entry) => normalizeEquipmentKey(entry.label) === "audio");
  return (group?.serviceIds || []).filter((serviceId) => equipmentServices[serviceId])
    .map((serviceId) => ({ serviceId, service: equipmentServices[serviceId] }));
}

function cloneEquipmentDjAudioSelections(value = {}, serviceIds = null) {
  const selectedIds = serviceIds === null ? null : new Set(equipmentNormalizeServiceIds(serviceIds));
  const audioIds = new Set(equipmentDjAudioServices().map((entry) => entry.serviceId));
  return Object.fromEntries(Object.entries(value && typeof value === "object" && !Array.isArray(value) ? value : {})
    .filter(([serviceId, audioId]) => equipmentServiceRequiresDjAudio(serviceId)
      && (!selectedIds || selectedIds.has(serviceId)) && audioIds.has(audioId)));
}

function requestEquipmentDjAudioChoice(serviceId) {
  const dialog = equipmentQuery("#equipmentDjAudioDialog");
  const choices = equipmentDjAudioServices();
  if (!dialog || equipmentDjAudioDecision || !equipmentServiceRequiresDjAudio(serviceId) || !choices.length) return Promise.resolve(null);
  const previousFocus = document.activeElement;
  const selectedAudioId = equipmentState.djAudioSelections[serviceId] || "";
  equipmentQuery("#equipmentDjAudioTitle").textContent = `Elige el audio para ${equipmentServices[serviceId].name}`;
  const host = equipmentQuery("#equipmentDjAudioChoices");
  host.innerHTML = choices.map(({ serviceId: audioId, service }) => {
    const selected = audioId === selectedAudioId;
    const preview = (service.mainSections || []).flatMap((section) => section.items || []).map((item) => {
      const normalized = normalizeEquipmentItem(item);
      return `<span>${escapeEquipmentHtml(normalized.quantity)} · ${escapeEquipmentHtml(normalized.description)}</span>`;
    }).join("");
    return `<button type="button" class="equipment-dj-audio-choice${selected ? " is-active" : ""}" data-equipment-dj-audio-choice="${escapeEquipmentHtml(audioId)}" aria-pressed="${selected}"><strong>${escapeEquipmentHtml(service.name)}</strong><span class="equipment-dj-audio-preview">${preview}</span>${selected ? '<small>Audio seleccionado</small>' : ""}</button>`;
  }).join("");
  return new Promise((resolve) => {
    equipmentDjAudioDecision = { serviceId, resolve, previousFocus };
    host.querySelectorAll("[data-equipment-dj-audio-choice]").forEach((button) => {
      button.addEventListener("click", () => resolveEquipmentDjAudioDecision(button.dataset.equipmentDjAudioChoice));
    });
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    const buttons = [...host.querySelectorAll("[data-equipment-dj-audio-choice]")];
    (buttons.find((button) => button.dataset.equipmentDjAudioChoice === selectedAudioId) || buttons[0])?.focus();
  });
}

function resolveEquipmentDjAudioDecision(audioId = null) {
  const pending = equipmentDjAudioDecision;
  if (!pending) return;
  equipmentDjAudioDecision = null;
  const dialog = equipmentQuery("#equipmentDjAudioDialog");
  if (typeof dialog?.close === "function" && dialog.open) dialog.close();
  else dialog?.removeAttribute("open");
  const validId = equipmentDjAudioServices().some((entry) => entry.serviceId === audioId) ? audioId : null;
  pending.resolve(validId);
  // Service selection redraws its buttons after resolving the choice.
  Promise.resolve().then(() => {
    if (equipmentDjAudioDecision) return;
    const target = pending.previousFocus?.isConnected ? pending.previousFocus
      : [...document.querySelectorAll("[data-equipment-change-dj-audio], [data-equipment-service-option]")]
        .find((button) => (button.dataset.equipmentChangeDjAudio || button.dataset.equipmentServiceOption) === pending.serviceId);
    (target || equipmentQuery("#equipmentServiceSelect"))?.focus();
  });
}

async function changeEquipmentDjAudio(serviceId) {
  if (equipmentDjServiceSelectionBusy || !selectedEquipmentServiceIds().includes(serviceId)) return false;
  equipmentDjServiceSelectionBusy = true;
  try {
    const audioId = await requestEquipmentDjAudioChoice(serviceId);
    if (!audioId) return false;
    if (equipmentState.djAudioSelections[serviceId] !== audioId) markEquipmentSharedDirty();
    equipmentState.djAudioSelections = { ...equipmentState.djAudioSelections, [serviceId]: audioId };
    renderEquipmentModule();
    return true;
  } finally {
    equipmentDjServiceSelectionBusy = false;
  }
}

function equipmentDjSourceAudioSection(section) {
  return normalizeEquipmentKey(String(section?.title || "").split("/").at(-1)) === "audio";
}

function serviceWithEquipmentAudioOption(serviceId) {
  const service = equipmentServices[serviceId] || null;
  if (!service) return null;
  const baseService = {
    ...service,
    id: serviceId,
    serviceId
  };
  if (equipmentServiceRequiresDjAudio(serviceId)) {
    const audioId = cloneEquipmentDjAudioSelections(equipmentState.djAudioSelections)[serviceId];
    const audioService = equipmentServices[audioId];
    if (!audioService) return baseService;
    return {
      ...baseService,
      mainSections: (service.mainSections || []).flatMap((section) => equipmentDjSourceAudioSection(section)
        ? (audioService.mainSections || []).map((audioSection, index) => ({
          ...audioSection,
          id: `dj-audio:${serviceId}:${audioId}:${audioSection.id || index}`,
          inventoryCategory: audioSection.inventoryCategory || audioSection.title,
          title: audioSection.title === audioService.name ? audioService.name : `${audioService.name} / ${audioSection.title}`
        }))
        : [section])
    };
  }
  if (!service.audioOptions) return baseService;
  const audioType = service.audioOptions[equipmentState.djAudioType] ? equipmentState.djAudioType : "qsc";
  const audioOption = service.audioOptions?.[audioType] || service.audioOptions?.qsc;
  return {
    ...baseService,
    mainSections: (service.mainSections || []).map((section) => {
      if (!section.audioVariant || !audioOption) return section;
      return {
        ...section,
        id: `${section.id || "audio"}-${audioType}`,
        title: `AUDIO - ${audioOption.label}`,
        items: audioOption.items
      };
    })
  };
}

function currentEquipmentServices() {
  return selectedEquipmentServiceIds()
    .map(serviceWithEquipmentAudioOption)
    .filter(Boolean);
}

function equipmentServicesLabel(services = currentEquipmentServices(), fallback = "Seleccione un servicio") {
  if (!services.length) return fallback;
  if (services.length === 1) return services[0].name;
  return services.map((service) => service.name).join(" + ");
}

function currentEquipmentService() {
  const services = currentEquipmentServices();
  if (!services.length) return equipmentState.documentSections.length ? {
    id: "document-import",
    serviceId: "",
    name: equipmentState.documentServiceName || "Cuadro importado",
    documentOnly: true,
    mainSections: equipmentState.documentSections,
    extras: []
  } : null;
  if (services.length === 1) return services[0];
  return {
    id: "multiple-services",
    serviceId: "multiple-services",
    name: equipmentServicesLabel(services, "Cuadro de equipo"),
    source: services.map((service) => service.source || service.name).join(" / "),
    mainSections: [],
    extras: []
  };
}

function equipmentExtraSelectionKey(serviceId, extraId) {
  return `${serviceId || "servicio"}::${extraId || "extra"}`;
}

function isEquipmentExtraSelected(serviceId, extraId, allowLegacyId = false) {
  const key = equipmentExtraSelectionKey(serviceId, extraId);
  return equipmentState.selectedExtraIds.has(key) || (allowLegacyId && equipmentState.selectedExtraIds.has(extraId));
}

function setEquipmentServiceSelection(serviceIds, options = {}) {
  const normalizedIds = equipmentNormalizeServiceIds(serviceIds);
  equipmentState.selectedServiceIds = new Set(normalizedIds);
  equipmentState.selectedServiceId = normalizedIds[0] || "";
  if (options.clearExtras) equipmentState.selectedExtraIds.clear();
  updateNativeEquipmentServiceSelect();
  const selectedServices = currentEquipmentServices();
  const hasCurrentAudioType = selectedServices.some((service) => service.audioOptions?.[equipmentState.djAudioType]);
  if (!hasCurrentAudioType) equipmentState.djAudioType = "qsc";
}

function renderEquipmentServicePicker() {
  const host = equipmentQuery("#equipmentServicePicker");
  if (!host) return;
  const selectedIds = new Set(selectedEquipmentServiceIds());
  const selectedServices = currentEquipmentServices();
  const selectedLabel = selectedIds.size
    ? selectedIds.size === 1
      ? equipmentServicesLabel(selectedServices, "1 servicio seleccionado")
      : `${selectedIds.size} servicios seleccionados`
    : "Seleccione servicios";
  const groupsHtml = equipmentServiceGroups
    .map((group) => {
      const services = group.serviceIds
        .map((serviceId) => ({ serviceId, service: equipmentServices[serviceId] }))
        .filter((entry) => entry.service);
      if (!services.length) return "";
      const groupHasSelectedService = services.some((entry) => selectedIds.has(entry.serviceId));
      const openAttribute = groupHasSelectedService ? " open" : "";
      const options = services
        .map(({ serviceId, service }) => {
          const isActive = selectedIds.has(serviceId);
          const activeClass = isActive ? " is-active" : "";
          return `
            <button class="equipment-service-option${activeClass}" type="button" aria-pressed="${isActive ? "true" : "false"}" data-equipment-service-option="${escapeEquipmentHtml(serviceId)}">
              <span>${escapeEquipmentHtml(service.name)}</span>
            </button>`;
        })
        .join("");
      return `
        <details class="equipment-service-group"${openAttribute}>
          <summary>${escapeEquipmentHtml(group.label)}</summary>
          <div class="equipment-service-options">${options}</div>
        </details>`;
    })
    .join("");
  const menuOpenAttribute = equipmentState.servicePickerOpen ? " open" : "";
  host.innerHTML = `
    <details class="equipment-service-menu" data-equipment-service-menu${menuOpenAttribute}>
      <summary class="equipment-service-menu-summary">
        <span>Tipo de Servicio</span>
        <small>${escapeEquipmentHtml(selectedLabel)}</small>
      </summary>
      <div class="equipment-service-menu-content">${groupsHtml}</div>
    </details>`;
  host.querySelector("[data-equipment-service-menu]")?.addEventListener("toggle", (event) => {
    equipmentState.servicePickerOpen = event.currentTarget.open;
  });
  host.querySelectorAll("[data-equipment-service-option]").forEach((button) => {
    button.addEventListener("click", () => toggleEquipmentService(button.dataset.equipmentServiceOption || ""));
  });
}

async function applyEquipmentUserServiceSelection(serviceIds) {
  if (equipmentDjServiceSelectionBusy) {
    updateNativeEquipmentServiceSelect();
    return false;
  }
  const normalizedIds = equipmentNormalizeServiceIds(serviceIds);
  const selectedIds = new Set(selectedEquipmentServiceIds());
  const newlySelectedDjIds = normalizedIds.filter((serviceId) => !selectedIds.has(serviceId) && equipmentServiceRequiresDjAudio(serviceId));
  // A native multiple select already reflects its proposed values. Keep it at the
  // committed selection while a dialog is open, since module renders read it.
  updateNativeEquipmentServiceSelect();
  equipmentDjServiceSelectionBusy = true;
  try {
    const selections = cloneEquipmentDjAudioSelections(equipmentState.djAudioSelections, normalizedIds);
    for (const serviceId of newlySelectedDjIds) {
      const audioId = await requestEquipmentDjAudioChoice(serviceId);
      if (!audioId) return false;
      selections[serviceId] = audioId;
    }
    equipmentState.djAudioSelections = selections;
    setEquipmentServiceSelection(normalizedIds, { clearExtras: true });
    markEquipmentSharedDirty();
    equipmentState.deletedStack = [];
    equipmentState.activeWindow = "review";
    renderEquipmentModule();
    return true;
  } finally {
    equipmentDjServiceSelectionBusy = false;
    updateNativeEquipmentServiceSelect();
  }
}

function toggleEquipmentService(serviceId) {
  if (!equipmentServices[serviceId]) return;
  const selectedIds = new Set(selectedEquipmentServiceIds());
  if (selectedIds.has(serviceId)) {
    selectedIds.delete(serviceId);
  } else {
    selectedIds.add(serviceId);
  }
  return applyEquipmentUserServiceSelection([...selectedIds]);
}

function selectEquipmentService(serviceId = "") {
  const serviceSelect = equipmentQuery("#equipmentServiceSelect");
  const selectedIds = serviceSelect?.multiple
    ? [...serviceSelect.selectedOptions].map((option) => option.value)
    : [serviceId || serviceSelect?.value || ""];
  return applyEquipmentUserServiceSelection(selectedIds);
}

function syncSelectedEquipmentService() {
  const serviceSelect = equipmentQuery("#equipmentServiceSelect");
  if (!serviceSelect) return;
  const selectedIds = serviceSelect.multiple
    ? [...serviceSelect.selectedOptions].map((option) => option.value)
    : [serviceSelect.value];
  if (sameEquipmentServiceIds(selectedIds, selectedEquipmentServiceIds())) return;
  setEquipmentServiceSelection(selectedIds);
}

function equipmentSectionKey(section, index, scope, serviceId = "") {
  const servicePrefix = serviceId ? `${serviceId}-` : "";
  return `${servicePrefix}${scope}-${section.id || normalizeEquipmentKey(section.title) || index}`;
}

function equipmentItemKey(sectionKey, itemIndex) {
  return `${sectionKey}-item-${itemIndex}`;
}

function normalizeEquipmentItem(item) {
  if (Array.isArray(item)) {
    return {
      id: "",
      quantity: item[0],
      description: item[1],
      editable: false,
      manual: false
    };
  }
  const { stockIngressSourceId: transientIngress, ...preserved } = JSON.parse(JSON.stringify(item || {}));
  return {
    ...preserved,
    id: item.id || "",
    quantity: item.quantity,
    description: item.description,
    ...equipmentItemInventoryMetadata(item),
    ...(Number.isInteger(item.sourceItemIndex) ? { sourceItemIndex: item.sourceItemIndex } : {}),
    editable: item.editable !== false,
    manual: Boolean(item.manual)
  };
}

function equipmentReusableTemplateItemMetadata(raw, section = {}) {
  const metadata = equipmentItemInventoryMetadata(raw);
  // Locked event snapshots use document sections and never enter this service
  // path. An explicit template selection resolves items without a physical ID.
  if (section.importSource?.personalized !== true || raw?.warehouseInventoryId
      || !equipmentWarehouseInventoryState.loaded) return metadata;
  const key = equipmentPurchaseLinkDescriptionKey(raw?.description);
  if (!key) return metadata;
  let matches = equipmentWarehouseInventoryState.records.filter(record => !record.item?.archived
    && equipmentPurchaseLinkDescriptionKey(record.item?.name) === key);
  if (matches.length > 1) {
    const category = equipmentPurchaseLinkDescriptionKey(raw?.inventoryCategory || section.inventoryCategory || section.title);
    matches = matches.filter(record => equipmentPurchaseLinkDescriptionKey(record.item?.category) === category);
  }
  if (matches.length !== 1) return metadata;
  const record = matches[0];
  if (metadata.procurementChoice === "purchase") metadata.procurementPreference = "purchase";
  delete metadata.procurementChoice;
  return { ...metadata, warehouseInventoryId: record.id, inventoryCategory: record.item.category,
    itemType: record.item.itemType || (record.consumable ? "consumible" : "equipo") };
}

function editableEquipmentItems(section, sectionKey) {
  const sourceItems = (section.items || [])
    .map((raw, itemIndex) => {
      const original = normalizeEquipmentItem(raw);
      const id = equipmentItemKey(sectionKey, itemIndex);
      const override = equipmentState.itemOverrides.get(id) || {};
      const sameDescription = !Object.hasOwn(override, "description") || equipmentPurchaseLinkDescriptionKey(override.description) === equipmentPurchaseLinkDescriptionKey(original.description);
      return {
        id,
        quantity: override.quantity ?? original.quantity,
        description: override.description ?? original.description,
        ...(sameDescription ? equipmentReusableTemplateItemMetadata(original, section) : {}),
        ...(Array.isArray(raw?.notes) ? { notes: [...raw.notes] } : {}),
        ...(Array.isArray(raw?.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(raw.sourceCells)) } : {}),
        ...equipmentItemInventoryMetadata(override),
        ...(Array.isArray(section.rows) ? { sourceItemIndex: itemIndex } : {}),
        editable: true,
        manual: false
      };
    })
    .filter((item) => !equipmentState.removedItemIds.has(item.id));
  const addedItems = cloneEquipmentSnapshotItems(equipmentState.sectionAddedItems.get(sectionKey) || [])
    .map((item) => ({ ...item, editable: true, manual: true }));
  return [...sourceItems, ...addedItems];
}

function manualMainSectionsForTable() {
  const legacySection = equipmentState.manualMainItems.length
    ? [
        {
          id: "equipo-manual",
          title: "Extras",
          manualSection: true,
          items: equipmentState.manualMainItems.map((item) => ({
            ...item,
            editable: true,
            manual: true
          }))
        }
      ]
    : [];
  const manualSections = equipmentState.manualMainSections
    .filter((section) => section.title || section.items.length)
    .map((section) => ({
      id: section.id,
      title: normalizeEquipmentKey(section.title) === "equipo agregado manualmente" ? "Extras" : section.title || "Extras",
      manualSection: true,
      items: section.items.map((item) => ({
        ...item,
        editable: true,
        manual: true
      }))
    }));
  return [...legacySection, ...manualSections];
}

function ensureManualMainSection() {
  const subtitleInput = equipmentQuery("#equipmentManualSubtitle");
  const pendingTitle = subtitleInput?.value.trim() || "";
  if (pendingTitle && equipmentState.manualMainSections.at(-1)?.title !== pendingTitle) {
    equipmentState.manualMainSections.push({
      id: `manual-section-${Date.now()}-${equipmentManualSectionCounter++}`,
      title: pendingTitle,
      items: []
    });
  }
  if (pendingTitle && subtitleInput) subtitleInput.value = "";
  if (!equipmentState.manualMainSections.length) {
    equipmentState.manualMainSections.push({
      id: `manual-section-${Date.now()}-${equipmentManualSectionCounter++}`,
      title: "Extras",
      items: []
    });
  }
  const section = equipmentState.manualMainSections[equipmentState.manualMainSections.length - 1];
  if (normalizeEquipmentKey(section.title) === "equipo agregado manualmente") section.title = "Extras";
  return section;
}

function selectedEquipmentSections() {
  const services = currentEquipmentServices();
  if (!services.length && !equipmentState.documentSections.length) return [];
  const hasMultipleServices = services.length > 1;
  const mainSections = services.flatMap((service) => {
    const templateNotes = service.importSource?.personalized === true ? String(service.importSource.templateNotes || "") : "";
    const noteSections = templateNotes.trim() ? [{ id: `template-notes-${service.id}`, title: hasMultipleServices ? `${service.name} / Observaciones del servicio` : "Observaciones del servicio",
      items: [], rows: [{ type: "note", description: templateNotes }], importSource: { personalized: true, authoritative: true } }] : [];
    return [...noteSections, ...(service.mainSections || []).map((section, index) => {
      const sectionKey = equipmentSectionKey(section, index, "main", service.id);
      return {
        ...section,
        id: sectionKey,
        inventoryCategory: section.inventoryCategory || section.title,
        title: hasMultipleServices ? `${service.name} / ${section.title}` : section.title,
        items: editableEquipmentItems(section, sectionKey)
      };
    }).filter((section) => section.items.length || section.rows?.length || section.notes?.length)];
  });
  const manualMainSection = manualMainSectionsForTable();
  const selectedExtrasSections = services.flatMap((service) => {
    return (service.extras || [])
      .filter((extra) => isEquipmentExtraSelected(service.id, extra.id, services.length <= 1))
      .map((extra, index) => {
        const sectionKey = equipmentSectionKey(extra, index, "extra", service.id);
        return {
          ...extra,
          id: sectionKey,
          inventoryCategory: extra.inventoryCategory || extra.title,
          title: hasMultipleServices ? `${service.name} / ${extra.title}` : extra.title,
          items: editableEquipmentItems(extra, sectionKey)
        };
      })
      .filter((section) => section.items.length || section.rows?.length || section.notes?.length);
  });
  const manualExtrasSection = equipmentState.manualExtras.length
    ? [
        {
          id: "extras-manuales",
          title: "Extras",
          manualSection: true,
          items: equipmentState.manualExtras.map((extra) => ({
            ...extra,
            editable: true,
            manual: true
          }))
        }
      ]
    : [];
  return [...mainSections, ...equipmentDocumentSectionsForTable(), ...selectedExtrasSections, ...manualExtrasSection, ...manualMainSection];
}

function equipmentDocumentSectionsForTable() {
  return equipmentState.documentSections.map((section) => ({
    ...section,
    documentSection: true,
    items: [
      ...(section.items || []).filter((item) => !equipmentState.removedItemIds.has(item.id))
        .map((item) => ({ ...normalizeEquipmentItem(item), editable: true, manual: false })),
      ...cloneEquipmentSnapshotItems(equipmentState.sectionAddedItems.get(section.id) || [])
        .map((item) => ({ ...item, editable: true, manual: true }))
    ]
  }));
}

function equipmentDocumentSectionsForEvent(event = {}) {
  let sections;
  if (Array.isArray(event.documentSections)) sections = event.documentSections;
  else if (!equipmentNormalizeServiceIds(event.serviceIds?.length ? event.serviceIds : event.serviceId).length) {
    const manualIds = new Set((event.manualMainSections || []).map((section) => section.id).filter(Boolean));
    if (event.manualMainItems?.length) manualIds.add("equipo-manual");
    if (event.manualExtras?.length) manualIds.add("extras-manuales");
    sections = (event.sections || []).filter((section) => !manualIds.has(section.id));
  } else sections = [];
  return cloneEquipmentSnapshotSections(sections).map((section, sectionIndex) => {
    const id = sections[sectionIndex]?.id || `document-section-${sectionIndex}`;
    return {
      ...section,
      id,
      documentSection: true,
      items: section.items.map((item, itemIndex) => ({
        ...item,
        id: sections[sectionIndex]?.items?.[itemIndex]?.id || `${id}-document-item-${itemIndex}`,
        ...(Array.isArray(section.rows) && !Number.isInteger(item.sourceItemIndex) ? { sourceItemIndex: itemIndex } : {}),
        editable: true,
        manual: false
      }))
    };
  });
}

function warehousePdfSections() {
  return equipmentLiveSectionsForDisplay(selectedEquipmentSections());
}

function equipmentSourceRowsForItems(rows, items) {
  const indices = new Set(items.flatMap((item, index) => item.manual && !Number.isInteger(item.sourceItemIndex)
    ? [] : [Number.isInteger(item.sourceItemIndex) ? item.sourceItemIndex : index]));
  let itemIndex = -1;
  return rows.flatMap((row) => {
    if (row.type === "item") itemIndex = Number.isInteger(row.sourceItemIndex) ? row.sourceItemIndex : itemIndex + 1;
    return indices.has(Math.max(0, itemIndex))
      ? [{ ...row, ...(row.type === "item" ? { sourceItemIndex: itemIndex } : {}) }] : [];
  });
}

function equipmentLiveSectionsForDisplay(sections) {
  return (Array.isArray(sections) ? sections : []).flatMap((section) => {
    if (section.documentSection) return [{ ...section, items: [...(section.items || [])] }];
    if (section.importSource?.authoritative) {
      return [{ ...section, title: section.inventoryCategory || section.title, items: [...(section.items || [])] }];
    }
    if (!section?.items?.length) return [{ ...section, items: [] }];
    const displayed = [];
    section.items.forEach((rawItem, itemIndex) => {
      const item = normalizeEquipmentItem(rawItem);
      const records = !equipmentWarehouseInventoryState.loaded || equipmentPendingProcurementChoice(item) ? [] : equipmentWarehouseRecordsForItem(item, section);
      const record = records.length === 1 ? records[0] : null;
      const title = String((section.manualSection ? section.title : record?.item?.category || item.inventoryCategory || section.inventoryCategory) || section.title || "Equipo sin categoria");
      let group = displayed.at(-1);
      if (!group || group.title !== title) {
        group = { ...section, title, items: [] };
        displayed.push(group);
      }
      group.items.push({
        ...(Array.isArray(rawItem) ? item : rawItem),
        ...(Array.isArray(section.rows) && !item.manual && !Number.isInteger(item.sourceItemIndex) ? { sourceItemIndex: itemIndex } : {}),
        description: record?.item?.name || item.description
      });
    });
    if (Array.isArray(section.rows)) {
      displayed.forEach((group) => { group.rows = equipmentSourceRowsForItems(section.rows, group.items); });
    }
    if (Array.isArray(section.notes)) {
      const representedNotes = new Set((section.rows || []).flatMap((row) => [row.description, ...(row.notes || []),
        ...(row.cells || []).map((cell) => String(cell.value ?? ""))]).filter(Boolean));
      displayed.forEach((group, index) => { group.notes = index ? [] : section.notes.filter((note) => !representedNotes.has(note)); });
    }
    return displayed;
  });
}

function equipmentDisplaySectionGroups(sections) {
  const displaySections = equipmentLiveSectionsForDisplay(sections);
  const categoryBuckets = new Map();
  const byCategory = new Map();
  const rootKeyFor = (title) => {
    const root = normalizeEquipmentKey(title);
    // These are equivalent display categories, not equipment-name aliases.
    return root === "luces" ? "iluminacion" : root;
  };
  const rootsByLeaf = new Map();
  displaySections.forEach((section) => {
    const parts = String(section.title || "").split("/").map((part) => part.trim()).filter(Boolean);
    if (parts.length < 2) return;
    const leaf = normalizeEquipmentKey(parts.at(-1));
    if (!rootsByLeaf.has(leaf)) rootsByLeaf.set(leaf, new Set());
    rootsByLeaf.get(leaf).add(rootKeyFor(parts[0]));
  });
  const appendGroup = (group) => {
    const title = String(group.title || "Equipo sin categoria");
    const roots = title.includes("/") ? null : rootsByLeaf.get(normalizeEquipmentKey(title));
    // A stand-alone subtype may join the one parent declared by current sections.
    // Ambiguous subtypes retain their own bucket instead of guessing a category.
    const rootKey = roots?.size === 1 ? [...roots][0] : rootKeyFor(title.split("/")[0]);
    if (!categoryBuckets.has(rootKey)) categoryBuckets.set(rootKey, []);
    categoryBuckets.get(rootKey).push(group);
  };
  displaySections.forEach((section, index) => {
    // User-created manual subtitles remain individually editable. Document
    // fragments share one visual heading with other document fragments; their
    // own IDs, rows and local source indices remain intact inside each group.
    if (section.manualSection) {
      appendGroup({ id: section.id || `equipment-display-section-${index}`, title: section.title, sections: [section] });
      return;
    }
    const title = String((section.items?.length ? section.title : section.inventoryCategory || section.title)
      || "Equipo sin categoria").trim();
    const key = `${section.documentSection ? "document:" : ""}${normalizeEquipmentKey(title)}`;
    let group = byCategory.get(key);
    if (!group) {
      group = { id: `equipment-display-category-${encodeURIComponent(key)}`, title, sections: [] };
      byCategory.set(key, group);
      appendGroup(group);
    }
    group.sections.push(section);
  });
  return [...categoryBuckets.values()].flat();
}

function currentEquipmentEventDraft() {
  const setupApplies = equipmentQuery("#equipmentEventSetupApplies")?.value !== "no";
  const setupAt = setupApplies ? equipmentQuery("#equipmentEventSetupAt")?.value || "" : "";
  const startAt = equipmentQuery("#equipmentEventStartAt")?.value || "";
  return {
    id: "event-draft",
    place: equipmentQuery("#equipmentEventPlace")?.value.trim() || "Lugar por definir",
    name: equipmentQuery("#equipmentEventName")?.value.trim() || equipmentQuery("#equipmentEventType")?.value.trim() || equipmentQuery("#equipmentEventPlace")?.value.trim() || "Evento por definir",
    type: equipmentQuery("#equipmentEventType")?.value.trim() || "",
    startAt,
    endAt: equipmentQuery("#equipmentEventEndAt")?.value || "",
    setupAt,
    setupApplies,
    date: startAt ? startAt.slice(0, 10) : equipmentQuery("#equipmentEventDate")?.value || "",
    equipmentOutAt: setupApplies ? setupAt : equipmentDateTimeInputValue(selectedEquipmentEvent()?.equipmentOutAt) || startAt,
    equipmentInAt: equipmentQuery("#equipmentEventInAt")?.value || "",
    responsible: equipmentQuery("#equipmentEventResponsible")?.value.trim() || "Por definir",
    notes: equipmentQuery("#equipmentNotes")?.value || ""
  };
}

function selectedEquipmentEvent() {
  return equipmentState.events.find((item) => item.id === equipmentState.selectedEventId) || null;
}

function activeEquipmentEvents() {
  return equipmentState.events.length ? sortEquipmentEventsByDate(equipmentState.events) : [currentEquipmentEventDraft()];
}

function equipmentPdfEvents() {
  return [currentEquipmentEventDraft()];
}

function cloneEquipmentSnapshotItem(item, index = 0) {
  const normalized = normalizeEquipmentItem(item || {});
  const { stockIngressSourceId: transientIngress, ...preserved } = !Array.isArray(item) && item && typeof item === "object" ? JSON.parse(JSON.stringify(item)) : {};
  return {
    ...preserved,
    id: normalized.id || `snapshot-item-${index}`,
    quantity: normalized.quantity !== null && normalized.quantity !== undefined && String(normalized.quantity).trim() !== "" && Number.isFinite(Number(normalized.quantity)) ? Number(normalized.quantity) : normalized.quantity,
    description: normalized.description || "",
    ...(Array.isArray(item?.notes) ? { notes: [...item.notes] } : {}),
    ...(Array.isArray(item?.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(item.sourceCells)) } : {}),
    ...equipmentItemInventoryMetadata(normalized),
    ...(Number.isInteger(normalized.sourceItemIndex) ? { sourceItemIndex: normalized.sourceItemIndex } : {}),
    editable: normalized.editable !== false,
    manual: Boolean(normalized.manual)
  };
}

function cloneEquipmentSnapshotItems(items = []) {
  return items.map((item, index) => cloneEquipmentSnapshotItem(item, index));
}

function cloneEquipmentSnapshotSections(sections = []) {
  return sections.map((section, index) => ({
    ...JSON.parse(JSON.stringify(section)),
    id: section.id || `snapshot-section-${index}`,
    title: section.title || "",
    ...(section.manualSection ? { manualSection: true } : {}),
    ...(section.documentSection ? { documentSection: true } : {}),
    ...(section.inventoryCategory ? { inventoryCategory: section.inventoryCategory } : {}),
    ...(Array.isArray(section.rows) ? { rows: JSON.parse(JSON.stringify(section.rows)) } : {}),
    ...(Array.isArray(section.notes) ? { notes: [...section.notes] } : {}),
    ...(Array.isArray(section.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(section.sourceCells)) } : {}),
    ...(section.importSource ? { importSource: { ...section.importSource } } : {}),
    items: cloneEquipmentSnapshotItems(section.items || [])
  }));
}

function equipmentMapToEntries(map) {
  return [...map.entries()].map(([key, value]) => [key, { ...(value || {}) }]);
}

function equipmentEntriesToMap(entries = []) {
  return new Map(entries.map(([key, value]) => [key, { ...(value || {}) }]));
}

function equipmentAddedItemsToEntries(map) {
  return [...map.entries()].map(([key, items]) => [key, cloneEquipmentSnapshotItems(items || [])]);
}

function equipmentEntriesToAddedItemsMap(entries = []) {
  return new Map((Array.isArray(entries) ? entries : []).map(([key, items]) => [
    String(key || ""),
    cloneEquipmentSnapshotItems(Array.isArray(items) ? items : [])
  ]).filter(([key]) => key));
}

function captureEquipmentEventSnapshot() {
  const services = currentEquipmentServices();
  const serviceIds = selectedEquipmentServiceIds();
  return {
    serviceIds,
    serviceId: serviceIds[0] || "",
    serviceName: equipmentServicesLabel(services, equipmentState.documentServiceName),
    documentSections: cloneEquipmentSnapshotSections(equipmentState.documentSections),
    documentServiceName: equipmentState.documentServiceName,
    djAudioType: equipmentState.djAudioType,
    djAudioSelections: cloneEquipmentDjAudioSelections(equipmentState.djAudioSelections, serviceIds),
    selectedExtraIds: [...equipmentState.selectedExtraIds],
    manualMainItems: cloneEquipmentSnapshotItems(equipmentState.manualMainItems),
    manualMainSections: equipmentState.manualMainSections.map((section, index) => ({
      id: section.id || `manual-section-${index}`,
      title: section.title || "",
      items: cloneEquipmentSnapshotItems(section.items || [])
    })),
    manualExtras: cloneEquipmentSnapshotItems(equipmentState.manualExtras),
    itemOverrides: equipmentMapToEntries(equipmentState.itemOverrides),
    sectionAddedItems: equipmentAddedItemsToEntries(equipmentState.sectionAddedItems),
    removedItemIds: [...equipmentState.removedItemIds],
    deletedStack: JSON.parse(JSON.stringify(equipmentState.deletedStack)),
    sections: cloneEquipmentSnapshotSections(selectedEquipmentSections())
  };
}

function captureEquipmentEventSnapshotForServiceIds(serviceIds) {
  const previousServiceIds = selectedEquipmentServiceIds();
  const previousSelectedServiceId = equipmentState.selectedServiceId;
  const previousDjAudioType = equipmentState.djAudioType;
  const previousDjAudioSelections = { ...equipmentState.djAudioSelections };
  setEquipmentServiceSelection(serviceIds);
  const snapshot = captureEquipmentEventSnapshot();
  setEquipmentServiceSelection(previousServiceIds);
  equipmentState.selectedServiceId = previousSelectedServiceId;
  equipmentState.djAudioType = previousDjAudioType;
  equipmentState.djAudioSelections = previousDjAudioSelections;
  updateNativeEquipmentServiceSelect();
  return snapshot;
}

function restoreEquipmentEventSnapshot(event) {
  if (!event) return;
  if (event.snapshotLocked === true && Array.isArray(event.sections)) {
    event = { ...event, serviceIds: [], serviceId: "", documentSections: event.sections,
      documentServiceName: event.serviceName || event.name || "Cuadro de evento",
      manualMainItems: [], manualMainSections: [], manualExtras: [], selectedExtraIds: [],
      itemOverrides: [], sectionAddedItems: [], removedItemIds: [] };
  }
  const restoredServiceIds = Array.isArray(event.serviceIds) && event.serviceIds.length
    ? event.serviceIds
    : event.serviceId;
  setEquipmentServiceSelection(restoredServiceIds);
  equipmentState.documentSections = equipmentDocumentSectionsForEvent(event);
  equipmentState.documentServiceName = equipmentState.documentSections.length
    ? event.documentServiceName || event.serviceName || "Cuadro importado" : "";
  equipmentState.djAudioType = event.djAudioType || "qsc";
  equipmentState.djAudioSelections = cloneEquipmentDjAudioSelections(event.djAudioSelections, selectedEquipmentServiceIds());
  equipmentState.selectedExtraIds = new Set(event.selectedExtraIds || []);
  equipmentState.manualMainItems = cloneEquipmentSnapshotItems(event.manualMainItems || []);
  equipmentState.manualMainSections = (event.manualMainSections || []).map((section, index) => ({
    id: section.id || `manual-section-${Date.now()}-${index}`,
    title: section.title || "",
    items: cloneEquipmentSnapshotItems(section.items || [])
  }));
  equipmentState.manualExtras = cloneEquipmentSnapshotItems(event.manualExtras || []);
  equipmentState.itemOverrides = equipmentEntriesToMap(event.itemOverrides || []);
  equipmentState.sectionAddedItems = equipmentEntriesToAddedItemsMap(event.sectionAddedItems || []);
  equipmentState.removedItemIds = new Set(event.removedItemIds || []);
  equipmentState.deletedStack = JSON.parse(JSON.stringify(event.deletedStack || []));
  updateNativeEquipmentServiceSelect();
}

function populateEquipmentEventFields(event) {
  const placeInput = equipmentQuery("#equipmentEventPlace");
  const nameInput = equipmentQuery("#equipmentEventName");
  const setupAtInput = equipmentQuery("#equipmentEventSetupAt");
  const setupAppliesInput = equipmentQuery("#equipmentEventSetupApplies");
  const dateInput = equipmentQuery("#equipmentEventDate");
  const inAtInput = equipmentQuery("#equipmentEventInAt");
  const responsibleInput = equipmentQuery("#equipmentEventResponsible");
  const notesInput = equipmentQuery("#equipmentNotes");
  if (placeInput) placeInput.value = event?.place || "";
  if (nameInput) nameInput.value = event?.name || "";
  if (setupAtInput) setupAtInput.value = event ? equipmentEventSetupAt(event) : "";
  if (setupAppliesInput) setupAppliesInput.value = event?.setupApplies === false ? "no" : "yes";
  if (setupAtInput) { setupAtInput.disabled = event?.setupApplies === false; setupAtInput.closest?.("label")?.toggleAttribute?.("hidden", event?.setupApplies === false); }
  if (dateInput) dateInput.value = event?.date || "";
  if (inAtInput) inAtInput.value = event?.equipmentInAt || "";
  if (responsibleInput) responsibleInput.value = event?.responsible || "";
  if (notesInput) notesInput.value = event?.notes || "";
  const typeInput = equipmentQuery("#equipmentEventType");
  const startInput = equipmentQuery("#equipmentEventStartAt");
  const endInput = equipmentQuery("#equipmentEventEndAt");
  if (typeInput) typeInput.value = event?.type || "";
  if (startInput) startInput.value = event?.startAt || "";
  if (endInput) endInput.value = event?.endAt || "";
  syncEquipmentEventDateBounds();
  markEquipmentTimelineValidation({ valid: true, invalidFields: [] });
}

function updateEquipmentEventFromCurrent(event) {
  if (!event) return;
  const draft = currentEquipmentEventDraft();
  const snapshot = captureEquipmentEventSnapshot();
  Object.assign(event, draft, snapshot, { id: event.id });
}

function syncActiveEquipmentEvent() {
  const event = equipmentState.events.find((item) => item.id === equipmentState.selectedEventId);
  if (event) updateEquipmentEventFromCurrent(event);
}

function sectionsForEquipmentEvent(event) {
  if (event?.sections?.length || Array.isArray(event?.documentSections)) {
    return cloneEquipmentSnapshotSections(event.sections || event.documentSections);
  }
  return selectedEquipmentSections();
}

function loadEquipmentEvent(eventId, activeWindow = "review") {
  const event = equipmentState.events.find((item) => item.id === eventId);
  if (!event) return false;
  if (equipmentSharedDraftBlocksNavigation()) return false;
  if (equipmentState.selectedEventId) {
    if (equipmentSharedWorkspace.dirty) equipmentPlannerDirtyIds.add(equipmentState.selectedEventId);
    syncActiveEquipmentEvent();
  }
  equipmentState.selectedEventId = event.id;
  equipmentSharedWorkspace.dirty = equipmentPlannerDirtyIds.has(event.id) || !event.updatedAt;
  restoreEquipmentEventSnapshot(event);
  populateEquipmentEventFields(event);
  equipmentState.activeWindow = ["review", "summary", "transfer"].includes(activeWindow) ? activeWindow : "review";
  renderEquipmentModule();
  return true;
}

function eventColumnName(event) {
  return event?.place?.trim() || event?.name?.trim() || "Lugar por definir";
}

function equipmentSummaryColumnName(event, index = 0) {
  const serviceName = event?.serviceName?.trim() || "";
  const name = event?.place?.trim() || event?.name?.trim() || serviceName;
  return name || `Ventana ${index + 1}`;
}

function equipmentEventCardTitle(event, index = 0) {
  const place = event?.place?.trim();
  const name = event?.name?.trim();
  return (place && place !== "Lugar por definir" ? place : "")
    || (name && name !== "Evento por definir" ? name : "")
    || event?.serviceName || `Ventana ${index + 1}`;
}

function equipmentEventNameForFile(event) {
  return event?.name?.trim() || event?.place?.trim() || "Evento por definir";
}

function eventSummaryText(events, field, fallback = "Por definir") {
  const values = events
    .map((event) => (field === "date" ? formatEquipmentDate(event[field]) : event[field]))
    .filter((value) => value && value !== "Por definir");
  return values.length ? values.join(" / ") : fallback;
}

function eventSummaryDateTimeText(events, field, fallback = "Por definir") {
  const values = events
    .map((event) => formatEquipmentDateTime(event[field], ""))
    .filter(Boolean);
  return values.length ? values.join(" / ") : fallback;
}

function eventSummarySetupDateTimeText(events, fallback = "Por definir") {
  const values = events
    .map((event) => formatEquipmentDateTime(equipmentEventSetupAt(event), ""))
    .filter(Boolean);
  return values.length ? values.join(" / ") : fallback;
}

function equipmentEventsByOperationalDate(events = activeEquipmentEvents()) {
  const groups = new Map();
  events.forEach((event) => {
    const dateKey = equipmentEventOperationalDateKey(event);
    if (!dateKey) return;
    if (!groups.has(dateKey)) groups.set(dateKey, []);
    groups.get(dateKey).push(event);
  });
  return groups;
}

function equipmentSummaryDateNotice() {
  const events = equipmentState.events;
  if (!events.length) return { text: "", type: "" };
  const invalidEvent = events.find((event) => !equipmentEventTimelineValidation(event).valid);
  if (invalidEvent) {
    const validation = equipmentEventTimelineValidation(invalidEvent);
    return {
      type: "warning",
      text: `${equipmentEventCardTitle(invalidEvent)}: ${validation.summary}`
    };
  }
  const schedule = equipmentScheduleAnalysis(events);
  if (schedule.timingIncomplete) {
    return {
      type: "warning",
      text: "Complete la fecha y hora de montaje y de ingreso para confirmar disponibilidad, renta y trasiego."
    };
  }
  if (schedule.events.length > 1 && schedule.rentApplies) {
    return {
      type: "warning",
      text: "Hay eventos con horarios simultáneos o con menos de 2 horas entre ingreso y montaje. El equipo coincidente se considera ocupado y puede generar renta."
    };
  }
  if (equipmentHasConfiguredTransferRoutes(events)) {
    return {
      type: "ok",
      text: "El equipo seleccionado para trasladarse aparece como TRASIEGO en la columna ACCIÓN. Puede ajustarlo en Trasegar equipo."
    };
  }
  if (schedule.pairs.some((pair) => pair.sameDayTurnaround)) {
    return {
      type: "warning",
      text: "Hay equipo que ingresa a bodega el mismo día del siguiente montaje. Falta tiempo de preparación y se recomienda configurar un trasiego."
    };
  }
  if (schedule.events.length > 1) {
    return {
      type: "ok",
      text: "Los intervalos no se traslapan. El equipo puede reutilizarse y no se duplica en el cálculo de renta."
    };
  }
  return { text: "", type: "" };
}

function renderEquipmentSummaryDateNotice() {
  const notice = equipmentQuery("#equipmentSummaryDateNotice");
  if (!notice) return;
  const { text, type } = equipmentSummaryDateNotice();
  notice.textContent = text;
  notice.classList.toggle("is-hidden", !text);
  notice.classList.toggle("is-warning", type === "warning");
  notice.classList.toggle("is-ok", type === "ok");
}

function equipmentRowsSummary() {
  const groups = [];
  const groupsByKey = new Map();
  const rowsByEquipmentKey = new Map();
  const inventoryRowsByEquipmentKey = new Map();
  const itemRows = [];
  const events = activeEquipmentEvents();
  const fallbackCategories = equipmentFallbackCategoryMap();
  const ensureGroup = (title, alwaysVisible = false) => {
    const categoryTitle = String(title || "Equipo sin categoria").trim() || "Equipo sin categoria";
    const categoryKey = normalizeEquipmentKey(categoryTitle) || `categoria-${groups.length + 1}`;
    let group = groupsByKey.get(categoryKey);
    if (!group) {
      group = {
        type: "category",
        key: `category-${categoryKey}`,
        title: categoryTitle,
        rows: [],
        alwaysVisible
      };
      groupsByKey.set(categoryKey, group);
      groups.push(group);
    } else if (alwaysVisible) {
      group.alwaysVisible = true;
    }
    return group;
  };

  equipmentInventorySummaryCategories().forEach((category) => {
    const group = ensureGroup(category?.title, true);
    (Array.isArray(category?.items) ? category.items : []).forEach((item) => {
      const description = String(item?.description || "").trim();
      const matchKey = item?.warehouseRecord
        ? equipmentWarehouseRecordIdentity(item.warehouseRecord)
        : equipmentInventoryIdentityForDescription(description, category?.title);
      if (!matchKey) return;
      const row = {
        type: "item",
        key: equipmentInventoryRowKey(item),
        matchKey,
        quantity: 0,
        description,
        eventQuantities: new Map(),
        categoryKey: group.key,
        categoryTitle: group.title,
        inventorySourceItem: item
      };
      const lookupKeys = equipmentWarehouseRecordLookupKeys(item.warehouseRecord?.item || {name:description});
      [...new Set(lookupKeys)].forEach((lookupKey) => {
        if (!inventoryRowsByEquipmentKey.has(lookupKey)) inventoryRowsByEquipmentKey.set(lookupKey, []);
        inventoryRowsByEquipmentKey.get(lookupKey).push(row);
      });
      itemRows.push(row);
      group.rows.push(row);
    });
  });
  events.forEach((event) => {
    const sections = equipmentState.events.length ? sectionsForEquipmentEvent(event) : selectedEquipmentSections();
    sections.forEach((section) => {
      const categoryTitle = String(section.title || "Equipo sin categoria").trim() || "Equipo sin categoria";
      const group = ensureGroup(categoryTitle);
      section.items.forEach((rawItem) => {
        const item = normalizeEquipmentItem(rawItem);
        const { quantity, description } = item;
        const key = equipmentInventoryCanonicalKey(description);
        if (!key) return;
        const perEventQuantity = Number(quantity) || 0;
        const matchedRecords = equipmentWarehouseRecordsForItem(item, section);
        const matchedIds = new Set(matchedRecords.map((record) => record.id));
        const procurementChoice = equipmentPendingProcurementChoice(item);
        const inventoryRows = (procurementChoice ? [] : item.warehouseInventoryId
          ? itemRows.filter((row) => row.inventorySourceItem?.warehouseInventoryId === item.warehouseInventoryId)
          : inventoryRowsByEquipmentKey.get(equipmentInventoryCanonicalKey(description)) || [])
          .filter((row) => !equipmentWarehouseInventoryState.loaded || matchedIds.has(row.inventorySourceItem?.warehouseInventoryId));
        if (inventoryRows.length) {
          if (perEventQuantity === 0 && !inventoryRows[0].eventQuantities.has(event.id)) inventoryRows[0].eventQuantities.set(event.id, 0);
          let remainingQuantity = perEventQuantity;
          inventoryRows.forEach((inventoryRow) => {
            if (remainingQuantity <= 0) return;
            const currentEventQuantity = Number(inventoryRow.eventQuantities.get(event.id)) || 0;
            const sourceCapacity = Math.max(0, equipmentInventoryAvailableValueFor(inventoryRow));
            const availableCapacity = Math.max(0, sourceCapacity - currentEventQuantity);
            const allocatedQuantity = Math.min(remainingQuantity, availableCapacity);
            if (allocatedQuantity <= 0) return;
            inventoryRow.eventQuantities.set(event.id, currentEventQuantity + allocatedQuantity);
            inventoryRow.quantity += allocatedQuantity;
            remainingQuantity -= allocatedQuantity;
          });
          if (remainingQuantity > 0) {
            const shortageRow = inventoryRows[inventoryRows.length - 1];
            shortageRow.eventQuantities.set(
              event.id,
              (Number(shortageRow.eventQuantities.get(event.id)) || 0) + remainingQuantity
            );
            shortageRow.quantity += remainingQuantity;
          }
          return;
        }
        const sourceCategory = item.inventoryCategory || section.inventoryCategory || categoryTitle;
        const fallbackGroup = ensureGroup(sourceCategory);
        const fallbackKey = equipmentFallbackIdentityForItem(item, section, fallbackCategories);
        let row = rowsByEquipmentKey.get(fallbackKey);
        if (!row) {
          row = {
            type: "item",
            key: fallbackKey,
            matchKey: fallbackKey,
            ...equipmentItemInventoryMetadata(item),
            procurementChoice,
            quantity: 0,
            description,
            eventQuantities: new Map(),
            categoryKey: fallbackGroup.key,
            categoryTitle: fallbackGroup.title
          };
          rowsByEquipmentKey.set(fallbackKey, row);
          itemRows.push(row);
          fallbackGroup.rows.push(row);
        }
        row.eventQuantities.set(
          event.id,
          (Number(row.eventQuantities.get(event.id)) || 0) + perEventQuantity
        );
        row.quantity += perEventQuantity;
      });
    });
  });
  const comparisonRows = equipmentTransferComparisonRows(itemRows);
  syncEquipmentAutomaticTransferRoutes(events, comparisonRows);
  const transferRoutes = equipmentState.summaryTransferEnabled
    ? equipmentEffectiveTransferRoutes(equipmentSummaryTransferRoutesWithEvents(events, true), comparisonRows)
    : [];
  itemRows.forEach((row) => {
    const originalQuantity = Number(row.quantity) || 0;
    const adjustment = equipmentTransferAdjustedQuantity(row, events, transferRoutes);
    row.originalQuantity = originalQuantity;
    row.quantity = Math.min(originalQuantity, adjustment.quantity);
    row.transferApplied = adjustment.appliedRouteCount > 0;
    row.transferRouteCount = adjustment.appliedRouteCount;
  });
  return equipmentApplySharedPlanning(groups.flatMap((group) => group.rows.length || group.alwaysVisible ? [{
    type: "category",
    key: group.key,
    title: group.title
  }, ...group.rows] : []));
}

function equipmentTransferComparisonRows(rows = equipmentRowsSummary()) {
  const groups = new Map();
  rows.forEach((row) => {
    if (!row || row.type === "category" || row.procurementChoice) return;
    const identity = equipmentSummaryRowIdentity(row);
    if (!identity) return;
    let group = groups.get(identity);
    if (!group) {
      group = {
        identity,
        description: row.description,
        categoryTitle: row.categoryTitle || "Equipo",
        descriptionFromInventory: Boolean(row.inventorySourceItem),
        eventQuantities: new Map()
      };
      groups.set(identity, group);
    } else if (row.inventorySourceItem && !group.descriptionFromInventory) {
      group.description = row.description;
      group.categoryTitle = row.categoryTitle || group.categoryTitle;
      group.descriptionFromInventory = true;
    }
    row.eventQuantities?.forEach((quantity, eventId) => {
      group.eventQuantities.set(
        eventId,
        (Number(group.eventQuantities.get(eventId)) || 0) + (Number(quantity) || 0)
      );
    });
  });
  return [...groups.values()];
}

function equipmentTransferredItemsBetweenEvents(from, to, comparisonRows = equipmentTransferComparisonRows()) {
  return comparisonRows
    .map((row) => {
      const fromQuantity = Number(row.eventQuantities.get(from?.id)) || 0;
      const toQuantity = Number(row.eventQuantities.get(to?.id)) || 0;
      return {
        ...row,
        fromQuantity,
        toQuantity,
        quantity: Math.min(fromQuantity, toQuantity)
      };
    })
    .filter((item) => item.quantity > 0 && !equipmentRowIsConsumable(item));
}

function equipmentSelectedTransferredItemsBetweenEvents(route, from, to, candidates = null) {
  const allCandidates = candidates || equipmentTransferredItemsBetweenEvents(from, to);
  const legKey = equipmentTransferLegKey(from?.id, to?.id);
  // Missing means a new leg. An explicit [] means the user unchecked everything.
  // Never repopulate an explicit empty selection on redraw or JSON import.
  if (route && !Object.hasOwn(route.legSelections || {}, legKey)) {
    equipmentSetTransferLegSelections(route, from, to, allCandidates);
  }
  const availableItems = equipmentTransferCandidatesForLeg(route, from, to, allCandidates);
  const availableByIdentity = new Map(availableItems.map((item) => [item.identity, item]));
  const selectedQuantities = new Map();
  (normalizeEquipmentTransferLegSelections(route?.legSelections)?.[legKey] || []).forEach((selection) => {
    selectedQuantities.set(selection.identity, (selectedQuantities.get(selection.identity) || 0) + selection.quantity);
  });
  return [...selectedQuantities.entries()].map(([identity, selectedQuantity]) => {
    const candidate = availableByIdentity.get(identity);
    if (!candidate) return null;
    const quantity = Math.min(selectedQuantity, candidate.quantity);
    return quantity > 0 ? { ...candidate, availableQuantity: candidate.quantity, quantity } : null;
  }).filter(Boolean);
}

function equipmentSetTransferLegSelections(route, from, to, selections) {
  if (!route) return;
  const legKey = equipmentTransferLegKey(from?.id, to?.id);
  route.legSelections = normalizeEquipmentTransferLegSelections(route.legSelections);
  route.legSelections[legKey] = (Array.isArray(selections) ? selections : [])
    .map((selection) => ({
      identity: equipmentInventoryIdentityForDescription(selection?.identity),
      quantity: Math.max(0, Math.floor(Number(selection?.quantity) || 0))
    }))
    .filter((selection) => selection.identity && selection.quantity > 0);
}

function equipmentTransferUnusedByLeg() {
  if (!equipmentState.summaryTransferEnabled) return [];
  const events = activeEquipmentEvents();
  const configuredRoutes = equipmentSummaryTransferRoutesWithEvents(events, true);
  if (!configuredRoutes.length) return [];
  const comparisonRows = equipmentTransferComparisonRows();
  const transferRoutes = equipmentEffectiveTransferRoutes(configuredRoutes, comparisonRows);
  return transferRoutes.flatMap(({ route, events: routeEvents, index: routeIndex }) => {
    return routeEvents.slice(0, -1).map((from, legIndex) => {
      const to = routeEvents[legIndex + 1];
      const candidates = equipmentTransferredItemsBetweenEvents(from, to, comparisonRows);
      const transferredByIdentity = new Map(
        equipmentSelectedTransferredItemsBetweenEvents(route, from, to, candidates)
          .map((item) => [item.identity, Number(item.quantity) || 0])
      );
      const items = comparisonRows
        .map((row) => {
          const fromQuantity = Number(row.eventQuantities.get(from.id)) || 0;
          const toQuantity = Number(row.eventQuantities.get(to.id)) || 0;
          const transferredQuantity = Number(transferredByIdentity.get(row.identity)) || 0;
          return {
            ...row,
            fromQuantity,
            toQuantity,
            quantity: Math.max(0, fromQuantity - transferredQuantity)
          };
        })
        .filter((item) => item.quantity > 0);
      return { routeIndex, legIndex, from, to, items };
    });
  });
}

function renderEquipmentTransferUnusedPanel() {
  const host = equipmentQuery("#equipmentSummaryTransferUnused");
  if (!host) return;
  const legs = equipmentTransferUnusedByLeg();
  const hasConfiguredRoute = equipmentState.summaryTransferEnabled
    && equipmentSummaryTransferRoutesWithEvents(activeEquipmentEvents(), true).length > 0;
  host.classList.toggle("is-hidden", !hasConfiguredRoute);
  if (!hasConfiguredRoute) {
    host.innerHTML = "";
    return;
  }
  const legsWithUnusedItems = legs.filter((leg) => leg.items.length);
  if (!legsWithUnusedItems.length) {
    host.innerHTML = `
      <div class="equipment-transfer-unused-heading">
        <strong>Equipo no requerido para evento</strong>
        <span>Todo el equipo del origen también se utiliza en cada destino configurado.</span>
      </div>`;
    return;
  }
  host.innerHTML = `
    <div class="equipment-transfer-unused-heading">
      <strong>Equipo no requerido para evento</strong>
      <span>Estas cantidades no deben continuar al siguiente destino y no se suman como equipo trasegado.</span>
    </div>
    <div class="equipment-transfer-unused-list">
      ${legsWithUnusedItems.map(({ routeIndex, legIndex, from, to, items }) => {
        const fromIndex = activeEquipmentEvents().indexOf(from);
        const toIndex = activeEquipmentEvents().indexOf(to);
        const fromTitle = equipmentEventCardTitle(from, fromIndex);
        const toTitle = equipmentEventCardTitle(to, toIndex);
        const destinationEventName = to?.name?.trim() || "Evento por definir";
        return `
          <section class="equipment-transfer-unused-leg" data-equipment-unused-leg="${escapeEquipmentHtml(`${from.id}:${to.id}`)}">
            <div class="equipment-transfer-unused-leg-heading">
              <span>${escapeEquipmentHtml(`Trasiego ${routeIndex + 1} · tramo ${legIndex + 1}`)}</span>
              <strong>${escapeEquipmentHtml(toTitle)}</strong>
              <small>${escapeEquipmentHtml(`Evento: ${destinationEventName} · Fecha: ${equipmentEventDateLabel(to)}`)}</small>
              <p>${escapeEquipmentHtml(`Desde ${fromTitle}: no trasladar al destino las siguientes cantidades.`)}</p>
            </div>
            <div class="equipment-transfer-unused-items">
              ${items.map((item) => `
                <div class="equipment-transfer-unused-item" data-equipment-unused-key="${escapeEquipmentHtml(item.identity)}">
                  <strong>${escapeEquipmentHtml(item.quantity)}</strong>
                  <span>
                    ${escapeEquipmentHtml(item.description)}
                    <small>${escapeEquipmentHtml(item.categoryTitle)}</small>
                  </span>
                </div>`).join("")}
            </div>
          </section>`;
      }).join("")}
    </div>`;
}

function equipmentFilterSummaryRows(rows, searchTerm = equipmentState.summarySearchTerm) {
  const query = normalizeEquipmentKey(searchTerm);
  const filtered = [];
  let currentCategory = null;
  let currentMatches = [];
  const flushCategory = () => {
    if (currentCategory && currentMatches.length) {
      filtered.push(currentCategory, ...currentMatches);
    }
  };
  rows.forEach((row) => {
    if (row.type === "category") {
      flushCategory();
      currentCategory = row;
      currentMatches = [];
      return;
    }
    if ((Number(row.quantity) || 0) <= 0 && !(row.eventQuantities?.size > 0)) return;
    const record = equipmentWarehouseInventoryRecordFor(row);
    const pending = !record || window.EquipmentIdentity?.classification(record.item).pending;
    if (equipmentQuery("#equipmentShowPendingOnly")?.checked && !pending && (Number(row.quantity) || 0) <= equipmentInventoryAvailableValueFor(row)) return;
    const haystack = normalizeEquipmentKey(`${row.description || ""} ${row.categoryTitle || ""}`);
    if (!query || haystack.includes(query)) currentMatches.push(row);
  });
  flushCategory();
  return filtered;
}

function equipmentSummaryTransferNotice() {
  const events = activeEquipmentEvents();
  if (typeof equipmentPlannerInstance?.planningResult === "function") {
    const plan = equipmentPlannerInstance.planningResult(events);
    if (!plan) return { text: "", type: "" };
    const headers = equipmentPlannerInstance.summaryHeaders?.(events, plan) || [];
    const labels = headers.flatMap(header => {
      const event = events.find(entry => String(entry.id) === header.eventId);
      if (!event) return [];
      const name = String(event.client || event.name || "").trim();
      const place = String(event.place || "").trim();
      const origin = name && place && normalizeEquipmentKey(name) !== normalizeEquipmentKey(place) ? `${name} · ${place}` : name || place || equipmentSummaryColumnName(event);
      return (header.transfers || []).filter(transfer => transfer.direction === "outgoing")
        .map(transfer => `${origin} · ${formatEquipmentDate(header.eventDay)} → ${transfer.label.replace(/^Trasega a /, "")}`);
    });
    return labels.length ? { type: "ok", text: `Trasiegos aplicados al plan: ${labels.join(" | ")}. El resumen y los reportes usan esta selección.` }
      : { text: "", type: "" };
  }
  if (!equipmentState.summaryTransferEnabled) return { text: "", type: "" };
  if (events.length < 2) {
    return {
      type: "warning",
      text: "Agregue al menos dos ventanas para seleccionar lugares de trasiego."
    };
  }
  const transferRoutes = equipmentSummaryTransferRoutesWithEvents(events, true);
  if (!transferRoutes.length) {
    return {
      type: "warning",
      text: "Agregue un origen y un destino al trasiego. Puede continuarlo sin límite o crear trasiegos múltiples."
    };
  }
  const labels = transferRoutes
    .map(({ route, events: routeEvents }, routeIndex) => {
      const routeLabel = routeEvents
        .map((event) => equipmentSummaryColumnName(event, events.indexOf(event)))
        .join(" -> ");
      const selectedTypes = routeEvents.slice(0, -1).reduce((total, from, index) => (
        total + equipmentSelectedTransferredItemsBetweenEvents(route, from, routeEvents[index + 1]).length
      ), 0);
      return `Trasiego ${routeIndex + 1}: ${routeLabel} (${selectedTypes} tipos elegidos)`;
    })
    .join(" | ");
  return {
    type: "ok",
    text: `${labels}. Solo el equipo elegido se descuenta como trasegado; todo lo demás conserva su cálculo por fecha y hora.`
  };
}

function renderEquipmentSummaryTransferNotice() {
  const notice = equipmentQuery("#equipmentSummaryTransferNotice");
  if (!notice) return;
  const { text, type } = equipmentSummaryTransferNotice();
  notice.textContent = text;
  notice.classList.toggle("is-hidden", !text);
  notice.classList.toggle("is-warning", type === "warning");
  notice.classList.toggle("is-ok", type === "ok");
}

function equipmentTransferLegEditorHtml(route, from, to, legIndex, comparisonRows) {
  const legKey = equipmentTransferLegKey(from.id, to.id);
  const candidates = equipmentTransferCandidatesForLeg(route, from, to, comparisonRows);
  const selectedItems = equipmentSelectedTransferredItemsBetweenEvents(route, from, to, candidates);
  const options = candidates.map((item) => `
    <option value="${escapeEquipmentHtml(item.identity)}" data-max="${escapeEquipmentHtml(item.quantity)}">
      ${escapeEquipmentHtml(`${item.description} · máximo ${item.quantity}`)}
    </option>`).join("");
  const selectedRows = selectedItems.map((item) => `
    <tr>
      <td>
        <input
          class="equipment-transfer-selected-toggle"
          data-equipment-transfer-toggle-item
          data-equipment-transfer-leg-key="${escapeEquipmentHtml(legKey)}"
          data-equipment-transfer-identity="${escapeEquipmentHtml(item.identity)}"
          type="checkbox"
          checked
          aria-label="Quitar ${escapeEquipmentHtml(item.description)} del listado de trasiego"
        />
      </td>
      <td>
        <input
          class="equipment-transfer-selected-quantity"
          data-equipment-transfer-selected-quantity
          data-equipment-transfer-leg-key="${escapeEquipmentHtml(legKey)}"
          data-equipment-transfer-identity="${escapeEquipmentHtml(item.identity)}"
          type="number"
          min="1"
          max="${escapeEquipmentHtml(item.availableQuantity)}"
          step="1"
          value="${escapeEquipmentHtml(item.quantity)}"
          aria-label="Cantidad de ${escapeEquipmentHtml(item.description)} para trasegar"
        />
      </td>
      <td>${escapeEquipmentHtml(item.description)}</td>
      <td>
        <span class="equipment-transfer-selected-destination">
          <strong>${escapeEquipmentHtml(to.place || "Lugar por definir")}</strong>
          <small>${escapeEquipmentHtml(`Montaje: ${equipmentEventSetupDateTimeLabel(to)}`)}</small>
        </span>
      </td>
      <td>${escapeEquipmentHtml(item.categoryTitle)}</td>
    </tr>`).join("");
  const timing = equipmentLogisticsPairAnalysis(from, to);
  const timingLabel = timing.timingKnown
    ? timing.rentApplies
      ? `Tiempo ajustado: ${formatEquipmentMinutes(timing.rawGapMinutes)} entre ingreso y montaje. Revise si corresponde renta.`
      : `Tiempo disponible: ${formatEquipmentMinutes(timing.rawGapMinutes)} entre ingreso y montaje.`
    : "Complete montaje e ingreso para validar el tiempo del traslado.";
  return `
    <section class="equipment-transfer-leg-editor" data-equipment-transfer-leg-editor data-route-id="${escapeEquipmentHtml(route.id)}" data-from-event-id="${escapeEquipmentHtml(from.id)}" data-to-event-id="${escapeEquipmentHtml(to.id)}">
      <header>
        <div>
          <span>${escapeEquipmentHtml(`Tramo ${legIndex + 1}`)}</span>
          <strong>${escapeEquipmentHtml(`${from.place || "Origen"} hacia ${to.place || "Destino"}`)}</strong>
        </div>
        <small class="${timing.rentApplies ? "is-warning" : ""}">${escapeEquipmentHtml(timingLabel)}</small>
      </header>
      ${equipmentEventIsSundayFunday(from) ? `
        <label class="equipment-transfer-backline-option">
          <strong>SUNDAY FUNDAY · ¿Desea trasegar únicamente el backline?</strong>
          <select data-equipment-transfer-backline-only aria-label="Trasegar únicamente el backline">
            <option value="no" ${equipmentTransferBacklineOnly(route, from, to) ? "" : "selected"}>No · Todo el equipo compatible</option>
            <option value="yes" ${equipmentTransferBacklineOnly(route, from, to) ? "selected" : ""}>Sí · Únicamente backline</option>
          </select>
          <small>Backline: únicamente las secciones BACKLINE del cuadro de origen. La opción no modifica el equipo requerido de los eventos.</small>
        </label>` : ""}
      <div class="equipment-transfer-item-picker">
        <label>
          Volver a agregar equipo al trasiego
          <select data-equipment-transfer-item-select ${candidates.length ? "" : "disabled"}>
            <option value="">Seleccione equipo</option>
            ${options}
          </select>
        </label>
        <label>
          Cantidad
          <input data-equipment-transfer-item-quantity type="number" min="1" step="1" value="1" ${candidates.length ? "" : "disabled"} />
        </label>
        <button type="button" data-equipment-transfer-add-item disabled title="Agregar equipo al trasiego" aria-label="Agregar equipo al trasiego">+</button>
      </div>
      ${selectedRows ? `
        <div class="equipment-transfer-selected-list">
          <strong>¿Qué necesito trasegar?</strong>
          <p>Las líneas marcadas forman el listado del trasiego. Quite la marca para retirar un equipo.</p>
          <table>
            <thead><tr><th>Trasegar</th><th>Cantidad</th><th>Equipo</th><th>Destino</th><th>Categoría</th></tr></thead>
            <tbody>${selectedRows}</tbody>
          </table>
        </div>` : '<p class="equipment-empty">No hay equipo seleccionado para este tramo. Puede volver a agregarlo arriba.</p>'}
    </section>`;
}

function renderEquipmentSummaryTransferSelector() {
  const host = equipmentQuery("#equipmentSummaryTransferSelector");
  if (!host) return;
  const events = activeEquipmentEvents();
  cleanupEquipmentSummaryTransferRoutes(events);
  host.classList.toggle("is-hidden", !equipmentState.summaryTransferEnabled);
  if (!equipmentState.summaryTransferEnabled) {
    host.innerHTML = "";
    return;
  }
  if (events.length < 2) {
    host.innerHTML = `<p class="equipment-empty">Cree dos o más ventanas para elegir los lugares del trasiego.</p>`;
    return;
  }
  const routes = equipmentSummaryTransferRoutesWithEvents(events);
  const activeRoute = equipmentActiveSummaryTransferRoute(events);
  const activeRouteEvents = equipmentTransferRouteEvents(activeRoute, events);
  const availableEvents = events.filter((event) => !activeRoute?.eventIds.includes(event.id));
  const routeTabs = routes
    .map(({ route, events: routeEvents }, index) => `
      <button
        type="button"
        class="equipment-transfer-route-tab${route.id === activeRoute?.id ? " is-active" : ""}"
        data-equipment-transfer-route-id="${escapeEquipmentHtml(route.id)}"
      >
        Trasiego ${index + 1}
        <span>${escapeEquipmentHtml(routeEvents.length)} lugares</span>
      </button>`)
    .join("");
  const chain = activeRouteEvents.length
    ? activeRouteEvents
        .map((event, index) => {
          const eventIndex = events.indexOf(event);
          const title = equipmentEventCardTitle(event, eventIndex);
          return `
            ${index ? '<span class="equipment-transfer-chain-arrow" aria-hidden="true">→</span>' : ""}
            <article class="equipment-transfer-chain-event">
              <span>${escapeEquipmentHtml(index ? `Destino ${index}` : "Origen")}</span>
              <strong>${escapeEquipmentHtml(`${eventIndex + 1}. ${title}`)}</strong>
              <small>${escapeEquipmentHtml(`Evento: ${event.name || "Por definir"} · Montaje: ${equipmentEventSetupDateTimeLabel(event)}`)}</small>
              <button
                type="button"
                data-equipment-transfer-remove-event="${escapeEquipmentHtml(event.id)}"
                aria-label="Quitar ${escapeEquipmentHtml(title)} del trasiego"
              >Quitar</button>
            </article>`;
        })
        .join("")
    : `<p class="equipment-empty">Seleccione primero el origen y después agregue todos los destinos de esta ruta.</p>`;
  const eventOptions = availableEvents
    .map((event) => {
      const eventIndex = events.indexOf(event);
      const title = equipmentEventCardTitle(event, eventIndex);
      return `<option value="${escapeEquipmentHtml(event.id)}">${escapeEquipmentHtml(`${eventIndex + 1}. ${title} · ${equipmentEventTransferDateTime(event)}`)}</option>`;
    })
    .join("");
  const comparisonRows = equipmentTransferComparisonRows();
  const effectiveRoute = equipmentEffectiveTransferRoutes(routes, comparisonRows)
    .find((entry) => entry.route.id === activeRoute?.id)?.route || activeRoute;
  const legEditors = activeRouteEvents.slice(0, -1)
    .map((from, index) => equipmentTransferLegEditorHtml(effectiveRoute, from, activeRouteEvents[index + 1], index, comparisonRows))
    .join("");
  host.innerHTML = `
    <div class="equipment-transfer-selector-head">
      <div>
        <strong>Uno o varios trasiegos</strong>
        <span>Use una ruta para un trasiego continuo o cree otra ruta para un trasiego distinto.</span>
      </div>
      <div class="equipment-transfer-selector-actions">
        <button type="button" data-equipment-transfer-new-route>Crear otro trasiego</button>
        <button type="button" data-equipment-transfer-delete-route>Eliminar trasiego</button>
      </div>
    </div>
    <div class="equipment-transfer-route-tabs" role="tablist" aria-label="Rutas de trasiego">${routeTabs}</div>
    <div class="equipment-transfer-chain">${chain}</div>
    <div class="equipment-transfer-leg-editors">${legEditors}</div>
    <div class="equipment-transfer-continue-row">
      <label>
        ${activeRouteEvents.length ? "Siguiente lugar" : "Lugar de origen"}
        <select data-equipment-transfer-next-event ${availableEvents.length ? "" : "disabled"}>
          <option value="">Seleccione un evento</option>
          ${eventOptions}
        </select>
      </label>
      <button type="button" data-equipment-transfer-continue disabled>Continuar trasiego</button>
      <button type="button" data-equipment-transfer-clear-route ${activeRouteEvents.length ? "" : "disabled"}>Limpiar ruta</button>
    </div>`;
}

function bindEquipmentSummaryTransferSelector() {
  const host = equipmentQuery("#equipmentSummaryTransferSelector");
  if (!host) return;
  host.querySelectorAll("[data-equipment-transfer-route-id]").forEach((button) => {
    button.addEventListener("click", () => {
      equipmentState.activeSummaryTransferRouteId = button.dataset.equipmentTransferRouteId || "";
      renderEquipmentModule();
    });
  });
  host.querySelectorAll("[data-equipment-transfer-remove-event]").forEach((button) => {
    button.addEventListener("click", () => {
      const route = equipmentActiveSummaryTransferRoute();
      if (!route) return;
      invalidateEquipmentRentalPreview();
      equipmentState.summaryTransferAutomatic = false;
      route.eventIds = route.eventIds.filter((eventId) => eventId !== button.dataset.equipmentTransferRemoveEvent);
      renderEquipmentModule();
    });
  });
  const nextEventSelect = host.querySelector("[data-equipment-transfer-next-event]");
  const continueButton = host.querySelector("[data-equipment-transfer-continue]");
  nextEventSelect?.addEventListener("change", () => {
    if (continueButton) continueButton.disabled = !nextEventSelect.value;
  });
  continueButton?.addEventListener("click", () => {
    const route = equipmentActiveSummaryTransferRoute();
    const eventId = nextEventSelect?.value || "";
    if (!route || !eventId || route.eventIds.includes(eventId)) return;
    const destination = activeEquipmentEvents().find((event) => event.id === eventId);
    const origin = equipmentTransferRouteEvents(route).at(-1) || null;
    const addEventToRoute = () => {
      invalidateEquipmentRentalPreview();
      equipmentState.summaryTransferAutomatic = false;
      route.automatic = false;
      route.eventIds.push(eventId);
      renderEquipmentModule();
    };
    if (!origin || !destination) {
      addEventToRoute();
      return;
    }
    openEquipmentLogisticsDecision({
      from: origin,
      to: destination,
      context: "transfer-leg",
      onTransfer: addEventToRoute,
      onRent: () => previewEquipmentRentReport({ skipLogisticsDecision: true })
    });
  });
  host.querySelector("[data-equipment-transfer-new-route]")?.addEventListener("click", () => {
    equipmentState.summaryTransferAutomatic = false;
    invalidateEquipmentRentalPreview();
    const route = createEquipmentSummaryTransferRoute();
    equipmentState.summaryTransferRoutes.push(route);
    equipmentState.activeSummaryTransferRouteId = route.id;
    renderEquipmentModule();
  });
  host.querySelector("[data-equipment-transfer-delete-route]")?.addEventListener("click", () => {
    equipmentState.summaryTransferAutomatic = false;
    invalidateEquipmentRentalPreview();
    const activeRouteId = equipmentState.activeSummaryTransferRouteId;
    equipmentState.summaryTransferRoutes = equipmentState.summaryTransferRoutes.filter(
      (route) => route.id !== activeRouteId
    );
    if (!equipmentState.summaryTransferRoutes.length) {
      equipmentState.summaryTransferRoutes.push(createEquipmentSummaryTransferRoute());
    }
    equipmentState.activeSummaryTransferRouteId = equipmentState.summaryTransferRoutes[0].id;
    renderEquipmentModule();
  });
  host.querySelector("[data-equipment-transfer-clear-route]")?.addEventListener("click", () => {
    equipmentState.summaryTransferAutomatic = false;
    const route = equipmentActiveSummaryTransferRoute();
    if (route) {
      invalidateEquipmentRentalPreview();
      route.eventIds = [];
      route.legSelections = {};
    }
    renderEquipmentModule();
  });
  bindEquipmentTransferLegEditors(host);
}

function bindEquipmentTransferLegEditors(host) {
  if (!host) return;
  host.querySelectorAll("[data-equipment-transfer-leg-editor]").forEach((editor) => {
    const context = () => {
      const events = activeEquipmentEvents();
      const route = equipmentState.summaryTransferRoutes.find((item) => item.id === editor.dataset.routeId);
      const from = events.find((item) => item.id === editor.dataset.fromEventId);
      const to = events.find((item) => item.id === editor.dataset.toEventId);
      return { route, from, to };
    };
    const editSelection = (identity, quantity) => {
      const { route, from, to } = context();
      if (!route || !from || !to) return;
      const key = equipmentTransferLegKey(from.id, to.id);
      const selections = (normalizeEquipmentTransferLegSelections(route.legSelections)[key] || [])
        .filter((item) => item.identity !== identity);
      if (quantity > 0) selections.push({ identity, quantity });
      // Preserve the hidden non-backline choices when editing in backline mode.
      equipmentSetTransferLegSelections(route, from, to, selections);
      invalidateEquipmentRentalPreview();
    };
    editor.querySelector("[data-equipment-transfer-backline-only]")?.addEventListener("change", (event) => {
      const { route, from, to } = context();
      if (!route || !from || !to || !equipmentEventIsSundayFunday(from)) return;
      route.legOptions = normalizeEquipmentTransferLegOptions(route.legOptions);
      route.legOptions[equipmentTransferLegKey(from.id, to.id)] = { backlineOnly: event.target.value === "yes" };
      invalidateEquipmentRentalPreview();
      renderEquipmentModule();
    });
    const select = editor.querySelector("[data-equipment-transfer-item-select]");
    const quantityInput = editor.querySelector("[data-equipment-transfer-item-quantity]");
    const addButton = editor.querySelector("[data-equipment-transfer-add-item]");
    select?.addEventListener("change", () => {
      if (addButton) addButton.disabled = !select.value;
      if (quantityInput) quantityInput.max = select.selectedOptions?.[0]?.dataset.max || "";
    });
    addButton?.addEventListener("click", () => {
      const { route, from, to } = context();
      if (!route || !from || !to) return;
      const identity = equipmentInventoryIdentityForDescription(select?.value);
      const candidate = equipmentTransferCandidatesForLeg(route, from, to, equipmentTransferComparisonRows())
        .find((item) => item.identity === identity);
      if (!candidate) return;
      const existing = equipmentTransferSelectedQuantity(route, from, to, identity);
      const requested = Math.max(1, Math.floor(Number(quantityInput?.value) || 1));
      editSelection(identity, Math.min(candidate.quantity, existing + requested));
      renderEquipmentModule();
    });
    editor.querySelectorAll("[data-equipment-transfer-toggle-item]").forEach((input) => {
      input.addEventListener("change", () => {
        if (input.checked) return;
        editSelection(input.dataset.equipmentTransferIdentity, 0);
        renderEquipmentModule();
      });
    });
    editor.querySelectorAll("[data-equipment-transfer-selected-quantity]").forEach((input) => {
      const update = (rerender) => {
        const quantity = Math.min(Number(input.max) || 0, Math.max(1, Math.floor(Number(input.value) || 1)));
        editSelection(input.dataset.equipmentTransferIdentity, quantity);
        if (rerender) renderEquipmentModule();
        else renderEquipmentPdfPreview();
      };
      input.addEventListener("input", () => update(false));
      input.addEventListener("change", () => update(true));
    });
  });
}

function equipmentSourceHeadingRepeatsDisplayTitle(row, title) {
  if (!["heading", "category", "header"].includes(row.type) || (row.notes || []).some((note) => String(note ?? "").trim())) return false;
  if (row.quantity !== null && row.quantity !== undefined && String(row.quantity).trim() !== "") return false;
  const headingKey = (value) => {
    const key = String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/\s+/g, " ").trim();
    return key === "luces" ? "iluminacion" : key;
  };
  const titleText = String(title || "");
  const titles = new Set([titleText, titleText.split("/").at(-1)].map(headingKey).filter(Boolean));
  const cellValues = (row.cells || []).map((cell) => String(cell.value ?? "")).filter((value) => value.trim());
  const description = String(row.description ?? "");
  if (!cellValues.length) return titles.has(headingKey(description));
  // An additional source cell or note is information, even on a heading row.
  if (!cellValues.some((value) => titles.has(headingKey(value)))) return false;
  if (!cellValues.every((value) => titles.has(headingKey(value)) || headingKey(value) === "cantidad")) return false;
  if (!description.trim() || titles.has(headingKey(description))) return true;
  return [" | ", " · ", " "].some((separator) => headingKey(cellValues.join(separator)) === headingKey(description));
}

function equipmentSectionItemsHtml(section, compact = false, sourceLinks = new Set(), displayTitle = section.title) {
  const itemMarkup = section.items
    .map((rawItem) => {
      const item = normalizeEquipmentItem(rawItem);
      if (!compact && item.editable && item.id) {
        const recognized = Boolean(section.importSource) || equipmentRecognizedInventoryChoice(item.description);
        const recognitionClass = recognized ? "" : " is-unrecognized";
        return `
          <tr class="equipment-service-item-row${recognitionClass}">
            <td class="equipment-qty equipment-service-quantity-cell">
              <input class="equipment-line-quantity" data-equipment-item-id="${escapeEquipmentHtml(item.id)}" data-equipment-field="quantity" type="number" min="${item.manual ? "1" : "0"}" step="1" value="${escapeEquipmentHtml(item.quantity)}" />
            </td>
            <td class="equipment-service-description-cell">
              <input class="equipment-line-description${recognitionClass}" data-equipment-item-id="${escapeEquipmentHtml(item.id)}" data-equipment-field="description" type="text" list="equipmentInventoryNameOptions" value="${escapeEquipmentHtml(item.description)}" aria-invalid="${recognized ? "false" : "true"}" />
              <span class="equipment-name-warning${recognized ? " is-hidden" : ""}">Nombre no reconocido. Seleccione el nombre exacto del inventario.</span>
            </td>
            <td class="equipment-row-action">
              <button class="equipment-row-remove" type="button" data-remove-equipment-item="${escapeEquipmentHtml(item.id)}" aria-label="Eliminar línea">X</button>
            </td>
          </tr>`;
      }
      return `
        <tr>
          <td class="equipment-qty equipment-service-quantity-cell">${escapeEquipmentHtml(item.quantity)}</td>
          <td class="equipment-service-description-cell">${escapeEquipmentHtml(item.description)}</td>
          ${compact ? "" : `<td class="equipment-row-action"></td>`}
        </tr>`;
    });
  let items = itemMarkup.join("");
  if (Array.isArray(section.rows) && section.rows.length) {
    const bySource = new Map(section.items.flatMap((item, index) => item.manual && !Number.isInteger(item.sourceItemIndex)
      ? [] : [[Number.isInteger(item.sourceItemIndex) ? item.sourceItemIndex : index, index]]));
    const included = new Set();
    let sourceIndex = -1;
    items = section.rows.map((row) => {
      if (row.type === "reference" || row.referenceOnly === true) return "";
      if (row.type === "item") {
        sourceIndex += 1;
        const index = bySource.get(Number.isInteger(row.sourceItemIndex) ? row.sourceItemIndex : sourceIndex);
        if (index === undefined) return "";
        included.add(index);
        const notes = (row.notes || []).map((note) => '<tr class="equipment-imported-note-row"><td colspan="' + (compact ? 2 : 3) + '">' + escapeEquipmentHtml(note) + '</td></tr>').join("");
        return itemMarkup[index] + notes;
      }
      if (equipmentSourceHeadingRepeatsDisplayTitle(row, displayTitle)) return "";
      const content = row.description || (row.cells || []).map((cell) => String(cell.value ?? "")).join(" · ");
      const notes = [...new Set((row.notes || []).map((note) => String(note ?? "")))]
        .filter((note) => note.trim() && note !== content)
        .map((note) => '<tr class="equipment-imported-note-row"><td colspan="' + (compact ? 2 : 3) + '">' + escapeEquipmentHtml(note) + '</td></tr>').join("");
      return '<tr class="equipment-imported-note-row" data-source-row-type="' + escapeEquipmentHtml(row.type) + '"><td colspan="' + (compact ? 2 : 3) + '">' + escapeEquipmentHtml(content) + '</td></tr>' + notes;
    }).join("") + itemMarkup.filter((_, index) => !included.has(index)).join("");
  }
  if (Array.isArray(section.notes)) {
    const representedNotes = new Set((section.rows || []).flatMap((row) => [row.description, ...(row.notes || []),
      ...(row.cells || []).map((cell) => String(cell.value ?? ""))]).filter(Boolean));
    items += section.notes.filter((note) => !representedNotes.has(note))
      .map((note) => '<tr class="equipment-imported-note-row"><td colspan="' + (compact ? 2 : 3) + '">' + escapeEquipmentHtml(note) + '</td></tr>').join("");
  }
  const sourceLink = `${section.importSource?.sourceFileUrl || ""}\0${section.importSource?.fileName || ""}`;
  if (section.importSource?.sourceFileUrl && !sourceLinks.has(sourceLink)) {
    sourceLinks.add(sourceLink);
    items += '<tr class="equipment-imported-source-row"><td colspan="' + (compact ? 2 : 3) + '"><a href="' + escapeEquipmentHtml(section.importSource.sourceFileUrl) + '" target="_blank" rel="noopener">Archivo original: ' + escapeEquipmentHtml(section.importSource.fileName) + '</a></td></tr>';
  }
  return items;
}

function tableForEquipmentSections(sections, compact = false) {
  if (!sections.length) {
    return `<p class="equipment-empty">Seleccione un servicio para cargar el equipo.</p>`;
  }
  const sourceLinks = new Set();
  const rows = equipmentDisplaySectionGroups(sections)
    .map((group) => {
      const section = group.sections[0];
      const sectionId = String(group.id || "");
      const sourceSectionId = String(section.id || "");
      const categorySection = { ...section, title: group.title, items: group.sections.flatMap((fragment) => fragment.items || []) };
      const inventoryCategories = compact ? [] : equipmentInventoryCategoriesForSection(categorySection);
      const expanded = !compact && equipmentState.expandedEquipmentSectionIds.has(sectionId);
      const items = group.sections.map((fragment) => equipmentSectionItemsHtml(fragment, compact, sourceLinks, group.title)).join("");
      if (compact) {
        return `
          <tr class="equipment-category-row">
            <td colspan="2">${escapeEquipmentHtml(group.title)}</td>
          </tr>
          ${items}`;
      }
      const categoryTitleEditor = section.manualSection
        ? `<label>Nombre de la categoría<input data-equipment-manual-section-title="${escapeEquipmentHtml(sectionId)}" type="text" value="${escapeEquipmentHtml(group.title)}" /></label>`
        : "";
      const categoryRemoveButton = section.manualSection
        ? `<button class="equipment-category-remove" type="button" data-remove-equipment-section="${escapeEquipmentHtml(sectionId)}">Eliminar categoría</button>`
        : "";
      const library = expanded ? `
        <tr class="equipment-category-library-row">
          <td colspan="3">
            <div class="equipment-category-library">
              ${categoryTitleEditor}
              <label class="equipment-category-choice-label">
                Equipo disponible en esta categoría
                <select data-equipment-category-choice="${escapeEquipmentHtml(sectionId)}">
                  <option value="">Seleccione el equipo</option>
                  ${equipmentInventoryOptionsHtml(inventoryCategories)}
                </select>
              </label>
              <label class="equipment-category-quantity-label">
                Cantidad
                <input data-equipment-category-quantity="${escapeEquipmentHtml(sectionId)}" type="number" min="0" step="1" value="1" />
              </label>
              <button type="button" data-equipment-category-add="${escapeEquipmentHtml(sourceSectionId)}" data-equipment-category-display-id="${escapeEquipmentHtml(sectionId)}" data-equipment-category-title="${escapeEquipmentHtml(group.title)}">Agregar</button>
              ${categoryRemoveButton}
            </div>
          </td>
        </tr>` : "";
      return `
        <tr class="equipment-category-row">
          <td colspan="3">
            <button class="equipment-category-toggle" type="button" data-equipment-category-toggle="${escapeEquipmentHtml(sectionId)}" aria-expanded="${expanded ? "true" : "false"}">
              <span>${escapeEquipmentHtml(group.title)}</span>
              <small>${expanded ? "Ocultar opciones" : "Ver y elegir equipo"}</small>
              <b aria-hidden="true">${expanded ? "−" : "+"}</b>
            </button>
          </td>
        </tr>
        ${library}
        ${items}`;
    })
    .join("");

  return `
    <table class="equipment-base-table equipment-service-table${compact ? " equipment-table-compact" : ""}">
      <colgroup>
        <col class="equipment-service-quantity-column" />
        <col class="equipment-service-description-column" />
        ${compact ? "" : '<col class="equipment-service-action-column" />'}
      </colgroup>
      <thead>
        <tr>
          <th class="equipment-service-quantity-heading">Cantidad</th>
          <th class="equipment-service-description-heading">Equipo</th>
          ${compact ? "" : '<th class="equipment-service-action-heading">Acción</th>'}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function equipmentEventLineCount(event) {
  return sectionsForEquipmentEvent(event).reduce((total, section) => total + (section.items?.length || 0), 0);
}

function renderEquipmentEvents() {
  const host = equipmentQuery("#equipmentEventsList");
  if (!host) return;
  if (!equipmentState.events.length) {
    host.innerHTML = `<p class="equipment-empty equipment-window-empty">Cree una ventana para que aparezca en este panel.</p>`;
    return;
  }
  const orderedEvents = sortEquipmentEventsByDate(equipmentState.events);
  host.innerHTML = orderedEvents
    .map((event, index) => {
      const activeClass = event.id === equipmentState.selectedEventId ? " is-active" : "";
      const lineCount = equipmentEventLineCount(event);
      const serviceName = event.serviceName || "Sin servicio";
      const date = formatEquipmentDate(event.date);
      const setupAt = equipmentEventSetupDateTimeLabel(event);
      const cardTitle = equipmentEventCardTitle(event, index);
      const eventName = event.name && event.name !== "Evento por definir" ? event.name : "";
      const eventNameLine = eventName ? `<span>Evento: ${escapeEquipmentHtml(eventName)}</span>` : "";
      const audioLine = Object.entries(cloneEquipmentDjAudioSelections(event.djAudioSelections, event.serviceIds || event.serviceId))
        .map(([serviceId, audioId]) => `<span>Audio de ${escapeEquipmentHtml(equipmentServices[serviceId].name)}: ${escapeEquipmentHtml(equipmentServices[audioId].name)}</span>`)
        .join("");
      const logisticsLine = event.equipmentInAt
        ? `<span>Ingreso: ${escapeEquipmentHtml(equipmentEventReturnDateTime(event))}</span>`
        : "";
      return `
        <article class="equipment-event-card${activeClass}">
          <button class="equipment-event-open" type="button" data-open-event="${escapeEquipmentHtml(event.id)}">
            <strong>${escapeEquipmentHtml(`${index + 1}. ${cardTitle}`)}</strong>
            <small>${escapeEquipmentHtml(serviceName)}</small>
            ${audioLine}
            ${eventNameLine}
            <span>Fecha del evento: ${escapeEquipmentHtml(date)}</span>
            <span>Montaje: ${escapeEquipmentHtml(setupAt)}</span>
            ${logisticsLine}
            <span>${escapeEquipmentHtml(lineCount)} líneas de equipo</span>
          </button>
          <div class="equipment-event-card-actions">
            <button class="equipment-event-pdf-button" type="button" data-save-event="${escapeEquipmentHtml(event.id)}" aria-label="Guardar PDF de ${escapeEquipmentHtml(cardTitle)}" data-live-permission="equipment.write">PDF</button>
            <button class="equipment-event-remove-button" type="button" data-remove-event="${escapeEquipmentHtml(event.id)}" aria-label="Eliminar ventana" data-live-permission="equipment.write">X</button>
          </div>
        </article>`;
    })
    .join("");
  host.querySelectorAll("[data-open-event]").forEach((button) => {
    button.addEventListener("click", () => loadEquipmentEvent(button.dataset.openEvent));
  });
  host.querySelectorAll("[data-save-event]").forEach((button) => {
    button.addEventListener("click", () => saveEquipmentEventPdf(button.dataset.saveEvent));
  });
  host.querySelectorAll("[data-remove-event]").forEach((button) => {
    button.addEventListener("click", () => removeEquipmentEventById(button.dataset.removeEvent));
  });
}

function startNewEquipmentWindowDraft() {
  if (equipmentExtraEntryBusy) return false;
  if (equipmentSharedDraftBlocksNavigation()) return false;
  if (equipmentSharedWorkspace.dirty && equipmentState.selectedEventId) equipmentPlannerDirtyIds.add(equipmentState.selectedEventId);
  syncActiveEquipmentEvent();
  resetEquipmentWindowDraft();
  renderEquipmentModule();
  const status = equipmentQuery("#equipmentSaveStatus");
  if (status) status.textContent = "Nueva ventana lista. Ingrese los datos y seleccione el tipo de servicio.";
}

function addEquipmentEvent() {
  return saveCurrentEquipmentWindowWithExtraChoices({ clearAfterSave: false });
}

function refreshEquipmentSummaryAndPreview() {
  syncActiveEquipmentEvent();
  if (equipmentQuery("#equipmentInventoryTable")) {
    equipmentQuery("#equipmentInventoryTable").innerHTML = tableForEquipmentInventory(equipmentFilterSummaryRows(equipmentRowsSummary()), true);
  }
  renderEquipmentSummaryDateNotice();
  renderEquipmentSummaryTransferSelector();
  renderEquipmentSummaryTransferNotice();
  renderEquipmentTransferUnusedPanel();
  renderEquipmentTransferPanel();
  bindEquipmentInventoryInputs();
  bindEquipmentSummaryTransferSelector();
  renderEquipmentPdfPreview();
  renderEquipmentWindowState();
}

function updateEquipmentItem(itemId, field, value) {
  const documentItem = equipmentState.documentSections.flatMap((section) => section.items || [])
    .find((item) => item.id === itemId);
  let manualMain = equipmentState.manualMainItems.find((item) => item.id === itemId);
  if (!manualMain) {
    for (const section of equipmentState.manualMainSections) {
      manualMain = section.items.find((item) => item.id === itemId);
      if (manualMain) break;
    }
  }
  if (!manualMain) {
    for (const items of equipmentState.sectionAddedItems.values()) {
      manualMain = items.find((item) => item.id === itemId);
      if (manualMain) break;
    }
  }
  const manualExtra = equipmentState.manualExtras.find((item) => item.id === itemId);
  const target = documentItem || manualMain || manualExtra;
  const nextValue = field === "quantity" ? Number(value || 0) || 0 : String(value || "");
  if (target) {
    if (field === "quantity" && (!Number.isInteger(nextValue) || nextValue < (documentItem ? 0 : 1)
      || (documentItem && !Number.isFinite(Number(value))))) return;
    if ((field === "quantity" ? Number(target[field]) : target[field]) === nextValue) return;
    if (field === "description") {
      delete target.warehouseInventoryId;
      delete target.inventoryCategory;
      if (equipmentInventoryCanonicalKey(target.description) !== equipmentInventoryCanonicalKey(nextValue)) {
        delete target.procurementChoice;
        delete target.inventoryIngressReceipts;
        delete target.stockIngressSourceId;
        delete target.pendingProcurementChoice;
      }
    }
    target[field] = nextValue;
    markEquipmentSharedDirty();
    return;
  }
  const override = equipmentState.itemOverrides.get(itemId) || {};
  override[field] = nextValue;
  equipmentState.itemOverrides.set(itemId, override);
  markEquipmentSharedDirty();
}

function pushDeletedEquipment(entry) {
  equipmentState.deletedStack.push(entry);
  markEquipmentSharedDirty();
}

function removeManualEquipmentItem(itemId) {
  const legacyIndex = equipmentState.manualMainItems.findIndex((item) => item.id === itemId);
  if (legacyIndex >= 0) {
    const [item] = equipmentState.manualMainItems.splice(legacyIndex, 1);
    pushDeletedEquipment({ type: "manual-main", item, index: legacyIndex });
    renderEquipmentModule();
    return;
  }

  for (const section of equipmentState.manualMainSections) {
    const itemIndex = section.items.findIndex((item) => item.id === itemId);
    if (itemIndex >= 0) {
      const [item] = section.items.splice(itemIndex, 1);
      pushDeletedEquipment({ type: "manual-section-item", sectionId: section.id, item, index: itemIndex });
      renderEquipmentModule();
      return;
    }
  }

  for (const [sectionId, items] of equipmentState.sectionAddedItems.entries()) {
    const itemIndex = items.findIndex((item) => item.id === itemId);
    if (itemIndex < 0) continue;
    const [item] = items.splice(itemIndex, 1);
    if (!items.length) equipmentState.sectionAddedItems.delete(sectionId);
    pushDeletedEquipment({ type: "section-added-item", sectionId, item, index: itemIndex });
    renderEquipmentModule();
    return;
  }

  const extraIndex = equipmentState.manualExtras.findIndex((item) => item.id === itemId);
  if (extraIndex >= 0) {
    const [item] = equipmentState.manualExtras.splice(extraIndex, 1);
    pushDeletedEquipment({ type: "manual-extra", item, index: extraIndex });
    renderEquipmentModule();
    return;
  }

  const override = equipmentState.itemOverrides.get(itemId);
  equipmentState.removedItemIds.add(itemId);
  equipmentState.itemOverrides.delete(itemId);
  pushDeletedEquipment({ type: "service-item", itemId, override });
  renderEquipmentModule();
}

function removeManualEquipmentSection(sectionId) {
  if (sectionId === "equipo-manual") {
    const items = [...equipmentState.manualMainItems];
    if (!items.length) return;
    equipmentState.manualMainItems = [];
    pushDeletedEquipment({ type: "manual-main-items", items });
  } else {
    const sectionIndex = equipmentState.manualMainSections.findIndex((section) => section.id === sectionId);
    if (sectionIndex < 0) return;
    const [section] = equipmentState.manualMainSections.splice(sectionIndex, 1);
    pushDeletedEquipment({ type: "manual-section", section, index: sectionIndex });
  }
  renderEquipmentModule();
}

function restoreLastDeletedEquipment() {
  const entry = equipmentState.deletedStack.pop();
  if (!entry) return;
  markEquipmentSharedDirty();
  if (entry.type === "manual-main") {
    equipmentState.manualMainItems.splice(entry.index, 0, entry.item);
  } else if (entry.type === "manual-section-item") {
    const section = equipmentState.manualMainSections.find((item) => item.id === entry.sectionId);
    if (section) section.items.splice(entry.index, 0, entry.item);
  } else if (entry.type === "manual-extra") {
    equipmentState.manualExtras.splice(entry.index, 0, entry.item);
  } else if (entry.type === "section-added-item") {
    const items = equipmentState.sectionAddedItems.get(entry.sectionId) || [];
    items.splice(entry.index, 0, entry.item);
    equipmentState.sectionAddedItems.set(entry.sectionId, items);
  } else if (entry.type === "service-item") {
    equipmentState.removedItemIds.delete(entry.itemId);
    if (entry.override) equipmentState.itemOverrides.set(entry.itemId, entry.override);
  } else if (entry.type === "manual-main-items") {
    equipmentState.manualMainItems = [...entry.items, ...equipmentState.manualMainItems];
  } else if (entry.type === "manual-section") {
    equipmentState.manualMainSections.splice(entry.index, 0, entry.section);
  }
  renderEquipmentModule();
}

function equipmentManualSectionForId(sectionId) {
  return equipmentState.manualMainSections.find((section) => section.id === sectionId) || null;
}

function addEquipmentChoiceToSection(sectionId, displaySectionId = sectionId, displayCategory = "") {
  const section = selectedEquipmentSections().find((entry) => entry.id === sectionId);
  const select = [...document.querySelectorAll("[data-equipment-category-choice]")]
    .find((element) => element.dataset.equipmentCategoryChoice === displaySectionId);
  const quantityInput = [...document.querySelectorAll("[data-equipment-category-quantity]")]
    .find((element) => element.dataset.equipmentCategoryQuantity === displaySectionId);
  const status = equipmentQuery("#equipmentSaveStatus");
  const description = String(select?.value || "").trim();
  const quantity = Math.max(0, Number(quantityInput?.value || 0) || 0);
  if (!section || !description) {
    if (status) status.textContent = "Seleccione un equipo del inventario antes de agregarlo.";
    return;
  }
  const category = String(select?.selectedOptions?.[0]?.parentElement?.label || displayCategory || section.inventoryCategory || section.title);
  const choices = equipmentWarehouseRecordsForDescription(description, category)
    .filter((record) => normalizeEquipmentKey(record.item?.category) === normalizeEquipmentKey(category));
  const choice = choices.length === 1 ? choices[0] : null;
  const metadata = { inventoryCategory: category, ...(choice ? { warehouseInventoryId: choice.id } : {}) };
  const existing = (section.items || [])
    .map(normalizeEquipmentItem)
    .find((item) => {
      if (equipmentPendingProcurementChoice(item)) return false;
      const records = equipmentWarehouseRecordsForItem(item, section);
      if (choice) return records.some((record) => record.id === choice.id);
      const itemCategory = (records.length === 1 ? records[0].item?.category : "") || item.inventoryCategory
        || (section.manualSection ? category : section.inventoryCategory || section.title);
      return normalizeEquipmentKey(itemCategory) === normalizeEquipmentKey(category)
        && equipmentInventoryIdentityForDescription(item.description, itemCategory) === equipmentInventoryIdentityForDescription(description, category);
    });
  if (existing?.id) {
    updateEquipmentItem(existing.id, "quantity", (Number(existing.quantity) || 0) + quantity);
  } else if (sectionId === "extras-manuales") {
    equipmentState.manualExtras.push({
      id: `manual-extra-${Date.now()}-${equipmentExtraCounter++}`,
      quantity,
      description,
      ...metadata
    });
  } else {
    const manualSection = equipmentManualSectionForId(sectionId);
    if (manualSection) {
      manualSection.items.push({
        id: `manual-main-${Date.now()}-${equipmentManualMainCounter++}`,
        quantity,
        description,
        ...metadata
      });
    } else {
      const addedItems = equipmentState.sectionAddedItems.get(sectionId) || [];
      addedItems.push({
        id: `section-item-${Date.now()}-${equipmentManualMainCounter++}`,
        quantity,
        description,
        ...metadata
      });
      equipmentState.sectionAddedItems.set(sectionId, addedItems);
    }
  }
  if (status) status.textContent = `Equipo agregado en ${displayCategory || section.title}: ${description}`;
  markEquipmentSharedDirty();
  renderEquipmentModule();
}

function updateEquipmentRecognitionState(input) {
  if (!input || input.dataset.equipmentField !== "description") return;
  const recognized = equipmentRecognizedInventoryChoice(input.value);
  input.classList.toggle("is-unrecognized", !recognized);
  input.setAttribute("aria-invalid", String(!recognized));
  const row = input.closest("tr");
  row?.classList.toggle("is-unrecognized", !recognized);
  row?.querySelector(".equipment-name-warning")?.classList.toggle("is-hidden", recognized);
}

function bindEquipmentSectionInputs() {
  const host = equipmentQuery("#equipmentMainTable");
  if (!host) return;
  host.querySelectorAll("[data-equipment-item-id]").forEach((input) => {
    const itemId = input.dataset.equipmentItemId;
    const item = selectedEquipmentSections().flatMap((section) => section.items).find((item) => item.id === itemId);
    if (input.dataset.equipmentField === "description" && item?.manual) {
      bindEquipmentExtraNameInput(input, itemId);
      return;
    }
    input.addEventListener("input", (event) => {
      updateEquipmentItem(input.dataset.equipmentItemId, input.dataset.equipmentField, event.target.value);
      updateEquipmentRecognitionState(input);
      refreshEquipmentSummaryAndPreview();
    });
    input.addEventListener("change", renderEquipmentModule);
  });
  host.querySelectorAll("[data-equipment-category-toggle]").forEach((button) => {
    button.addEventListener("click", () => {
      const sectionId = button.dataset.equipmentCategoryToggle || "";
      if (equipmentState.expandedEquipmentSectionIds.has(sectionId)) {
        equipmentState.expandedEquipmentSectionIds.delete(sectionId);
      } else {
        equipmentState.expandedEquipmentSectionIds.add(sectionId);
      }
      renderEquipmentModule();
    });
  });
  host.querySelectorAll("[data-equipment-category-add]").forEach((button) => {
    button.addEventListener("click", () => addEquipmentChoiceToSection(
      button.dataset.equipmentCategoryAdd || "",
      button.dataset.equipmentCategoryDisplayId || button.dataset.equipmentCategoryAdd || "",
      button.dataset.equipmentCategoryTitle || ""
    ));
  });
  host.querySelectorAll("[data-equipment-manual-section-title]").forEach((input) => {
    input.addEventListener("change", () => {
      const section = equipmentManualSectionForId(input.dataset.equipmentManualSectionTitle || "");
      if (section && input.value.trim() && section.title !== input.value.trim()) {
        section.title = input.value.trim();
        markEquipmentSharedDirty();
      }
      renderEquipmentModule();
    });
  });
  host.querySelectorAll("[data-remove-equipment-item]").forEach((button) => {
    button.addEventListener("click", () => removeManualEquipmentItem(button.dataset.removeEquipmentItem));
  });
  host.querySelectorAll("[data-remove-equipment-section]").forEach((button) => {
    button.addEventListener("click", () => removeManualEquipmentSection(button.dataset.removeEquipmentSection));
  });
}

async function addManualMainEquipmentItem() {
  const quantityInput = equipmentQuery("#equipmentManualMainQuantity");
  const descriptionInput = equipmentQuery("#equipmentManualMainDescription");
  const status = equipmentQuery("#equipmentSaveStatus");
  await addEquipmentExtraBatch([{ quantityInput, descriptionInput }], (extras) => {
    if (descriptionInput) descriptionInput.value = "";
    if (quantityInput) quantityInput.value = "1";
    if (status) status.textContent = `Extra agregado: ${extras[0].description}`;
  });
}

function addManualEquipmentSubtitle() {
  const subtitleInput = equipmentQuery("#equipmentManualSubtitle");
  const status = equipmentQuery("#equipmentSaveStatus");
  const title = subtitleInput?.value.trim() || "";
  if (!title) {
    if (status) status.textContent = "Escriba el subtítulo antes de agregarlo.";
    return;
  }
  equipmentState.manualMainSections.push({
    id: `manual-section-${Date.now()}-${equipmentManualSectionCounter++}`,
    title,
    items: []
  });
  markEquipmentSharedDirty();
  if (subtitleInput) subtitleInput.value = "";
  if (status) status.textContent = `Subtítulo agregado: ${title}`;
  renderEquipmentModule();
}

function renderEquipmentPredefinedExtras() {
  const host = equipmentQuery("#equipmentPredefinedExtras");
  if (!host) return;
  const services = currentEquipmentServices();
  const extraEntries = services.flatMap((service) => {
    return (service.extras || []).map((extra) => ({ service, extra }));
  });
  if (!extraEntries.length) {
    host.innerHTML = `<p class="equipment-empty">Este servicio no tiene extras cargados.</p>`;
    return;
  }
  const hasMultipleServices = services.length > 1;
  host.innerHTML = extraEntries
    .map(({ service, extra }) => {
      const extraKey = equipmentExtraSelectionKey(service.id, extra.id);
      const checked = isEquipmentExtraSelected(service.id, extra.id, services.length <= 1) ? "checked" : "";
      const itemCount = extra.items?.length || 0;
      const title = hasMultipleServices ? `${service.name} / ${extra.title}` : extra.title;
      return `
        <label class="equipment-extra-card">
          <input type="checkbox" data-extra-key="${escapeEquipmentHtml(extraKey)}" data-extra-id="${escapeEquipmentHtml(extra.id)}" ${checked} />
          <span>
            <strong>${escapeEquipmentHtml(title)}</strong>
            <span>${escapeEquipmentHtml(itemCount)} línea(s) de equipo</span>
          </span>
        </label>`;
    })
    .join("");
  host.querySelectorAll("[data-extra-key]").forEach((input) => {
    input.addEventListener("change", () => {
      if (input.checked) {
        equipmentState.selectedExtraIds.add(input.dataset.extraKey);
        equipmentState.selectedExtraIds.delete(input.dataset.extraId);
      } else {
        equipmentState.selectedExtraIds.delete(input.dataset.extraKey);
        equipmentState.selectedExtraIds.delete(input.dataset.extraId);
      }
      markEquipmentSharedDirty();
      renderEquipmentModule();
    });
  });
}

function renderManualEquipmentExtras() {
  const host = equipmentQuery("#equipmentManualExtrasList");
  if (!host) return;
  if (!equipmentState.manualExtras.length) {
    host.innerHTML = `<p class="equipment-empty">Los extras agregados aparecen al final del cuadro del servicio.</p>`;
    return;
  }
  host.innerHTML = equipmentState.manualExtras
    .map((extra) => {
      const recognized = equipmentRecognizedInventoryChoice(extra.description);
      return `
        <article class="equipment-extra-line equipment-extra-line-editable${recognized ? "" : " is-unrecognized"}">
          <label>
            Cantidad
            <input data-manual-extra-id="${escapeEquipmentHtml(extra.id)}" data-equipment-field="quantity" type="number" min="1" step="1" value="${escapeEquipmentHtml(extra.quantity)}" />
          </label>
          <label>
            Equipo extra
            <input class="${recognized ? "" : "is-unrecognized"}" data-manual-extra-id="${escapeEquipmentHtml(extra.id)}" data-equipment-field="description" type="text" list="equipmentInventoryNameOptions" value="${escapeEquipmentHtml(extra.description)}" aria-invalid="${recognized ? "false" : "true"}" />
            <span class="equipment-name-warning${recognized ? " is-hidden" : ""}">Nombre no reconocido por el inventario.</span>
          </label>
          <button type="button" data-remove-extra="${escapeEquipmentHtml(extra.id)}" aria-label="Eliminar extra">X</button>
        </article>`;
    })
    .join("");
  host.querySelectorAll("[data-manual-extra-id]").forEach((input) => {
    if (input.dataset.equipmentField === "description") {
      bindEquipmentExtraNameInput(input, input.dataset.manualExtraId);
      return;
    }
    input.addEventListener("input", (event) => {
      updateEquipmentItem(input.dataset.manualExtraId, input.dataset.equipmentField, event.target.value);
      if (input.dataset.equipmentField === "description") {
        const recognized = equipmentRecognizedInventoryChoice(input.value);
        input.classList.toggle("is-unrecognized", !recognized);
        input.setAttribute("aria-invalid", String(!recognized));
        input.closest("article")?.classList.toggle("is-unrecognized", !recognized);
        input.parentElement?.querySelector(".equipment-name-warning")?.classList.toggle("is-hidden", recognized);
      }
      refreshEquipmentSummaryAndPreview();
    });
    input.addEventListener("change", renderEquipmentModule);
  });
  host.querySelectorAll("[data-remove-extra]").forEach((button) => {
    button.addEventListener("click", () => {
      removeManualEquipmentItem(button.dataset.removeExtra);
    });
  });
}

async function addManualEquipmentExtra() {
  const quantityInput = equipmentQuery("#equipmentExtraQuantity");
  const descriptionInput = equipmentQuery("#equipmentExtraDescription");
  const status = equipmentQuery("#equipmentSaveStatus");
  await addEquipmentExtraBatch([{ quantityInput, descriptionInput }], (extras) => {
    if (descriptionInput) descriptionInput.value = "";
    if (quantityInput) quantityInput.value = "1";
    if (status) status.textContent = `Extra agregado: ${extras[0].description}`;
  });
}

const equipmentDefaultInventory = new Map();
const equipmentDefaultInventoryLookup = new Map();
const equipmentInventoryStaticItemsByWarehouseId = new Map();
const equipmentInventoryWarehouseIdByRowKey = new Map();
function equipmentInventoryLookupKey(value) {
  return normalizeEquipmentKey(value)
    .replace(/[.,;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function equipmentInventorySourceValue(item) {
  if (item && Object.prototype.hasOwnProperty.call(item, "value")) return item.value;
  return item?.sourceQuantity ?? "";
}

function equipmentInventoryNumber(value) {
  const clean = String(value ?? "").trim().replace(",", ".");
  if (!/^-?\d+(?:\.\d+)?$/.test(clean)) return 0;
  const number = Number(clean);
  return Number.isFinite(number) ? number : 0;
}

function equipmentInventoryIsExplicitZero(value) {
  const clean = String(value ?? "").trim().replace(",", ".");
  return Boolean(clean) && /^-?\d+(?:\.\d+)?$/.test(clean) && Number(clean) === 0;
}

function equipmentInventoryNeedsManualEntry(value) {
  return String(value ?? "").trim() === "" || equipmentInventoryIsExplicitZero(value);
}

function equipmentInventoryRowKey(item) {
  if (item?.warehouseInventoryId) {
    return `inventario-bodega-${String(item.warehouseInventoryId).replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
  }
  const sourceRow = Number(item?.sourceRow) || "sin-fila";
  const descriptionKey = equipmentInventoryLookupKey(item?.description) || "equipo";
  return `inventario-${sourceRow}-${descriptionKey}`;
}

const equipmentInventoryItemsByLookupKey = new Map();
let equipmentInventoryStaticItemIndex = 0;
equipmentInventorySourceCategories.forEach((category) => {
  (Array.isArray(category?.items) ? category.items : []).forEach((item) => {
    const rowKey = equipmentInventoryRowKey(item);
    equipmentInventoryStaticItemIndex += 1;
    const warehouseId = `item-${String(equipmentInventoryStaticItemIndex).padStart(4, "0")}`;
    const lookupKey = equipmentInventoryLookupKey(item?.description);
    const sourceValue = equipmentInventorySourceValue(item);
    equipmentDefaultInventory.set(rowKey, sourceValue);
    equipmentInventoryStaticItemsByWarehouseId.set(warehouseId, item);
    equipmentInventoryWarehouseIdByRowKey.set(rowKey, warehouseId);
    if (!lookupKey) return;
    if (!equipmentInventoryItemsByLookupKey.has(lookupKey)) equipmentInventoryItemsByLookupKey.set(lookupKey, []);
    equipmentInventoryItemsByLookupKey.get(lookupKey).push(item);
  });
});
equipmentInventoryItemsByLookupKey.forEach((items, lookupKey) => {
  if (items.length === 1) equipmentDefaultInventoryLookup.set(lookupKey, equipmentInventorySourceValue(items[0]));
});

function equipmentWarehouseNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, number);
}

function equipmentWarehouseMovementDateTime(movement) {
  return String(movement?.dateTime || movement?.date || movement?.createdAt || "");
}

function equipmentWarehouseMovementStats(itemId, movements) {
  const stats = {
    out: 0,
    consumed: 0,
    workshop: 0,
    rented: 0,
    lost: 0,
    consumptionLots: [],
    workshopLots: [],
    rentalLots: []
  };
  const entries = (Array.isArray(movements) ? movements : [])
    .filter((movement) => String(movement?.itemId || "") === String(itemId || ""))
    .slice()
    .sort((first, second) => {
      const firstKey = `${first?.dateTime || first?.date || ""}|${first?.createdAt || ""}`;
      const secondKey = `${second?.dateTime || second?.date || ""}|${second?.createdAt || ""}`;
      return firstKey.localeCompare(secondKey);
    });

  const removeLotQuantity = (lots, quantity, relatedMovementId = "") => {
    let remaining = quantity;
    const target = lots.find((lot) => lot.movementId === relatedMovementId);
    const candidates = [...(target ? [target] : []), ...lots.filter((lot) => lot !== target)];
    for (const lot of candidates) {
      if (remaining <= 0) break;
      const returned = Math.min(lot.quantity, remaining);
      lot.quantity -= returned;
      remaining -= returned;
    }
  };

  entries.forEach((movement) => {
    const quantity = equipmentWarehouseNumber(movement?.quantity);
    if (!quantity) return;
    if (movement.type === "salida") stats.out += quantity;
    if (movement.type === "ingreso_evento") stats.out -= quantity;
    if (movement.type === "consumo") {
      stats.consumed += quantity;
      stats.consumptionLots.push({
        movementId: movement.id,
        quantity,
        dateTime: equipmentWarehouseMovementDateTime(movement),
        reference: movement.sourceEventName || movement.reference
      });
    }
    if (movement.type === "taller") {
      stats.workshop += quantity;
      stats.workshopLots.push({
        movementId: movement.id,
        quantity,
        dateTime: equipmentWarehouseMovementDateTime(movement),
        repair: movement.repair,
        sparePart: movement.sparePart
      });
    }
    if (movement.type === "devolucion_taller") {
      stats.workshop -= quantity;
      removeLotQuantity(stats.workshopLots, quantity, movement.relatedMovementId);
    }
    if (movement.type === "renta") {
      stats.rented += quantity;
      stats.rentalLots.push({
        movementId: movement.id,
        quantity,
        dateTime: equipmentWarehouseMovementDateTime(movement),
        reference: movement.reference
      });
    }
    if (movement.type === "devolucion_renta") {
      stats.rented -= quantity;
      removeLotQuantity(stats.rentalLots, quantity, movement.relatedMovementId);
    }
    if (movement.type === "perdido") stats.lost += quantity;
    if (movement.type === "recuperado") stats.lost -= quantity;
  });

  stats.out = Math.max(0, stats.out);
  stats.consumed = Math.max(0, stats.consumed);
  stats.workshop = Math.max(0, stats.workshop);
  stats.rented = Math.max(0, stats.rented);
  stats.lost = Math.max(0, stats.lost);
  stats.workshopLots = stats.workshopLots.filter((lot) => lot.quantity > 0);
  stats.rentalLots = stats.rentalLots.filter((lot) => lot.quantity > 0);
  stats.reserved = stats.out + stats.consumed + stats.workshop + stats.rented + stats.lost;
  return stats;
}

function equipmentWarehouseAutomaticObservation(stats) {
  const notes = [];
  if (stats.consumed > 0) {
    const dates = [...new Set(stats.consumptionLots.map((lot) => formatEquipmentDateTime(lot.dateTime, "")).filter(Boolean))];
    const events = [...new Set(stats.consumptionLots.map((lot) => String(lot.reference || "").trim()).filter(Boolean))];
    const detail = [
      dates.length ? `Fecha de consumo: ${dates.join(", ")}` : "",
      events.length ? `Evento: ${events.join(" / ")}` : ""
    ].filter(Boolean).join(". ");
    notes.push(`Consumido: ${stats.consumed}${detail ? `. ${detail}` : ""}`);
  }
  if (stats.workshop > 0) {
    const dates = [...new Set(stats.workshopLots.map((lot) => formatEquipmentDateTime(lot.dateTime, "")).filter(Boolean))];
    const repairs = [...new Set(stats.workshopLots.map((lot) => String(lot.repair || "").trim()).filter(Boolean))];
    const spareParts = [...new Set(stats.workshopLots.map((lot) => String(lot.sparePart || "").trim()).filter(Boolean))];
    const detail = [
      dates.length ? `Salió de bodega: ${dates.join(", ")}` : "",
      repairs.length ? `Falla: ${repairs.join(" / ")}` : "",
      spareParts.length ? `Repuesto: ${spareParts.join(" / ")}` : ""
    ].filter(Boolean).join(". ");
    notes.push(`En taller: ${stats.workshop}${detail ? `. ${detail}` : ""}`);
  }
  if (stats.out > 0) notes.push(`${stats.out} ${stats.out === 1 ? "unidad está" : "unidades están"} fuera por evento`);
  if (stats.rented > 0) {
    const dates = [...new Set(stats.rentalLots.map((lot) => formatEquipmentDateTime(lot.dateTime, "")).filter(Boolean))];
    const clients = [...new Set(stats.rentalLots.map((lot) => String(lot.reference || "").trim()).filter(Boolean))];
    const detail = [
      dates.length ? `Salió de bodega: ${dates.join(", ")}` : "",
      clients.length ? `Cliente: ${clients.join(" / ")}` : ""
    ].filter(Boolean).join(". ");
    notes.push(`En renta: ${stats.rented}${detail ? `. ${detail}` : ""}`);
  }
  if (stats.lost > 0) notes.push(`${stats.lost} ${stats.lost === 1 ? "unidad está reportada" : "unidades están reportadas"} como pérdida`);
  return notes.join(" · ");
}

function equipmentWarehousePayloadFingerprint(payload) {
  const state = payload?.state || payload || {};
  const movements = Array.isArray(state?.movements) ? state.movements : [];
  return JSON.stringify({
    savedAt: payload?.savedAt || "",
    updatedAt: state?.updatedAt || "",
    items: (Array.isArray(state?.items) ? state.items : []).map((item) => [
      item?.id,
      item?.name,
      item?.category,
      item?.itemType,
      item?.quantity,
      item?.notes,
      item?.updatedAt,
      Boolean(item?.archived),
      item?.sourceKey,
      item?.descriptionAliases,
      item?.approvedDescriptionAliases,
      item?.classificationConfirmed,
      item?.equipmentPurchaseLinks
    ]),
    stockReceipts: state.equipmentStockReceipts || [],
    movements: movements.map((movement) => [
      movement?.id, movement?.itemId, movement?.type, movement?.quantity,
      movement?.relatedMovementId, movement?.dateTime, movement?.date,
      movement?.createdAt, movement?.updatedAt, movement?.reference,
      movement?.sourceEventName, movement?.repair, movement?.sparePart,
      movement?.notes, movement?.description, movement?.responsible
    ])
  });
}

function applyEquipmentWarehouseInventoryPayload(payload) {
  const state = payload?.state || payload;
  if (!state || !Array.isArray(state.items)) return false;
  const freshness = Date.parse(payload?.savedAt || payload?.publishedAt || state?.updatedAt || "") || 0;
  if (
    equipmentWarehouseInventoryState.loaded &&
    freshness > 0 &&
    equipmentWarehouseInventoryState.freshness > freshness
  ) {
    return false;
  }
  const fingerprint = equipmentWarehousePayloadFingerprint(payload);
  if (equipmentWarehouseInventoryState.loaded && fingerprint === equipmentWarehouseInventoryState.fingerprint) {
    return false;
  }

  const movements = Array.isArray(state.movements) ? state.movements : [];
  const seenIds = new Set();
  const records = state.items
    .filter((item) => {
      if (!item || item.archived) return false;
      const id = String(item.id || "");
      if (id && seenIds.has(id)) return false;
      if (id) seenIds.add(id);
      return true;
    })
    .map((rawItem) => {
      const item = JSON.parse(JSON.stringify(rawItem));
      const stats = equipmentWarehouseMovementStats(item.id, movements);
      const physical = equipmentWarehouseNumber(item.quantity);
      const staticCandidate = equipmentInventoryStaticItemsByWarehouseId.get(String(item.id || "")) || null;
      const currentKeys = equipmentWarehouseRecordLookupKeys(item);
      const staticItem = !item.sourceKey || currentKeys.includes(equipmentInventoryCanonicalKey(staticCandidate?.description))
        ? staticCandidate
        : null;
      const automaticObservation = equipmentWarehouseAutomaticObservation(stats);
      const inventoryNote = String(item.notes || "").trim();
      const noteAlreadyVisible = inventoryNote && automaticObservation.includes(inventoryNote);
      return {
        id: String(item.id || ""),
        item,
        physical,
        available: Math.max(0, physical - stats.reserved),
        stats,
        staticItem,
        consumable: equipmentRowIsConsumable({ item, inventorySourceItem: staticItem }),
        automaticObservation: [automaticObservation, inventoryNote && !noteAlreadyVisible ? `Nota del inventario: ${inventoryNote}` : ""]
          .filter(Boolean)
          .join(" · ")
      };
    });

  const recordsById = new Map();
  const recordsByLookupKey = new Map();
  const recordsByStableKey = new Map();
  records.forEach((record) => {
    const key = equipmentInventoryCanonicalKey(record.item?.sourceKey || record.item?.name);
    if (!recordsByStableKey.has(key)) recordsByStableKey.set(key, []);
    recordsByStableKey.get(key).push(record);
  });
  records.forEach((record) => {
    const key = equipmentInventoryCanonicalKey(record.item?.sourceKey || record.item?.name);
    record.inventoryIdentity = record.id ? `inventario-bodega-${record.id}` : key;
    if (record.id) recordsById.set(record.id, record);
    equipmentWarehouseRecordLookupKeys(record.item, record.staticItem)
      .forEach((lookupKey) => {
        if (!recordsByLookupKey.has(lookupKey)) recordsByLookupKey.set(lookupKey, []);
        const matches = recordsByLookupKey.get(lookupKey);
        if (!matches.includes(record)) matches.push(record);
      });
  });

  equipmentWarehouseInventoryState.loaded = true;
  equipmentWarehouseInventoryState.fingerprint = fingerprint;
  equipmentWarehouseInventoryState.freshness = Math.max(equipmentWarehouseInventoryState.freshness, freshness);
  equipmentWarehouseInventoryState.records = records;
  equipmentWarehouseInventoryState.stockReceipts = Array.isArray(state.equipmentStockReceipts) ? state.equipmentStockReceipts : [];
  equipmentWarehouseInventoryState.recordsById = recordsById;
  equipmentWarehouseInventoryState.recordsByLookupKey = recordsByLookupKey;
  equipmentWarehouseInventoryState.recordsByStableKey = recordsByStableKey;
  invalidateEquipmentRentalPreview();
  return true;
}

function equipmentInventorySummaryCategories() {
  if (!equipmentWarehouseInventoryState.loaded) {
    return equipmentUsesServerWarehouseInventory() ? [] : equipmentInventorySourceCategories;
  }
  const categories = [];
  const categoriesByKey = new Map();
  equipmentWarehouseInventoryState.records.forEach((record) => {
    const title = String(record.item?.category || "Equipo sin categoria").trim() || "Equipo sin categoria";
    const categoryKey = normalizeEquipmentKey(title);
    let category = categoriesByKey.get(categoryKey);
    if (!category) {
      category = { title, items: [] };
      categoriesByKey.set(categoryKey, category);
      categories.push(category);
    }
    category.items.push({
      description: String(record.item?.name || "Equipo sin nombre"),
      legacyDescription: record.staticItem?.description || "",
      sourceKey: record.item?.sourceKey || "",
      descriptionAliases: [...(Array.isArray(record.item?.descriptionAliases) ? record.item.descriptionAliases : [])],
      value: record.physical,
      sourceQuantity: String(record.physical),
      itemType: record.consumable ? "consumible" : "equipo",
      warehouseInventoryId: record.id,
      warehouseRecord: record
    });
  });
  return categories;
}

function equipmentInventoryChoiceCategories() {
  return equipmentInventorySummaryCategories()
    .map((category) => ({
      title: String(category?.title || "Equipo").trim() || "Equipo",
      items: (Array.isArray(category?.items) ? category.items : [])
        .map((item) => String(item?.description || "").trim())
        .filter(Boolean)
    }))
    .filter((category) => category.items.length);
}

function equipmentExtraNameChoices() {
  const choices = [];
  const keys = new Set();
  equipmentInventorySummaryCategories().forEach((category) => {
    (category.items || []).forEach((item) => {
      const name = String(item.description || "").trim();
      const id = item.warehouseInventoryId || `source:${normalizeEquipmentKey(category.title)}:${equipmentInventoryCanonicalKey(name)}`;
      if (!name || keys.has(id)) return;
      keys.add(id);
      choices.push({
        id, name, category: category.title,
        ...(item.warehouseInventoryId ? { warehouseInventoryId: item.warehouseInventoryId } : {}),
        sourceKey: item.sourceKey || name,
        aliases: item.descriptionAliases || [],
        itemType: item.itemType || "equipo"
      });
    });
  });
  // Current service cells also remain selectable when warehouse stock is absent.
  Object.values(equipmentServices).forEach((service) => {
    [...(service.mainSections || []), ...(service.extras || [])].forEach((section) => {
      if (!service.importSource && !section.importSource) return;
      (section.items || []).forEach((rawItem) => {
        const { description } = normalizeEquipmentItem(rawItem);
        const name = String(description || "").trim();
        if (!name || equipmentWarehouseRecordsForDescription(name, section.title).length) return;
        const id = `source:${normalizeEquipmentKey(section.title)}:${equipmentInventoryCanonicalKey(name)}`;
        if (keys.has(id)) return;
        keys.add(id);
        choices.push({ id, name, category: section.title, sourceKey: name });
      });
    });
  });
  return choices;
}

function equipmentExtraChoiceForInput(input) {
  if (!input) return null;
  const choices = equipmentExtraNameChoices();
  const selected = choices.find((choice) => choice.id === input.dataset.equipmentChoiceId && choice.name === input.value.trim());
  if (selected) return selected;
  const key = equipmentInventoryCanonicalKey(input.value);
  const exact = choices.filter((choice) => [choice.name, choice.sourceKey, ...(choice.aliases || [])].some((name) => equipmentInventoryCanonicalKey(name) === key));
  return key && exact.length === 1 ? exact[0] : null;
}

function equipmentExtraChoiceMetadata(choice) {
  return {
    description: choice.name,
    ...(choice.warehouseInventoryId ? { warehouseInventoryId: choice.warehouseInventoryId } : {}),
    inventoryCategory: choice.category || "Equipo sin categoria"
  };
}

async function equipmentExtraFromInputs(quantityInput, descriptionInput, rowLabel = "") {
  const status = equipmentQuery("#equipmentSaveStatus");
  const quantity = Number(quantityInput?.value);
  const description = String(descriptionInput?.value || "").trim();
  const choice = equipmentExtraChoiceForInput(descriptionInput);
  if (!Number.isInteger(quantity) || quantity < 1 || !description) {
    if (status) status.textContent = `${rowLabel}${!Number.isInteger(quantity) || quantity < 1 ? "Ingrese una cantidad entera mayor que cero." : "Escriba el nombre del equipo o elimine esta fila."}`;
    (!Number.isInteger(quantity) || quantity < 1 ? quantityInput : descriptionInput)?.focus();
    return null;
  }
  if (equipmentRecognizedInventoryChoice(description)) {
    if (!choice) {
      if (status) status.textContent = `${rowLabel}Seleccione una coincidencia para identificar el equipo en inventario.`;
      descriptionInput?.focus();
      return null;
    }
    const recorded = equipmentState.completedStockIngressBySourceId.get(descriptionInput?.dataset?.stockIngressSourceId);
    const sameRecordedItem = recorded && choice.warehouseInventoryId === recorded.item.itemId;
    return { quantity, ...equipmentExtraChoiceMetadata(choice), ...(sameRecordedItem ? {
      procurementChoice: "save", inventoryIngressReceipts: [recorded.receipt]
    } : {}) };
  }
  const extra = { quantity, description, inventoryCategory: choice?.category || "Extras manuales" };
  const procurementChoice = await requestEquipmentUnknownChoice(extra);
  if (!procurementChoice) return null;
  if (procurementChoice === "save" && descriptionInput?.dataset) {
    const fingerprint = JSON.stringify([description, quantity, extra.inventoryCategory, equipmentState.selectedEventId || equipmentState.draftWarehouseDispatchId]);
    if (descriptionInput.dataset.stockIngressFingerprint !== fingerprint) {
      descriptionInput.dataset.stockIngressFingerprint = fingerprint;
      descriptionInput.dataset.stockIngressSourceId = createEquipmentWarehouseDispatchId();
    }
    extra.stockIngressSourceId = descriptionInput.dataset.stockIngressSourceId;
  }
  return { ...extra, procurementChoice };
}

function requestEquipmentUnknownChoice(extra) {
  const dialog = equipmentQuery("#equipmentUnknownItemDialog");
  if (!dialog || equipmentUnknownItemDecision) return Promise.resolve(null);
  equipmentQuery("#equipmentUnknownItemName").textContent = extra.description;
  equipmentQuery("#equipmentUnknownItemQuantity").textContent = `Cantidad: ${extra.quantity}`;
  return new Promise((resolve) => {
    equipmentUnknownItemDecision = { resolve };
    dialog.showModal();
  });
}

function resolveEquipmentUnknownDecision(choice = null) {
  const pending = equipmentUnknownItemDecision;
  if (!pending) return;
  equipmentUnknownItemDecision = null;
  equipmentQuery("#equipmentUnknownItemDialog")?.close();
  pending.resolve(["save", "rent", "purchase"].includes(choice) ? choice : null);
}

async function postPendingEquipmentStockIngress() {
  const pending = equipmentState.pendingStockIngressRequest;
  if (!pending) return null;
  equipmentState.stockIngressSaving = true;
  const root = equipmentQuery("#requerimientoEquipoPage");
  const previousInert = root?.inert || false;
  if (root) root.inert = true;
  const status = equipmentQuery("#equipmentSaveStatus");
  if (status) status.textContent = "Registrando el nuevo ingreso en Contabilidad de Equipo...";
  try {
    if (typeof window.flushWarehouseInventoryChanges === "function") await window.flushWarehouseInventoryChanges();
    const response = await fetch("/api/inventario-bodega/ingresos-desde-equipo", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: pending.requestId, items: pending.items, event: pending.event })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if ([400, 413].includes(response.status)) equipmentState.pendingStockIngressRequest = null;
      throw new Error(payload.error || "No se pudo confirmar el ingreso. Vuelve a intentar; se conservará la misma operación para evitar duplicados.");
    }
    const received = payload.receipt;
    if (!payload.state || received?.requestId !== pending.requestId || !Array.isArray(received.items)
        || received.items.length !== pending.items.length || received.items.some((entry, index) => (
          !entry.itemId || Number(entry.quantity) !== pending.items[index].quantity
        ))) {
      throw new Error("El servidor no confirmó todas las líneas del ingreso. Vuelve a intentar la misma operación.");
    }
    pending.sourceIds.forEach((sourceId, index) => {
      const item = received.items[index];
      equipmentState.completedStockIngressBySourceId.set(sourceId, {
        item,
        receipt: { requestId: received.requestId, itemId: item.itemId, quantity: item.quantity, index }
      });
    });
    equipmentState.pendingStockIngressRequest = null;
    applyEquipmentWarehouseInventoryPayload(payload);
    document.dispatchEvent(new CustomEvent("live:warehouse-server-updated", { detail: payload }));
    return payload;
  } finally {
    equipmentState.stockIngressSaving = false;
    if (root) root.inert = previousInert;
  }
}

async function reconcilePendingEquipmentStockIngress() {
  if (equipmentState.pendingStockIngressRequest) await postPendingEquipmentStockIngress();
}

async function registerSavedEquipmentExtras(items) {
  await reconcilePendingEquipmentStockIngress();
  const saved = items.filter((item) => item.procurementChoice === "save" && !item.inventoryIngressReceipts?.length);
  if (!saved.length) return items;
  saved.forEach((item) => { item.stockIngressSourceId ||= createEquipmentWarehouseDispatchId(); });
  const unrecorded = saved.filter((item) => !equipmentState.completedStockIngressBySourceId.has(item.stockIngressSourceId));
  if (unrecorded.length) {
    const draft = currentEquipmentEventDraft();
    equipmentState.pendingStockIngressRequest = {
      requestId: createEquipmentWarehouseDispatchId(),
      sourceIds: unrecorded.map((item) => item.stockIngressSourceId),
      items: unrecorded.map((item) => ({ description: item.description, quantity: Number(item.quantity), category: item.inventoryCategory || "Extras manuales" })),
      event: { id: equipmentState.selectedEventId || equipmentState.draftWarehouseDispatchId, name: draft.name, place: draft.place, date: draft.date }
    };
    await postPendingEquipmentStockIngress();
  }
  saved.forEach((item) => {
    const recorded = equipmentState.completedStockIngressBySourceId.get(item.stockIngressSourceId);
    if (!recorded) throw new Error("Falta la confirmación del ingreso de equipo.");
    item.warehouseInventoryId = recorded.item.itemId;
    item.inventoryCategory = recorded.item.category;
    item.inventoryIngressReceipts = [recorded.receipt];
  });
  return items;
}

function sendEquipmentPurchaseRequest(items) {
  const purchases = new Map();
  const events = equipmentSharedWorkspace.state?.events || equipmentState.events;
  items.filter(item => item.procurementChoice === "purchase" && Number(item.quantity) > 0).forEach(item => {
    const explicitId = item.warehouseInventoryId || item.inventorySourceItem?.warehouseInventoryId || "";
    const category = item.inventoryCategory || item.categoryTitle || "Compras";
    const key = explicitId ? `id:${explicitId}` : `new:${normalizeEquipmentKey(category)}:${equipmentInventoryCanonicalKey(item.description)}`;
    const entry = purchases.get(key) || { description: item.description, quantity: 0,
      inventoryCategory: category, itemType: item.itemType || (equipmentRowIsConsumable(item) ? "consumible" : "equipo"),
      ...(explicitId ? { warehouseInventoryId: String(explicitId) } : {}), eventItemRefs: [] };
    entry.quantity += Number(item.quantity);
    events.forEach(event => (event.sections || []).forEach(section => (section.items || []).forEach(raw => {
      const line = normalizeEquipmentItem(raw);
      const matches = explicitId ? String(line.warehouseInventoryId || "") === String(explicitId)
        : !line.warehouseInventoryId && equipmentInventoryCanonicalKey(line.description) === equipmentInventoryCanonicalKey(item.description)
          && normalizeEquipmentKey(line.inventoryCategory || section.inventoryCategory || section.title) === normalizeEquipmentKey(category);
      if (matches && line.id && line.procurementChoice === "purchase" && !entry.eventItemRefs.some(ref => ref.eventId === event.id && ref.itemId === line.id))
        entry.eventItemRefs.push({ eventId: event.id, itemId: line.id, description: line.description });
    })));
    purchases.set(key, entry);
  });
  if (purchases.size) document.dispatchEvent(new CustomEvent("live:warehouse-purchase-request", {
    detail: { requestId: createEquipmentWarehouseDispatchId(), items: [...purchases.values()], returnPage: "requerimiento-equipo" }
  }));
}

async function addEquipmentExtraBatch(inputs, onAdded) {
  if (equipmentExtraEntryBusy) return false;
  equipmentExtraEntryBusy = true;
  try {
    await reconcilePendingEquipmentStockIngress();
    const extras = [];
    for (const input of inputs) {
      const extra = await equipmentExtraFromInputs(input.quantityInput, input.descriptionInput, input.rowLabel || "");
      if (!extra) return false;
      extras.push(extra);
    }
    await registerSavedEquipmentExtras(extras);
    appendEquipmentExtraItems(extras);
    onAdded?.(extras);
    inputs.forEach(({ descriptionInput }) => {
      if (descriptionInput?.dataset) {
        delete descriptionInput.dataset.stockIngressSourceId;
        delete descriptionInput.dataset.stockIngressFingerprint;
      }
    });
    renderEquipmentModule();
    sendEquipmentPurchaseRequest(extras);
    return true;
  } catch (error) {
    const status = equipmentQuery("#equipmentSaveStatus");
    if (status) { status.textContent = error.message || "No se pudo guardar el extra y su ingreso en bodega."; status.classList?.add("is-error"); }
    return false;
  } finally {
    equipmentExtraEntryBusy = false;
  }
}

async function resolveEquipmentPendingExtraChoices() {
  await reconcilePendingEquipmentStockIngress();
  const items = [
    ...equipmentState.manualMainItems,
    ...equipmentState.manualMainSections.flatMap((section) => section.items || []),
    ...equipmentState.manualExtras,
    ...equipmentState.documentSections.flatMap((section) => section.items || [])
      .filter((item) => !equipmentState.removedItemIds.has(item.id)),
    ...[...equipmentState.sectionAddedItems.values()].flat()
  ];
  const purchases = [];
  const decisions = [];
  for (const item of items) {
    const recorded = equipmentState.completedStockIngressBySourceId.get(item.stockIngressSourceId);
    if (recorded && equipmentInventoryCanonicalKey(item.description) === equipmentInventoryCanonicalKey(recorded.item.description)
        && (!item.warehouseInventoryId || item.warehouseInventoryId === recorded.item.itemId)
        && (!item.inventoryCategory || equipmentInventoryCanonicalKey(item.inventoryCategory) === equipmentInventoryCanonicalKey(recorded.item.category))) {
      item.procurementChoice = "save";
      item.warehouseInventoryId = recorded.item.itemId;
      item.inventoryCategory = recorded.item.category;
      item.inventoryIngressReceipts = [recorded.receipt];
      delete item.pendingProcurementChoice;
    }
    if (!String(item.description || "").trim() || item.procurementChoice) continue;
    if (!item.pendingProcurementChoice && equipmentRecognizedInventoryChoice(item.description)) continue;
    const choice = item.pendingProcurementChoice || await requestEquipmentUnknownChoice(item);
    if (!choice) return null;
    decisions.push({ item, choice });
    if (choice === "purchase") purchases.push(item);
  }
  const selected = decisions.map(({ item, choice }) => ({ ...item, procurementChoice: choice,
    stockIngressSourceId: item.stockIngressSourceId || createEquipmentWarehouseDispatchId() }));
  decisions.forEach(({ item, choice }, index) => {
    item.stockIngressSourceId = selected[index].stockIngressSourceId;
    item.pendingProcurementChoice = choice;
  });
  await registerSavedEquipmentExtras(selected);
  decisions.forEach(({ item, choice }, index) => {
    item.procurementChoice = choice;
    Object.assign(item, equipmentItemInventoryMetadata(selected[index]));
    delete item.pendingProcurementChoice;
  });
  syncActiveEquipmentEvent();
  return purchases;
}

async function saveCurrentEquipmentWindowWithExtraChoices(options = {}) {
  if (equipmentExtraEntryBusy) return false;
  if (!validateCurrentEquipmentWindowDraft()) return false;
  equipmentExtraEntryBusy = true;
  try {
    const purchases = await resolveEquipmentPendingExtraChoices();
    if (!purchases) return false;
    const saved = equipmentSharedWorkspace.enabled
      ? await saveEquipmentSharedWindow(options)
      : saveCurrentEquipmentWindow(options);
    if (saved) sendEquipmentPurchaseRequest(purchases);
    return saved;
  } catch (error) {
    const status = equipmentQuery("#equipmentSaveStatus");
    if (status) { status.textContent = error.message || "No se pudo guardar el ingreso en bodega."; status.classList?.add("is-error"); }
    return false;
  } finally {
    equipmentExtraEntryBusy = false;
  }
}

function appendEquipmentExtraItems(items) {
  if (!Array.isArray(items) || !items.length) return;
  const section = ensureManualMainSection();
  items.forEach((item) => {
    const existing = section.items.find((entry) => (entry.procurementChoice || "") === (item.procurementChoice || "") && (item.warehouseInventoryId
      ? entry.warehouseInventoryId === item.warehouseInventoryId
      : !entry.warehouseInventoryId && normalizeEquipmentKey(entry.inventoryCategory) === normalizeEquipmentKey(item.inventoryCategory)
        && equipmentInventoryCanonicalKey(entry.description) === equipmentInventoryCanonicalKey(item.description)));
    if (existing) {
      existing.quantity = (Number(existing.quantity) || 0) + item.quantity;
      if (item.inventoryIngressReceipts?.length) existing.inventoryIngressReceipts = [
        ...(existing.inventoryIngressReceipts || []), ...item.inventoryIngressReceipts
      ];
    }
    else section.items.push({ id: `manual-main-${Date.now()}-${equipmentManualMainCounter++}`, ...item });
  });
  markEquipmentSharedDirty();
  syncActiveEquipmentEvent();
}

function bindEquipmentExtraNameInput(input, itemId = "") {
  if (!input || !window.EquipmentNamePicker) return;
  const original = input.value;
  let committed = original;
  window.EquipmentNamePicker.attach(input, {
    getChoices: equipmentExtraNameChoices,
    onSelect: (choice) => {
      committed = choice.name;
      if (!itemId) return;
      const metadata = equipmentExtraChoiceMetadata(choice);
      updateEquipmentItem(itemId, "description", metadata.description);
      updateEquipmentItem(itemId, "inventoryCategory", metadata.inventoryCategory);
      if (metadata.warehouseInventoryId) updateEquipmentItem(itemId, "warehouseInventoryId", metadata.warehouseInventoryId);
      updateEquipmentRecognitionState(input);
      refreshEquipmentSummaryAndPreview();
    }
  });
  if (itemId) input.addEventListener("blur", () => {
    if (input.value !== committed) {
      committed = input.value;
      updateEquipmentItem(itemId, "description", committed);
      updateEquipmentRecognitionState(input);
      refreshEquipmentSummaryAndPreview();
    }
  });
}

function bindEquipmentExtraNamePickers() {
  ["#equipmentManualMainDescription", "#equipmentExtraDescription"].forEach((selector) => bindEquipmentExtraNameInput(equipmentQuery(selector)));
  equipmentQuery("#equipmentBulkExtrasRows")?.querySelectorAll("[data-equipment-bulk-description]").forEach((input) => bindEquipmentExtraNameInput(input));
}

function prepareEquipmentBulkExtras() {
  const count = Number(equipmentQuery("#equipmentBulkExtraCount")?.value);
  const status = equipmentQuery("#equipmentSaveStatus");
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    if (status) status.textContent = "Ingrese entre 1 y 100 filas de extras.";
    return;
  }
  const host = equipmentQuery("#equipmentBulkExtrasRows");
  if (!host) return;
  const previous = [...host.querySelectorAll(".equipment-bulk-extra-row")].map((row) => ({
    name: row.querySelector("[data-equipment-bulk-description]")?.value || "",
    id: row.querySelector("[data-equipment-bulk-description]")?.dataset.equipmentChoiceId || "",
    quantity: row.querySelector("[data-equipment-bulk-quantity]")?.value || "1"
  }));
  if (previous.slice(count).some((row) => row.name.trim())) {
    if (status) status.textContent = "Hay equipos escritos en las filas que intenta quitar. Vacíe esas filas antes de reducir el número.";
    return;
  }
  host.querySelectorAll("[data-equipment-bulk-description]").forEach(detachEquipmentExtraNamePicker);
  host.innerHTML = Array.from({ length: count }, (_, index) => {
    const row = previous[index] || { quantity: "1", name: "", id: "" };
    return `<div class="equipment-bulk-extra-row"><span>${index + 1}</span><label>Cantidad<input type="number" min="1" step="1" data-equipment-bulk-quantity="${index}" value="${escapeEquipmentHtml(row.quantity)}" /></label><label>Equipo extra<input type="text" autocomplete="off" placeholder="Escriba un equipo o seleccione una coincidencia" data-equipment-bulk-description="${index}" data-equipment-choice-id="${escapeEquipmentHtml(row.id)}" value="${escapeEquipmentHtml(row.name)}" /></label><button class="equipment-bulk-extra-remove" type="button" data-remove-equipment-bulk-row aria-label="Eliminar fila ${index + 1}">Eliminar</button></div>`;
  }).join("");
  equipmentQuery("#equipmentAddBulkExtrasButton")?.classList.remove("is-hidden");
  bindEquipmentExtraNamePickers();
  host.querySelectorAll("[data-remove-equipment-bulk-row]").forEach((button) => {
    button.addEventListener("click", () => removeEquipmentBulkExtraRow(button.closest(".equipment-bulk-extra-row")));
  });
}

function detachEquipmentExtraNamePicker(input) {
  if (input && window.EquipmentNamePicker) window.EquipmentNamePicker.attach(input, { getChoices: equipmentExtraNameChoices }).detach();
}

function renumberEquipmentBulkExtraRows(host) {
  const rows = [...(host?.querySelectorAll(".equipment-bulk-extra-row") || [])];
  rows.forEach((row, index) => {
    row.querySelector("span").textContent = index + 1;
    row.querySelector("[data-equipment-bulk-quantity]").dataset.equipmentBulkQuantity = String(index);
    row.querySelector("[data-equipment-bulk-description]").dataset.equipmentBulkDescription = String(index);
    row.querySelector("[data-remove-equipment-bulk-row]")?.setAttribute("aria-label", `Eliminar fila ${index + 1}`);
  });
  const countInput = equipmentQuery("#equipmentBulkExtraCount");
  if (countInput) countInput.value = String(rows.length);
  equipmentQuery("#equipmentAddBulkExtrasButton")?.classList.toggle("is-hidden", !rows.length);
}

function removeEquipmentBulkExtraRow(row) {
  if (!row || equipmentExtraEntryBusy) return;
  detachEquipmentExtraNamePicker(row.querySelector("[data-equipment-bulk-description]"));
  row.remove();
  renumberEquipmentBulkExtraRows(equipmentQuery("#equipmentBulkExtrasRows"));
}

async function addEquipmentBulkExtras() {
  const host = equipmentQuery("#equipmentBulkExtrasRows");
  const rows = [...(host?.querySelectorAll(".equipment-bulk-extra-row") || [])];
  if (!rows.length || rows.length > 100) return;
  await addEquipmentExtraBatch(rows.map((row, index) => ({
    quantityInput: row.querySelector("[data-equipment-bulk-quantity]"),
    descriptionInput: row.querySelector("[data-equipment-bulk-description]"),
    rowLabel: `Fila ${index + 1}: `
  })), (extras) => {
    host.querySelectorAll("[data-equipment-bulk-description]").forEach(detachEquipmentExtraNamePicker);
    host.innerHTML = "";
    renumberEquipmentBulkExtraRows(host);
    const status = equipmentQuery("#equipmentSaveStatus");
    if (status) status.textContent = `${extras.length} extras agregados. Sus cantidades se suman al equipo del resumen.`;
  });
}

function equipmentInventoryChoiceMap() {
  const choices = new Map();
  equipmentInventoryChoiceCategories().forEach((category) => {
    category.items.forEach((description) => {
      const key = equipmentInventoryCanonicalKey(description);
      if (key && !choices.has(key)) choices.set(key, { description, category: category.title });
    });
  });
  if (equipmentWarehouseInventoryState.loaded) {
    equipmentWarehouseInventoryState.records.forEach((record) => {
      equipmentWarehouseRecordLookupKeys(record.item, record.staticItem).forEach((key) => {
        if (!choices.has(key)) choices.set(key, { description: record.item.name, category: record.item.category });
      });
    });
  }
  return choices;
}

function equipmentRecognizedInventoryChoice(description) {
  const key = equipmentInventoryCanonicalKey(description);
  return Boolean(key && equipmentInventoryChoiceMap().has(key));
}

function equipmentCategoryMatchKey(value) {
  return normalizeEquipmentKey(value)
    .replace(/\b(equipo|para|de|del|la|las|los)\b/g, " ")
    .replace(/\b(consolas|pedestales|estructuras|herramientas|instrumentos|accesorios)\b/g, (word) => word.slice(0, -1))
    .replace(/\s+/g, " ")
    .trim();
}

function equipmentInventoryCategoriesForSection(section) {
  const categories = equipmentInventoryChoiceCategories();
  const sectionKeys = new Set((section?.items || [])
    .map((item) => equipmentInventoryIdentityForDescription(normalizeEquipmentItem(item).description, section?.title))
    .filter(Boolean));
  const titleParts = String(section?.title || "")
    .split("/")
    .map(equipmentCategoryMatchKey)
    .filter(Boolean);
  const matches = categories.filter((category) => {
    const categoryKey = equipmentCategoryMatchKey(category.title);
    const titleMatches = titleParts.some((titleKey) => titleKey === categoryKey || titleKey.includes(categoryKey) || categoryKey.includes(titleKey));
    const itemMatches = category.items.some((description) => sectionKeys.has(equipmentInventoryIdentityForDescription(description, category.title)));
    return titleMatches || itemMatches;
  });
  return matches.length ? matches : categories;
}

function equipmentInventoryOptionsHtml(categories, selectedDescription = "") {
  const selectedKey = equipmentInventoryIdentityForDescription(selectedDescription);
  return categories.map((category) => {
    const options = category.items.map((description) => {
      const selected = equipmentInventoryIdentityForDescription(description, category.title) === selectedKey ? " selected" : "";
      return `<option value="${escapeEquipmentHtml(description)}"${selected}>${escapeEquipmentHtml(description)}</option>`;
    }).join("");
    return `<optgroup label="${escapeEquipmentHtml(category.title)}">${options}</optgroup>`;
  }).join("");
}

function renderEquipmentInventoryNameOptions() {
  const datalist = equipmentQuery("#equipmentInventoryNameOptions");
  if (!datalist) return;
  datalist.innerHTML = equipmentInventoryChoiceCategories()
    .flatMap((category) => category.items)
    .map((description) => `<option value="${escapeEquipmentHtml(description)}"></option>`)
    .join("");
}

function cloneEquipmentCatalogItems(items = [], preserveLiteral = false) {
  return (Array.isArray(items) ? items : []).map((item, index) => {
    const normalized = normalizeEquipmentItem(item);
    return {
      id: normalized.id || `catalog-item-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
      quantity: Math.max(0, Number(normalized.quantity) || 0),
      description: preserveLiteral ? String(normalized.description || "") : String(normalized.description || "").trim(),
      ...equipmentItemInventoryMetadata(normalized),
      ...(Number.isInteger(normalized.sourceItemIndex) ? { sourceItemIndex: normalized.sourceItemIndex } : {}),
      ...(Array.isArray(item?.notes) ? { notes: [...item.notes] } : {}),
      ...(Array.isArray(item?.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(item.sourceCells)) } : {}),
      ...(!Array.isArray(item) && (item?.preserveCatalogMetadata || Object.keys(item || {}).some(key => !["id", "quantity", "description", "editable", "manual"].includes(key))) ? { preserveCatalogMetadata: true } : {})
    };
  });
}

function equipmentCatalogSerializedItem(item) {
  const quantity = Math.max(0, Number(item.quantity) || 0);
  if (!item.preserveCatalogMetadata) return [quantity, item.description];
  return { id: item.id, quantity, description: item.description, ...equipmentItemInventoryMetadata(item),
    ...(Number.isInteger(item.sourceItemIndex) ? { sourceItemIndex: item.sourceItemIndex } : {}),
    ...(Array.isArray(item.notes) ? { notes: [...item.notes] } : {}),
    ...(Array.isArray(item.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(item.sourceCells)) } : {}) };
}

function cloneEquipmentCatalogAudioOptions(audioOptions = {}, preserveLiteral = false) {
  return Object.fromEntries(Object.entries(audioOptions || {}).map(([key, option]) => [key, {
    ...option,
    label: String(option?.label || key),
    items: cloneEquipmentCatalogItems(option?.items, preserveLiteral).map(equipmentCatalogSerializedItem)
  }]));
}

function equipmentCatalogSlug(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 140);
}

function equipmentCatalogGroupId(group) {
  return equipmentCatalogSlug(group?.id || group?.label || "");
}

function equipmentCatalogGroupById(groupId) {
  const normalizedId = equipmentCatalogSlug(groupId);
  return equipmentServiceGroups.find((group) => equipmentCatalogGroupId(group) === normalizedId) || null;
}

function equipmentCatalogGroupForService(serviceId) {
  return equipmentServiceGroups.find((group) => Array.isArray(group.serviceIds) && group.serviceIds.includes(serviceId)) || null;
}

function uniqueEquipmentCatalogServiceId(name) {
  const baseId = equipmentCatalogSlug(name) || `servicio-${Date.now()}`;
  if (!equipmentServices[baseId]) return baseId;
  let suffix = 2;
  while (equipmentServices[`${baseId}-${suffix}`]) suffix += 1;
  return `${baseId}-${suffix}`;
}

function applyEquipmentCatalogServiceOverride(serviceId, override) {
  if (!override || typeof override !== "object") return false;
  const custom = override.custom === true;
  const targetGroup = custom ? equipmentCatalogGroupById(override.groupId) : equipmentCatalogGroupForService(serviceId);
  let service = Object.prototype.hasOwnProperty.call(equipmentServices, serviceId) ? equipmentServices[serviceId] : null;
  if (!service && custom && targetGroup) {
    service = {
      name: override.importSource?.authoritative ? String(override.name || "Nuevo servicio") : String(override.name || "Nuevo servicio").trim(),
      source: "Creado en Requerimiento de Equipo",
      mainSections: [],
      extras: [],
      custom: true,
      groupId: equipmentCatalogGroupId(targetGroup)
    };
    equipmentServices[serviceId] = service;
  }
  if (!service) return false;
  const preserveLiteral = Boolean(override.importSource?.authoritative || service.importSource?.authoritative);
  const overrideName = String(override.name || "");
  if (overrideName.trim()) service.name = preserveLiteral ? overrideName : overrideName.trim();
  if (Array.isArray(override.mainSections) && override.mainSections.length) {
    const sourceSections = new Map((service.mainSections || []).map((section) => [section.id, section]));
    service.mainSections = override.mainSections.map((section, index) => ({
      ...(section?.id ? { id: String(section.id) } : {}),
      ...(section?.audioVariant ? { audioVariant: true } : {}),
      title: String(section?.title || `Categoría ${index + 1}`),
      ...(Array.isArray(section?.notes) ? { notes: [...section.notes] } : {}),
      ...(Array.isArray(section?.rows) ? { rows: JSON.parse(JSON.stringify(section.rows)) } : {}),
      ...(Array.isArray(section?.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(section.sourceCells)) } : {}),
      ...((section?.importSource || override.importSource || sourceSections.get(section?.id)?.importSource || service.importSource)
        ? { importSource: { ...(section?.importSource || override.importSource || sourceSections.get(section?.id)?.importSource || service.importSource) } } : {}),
      items: cloneEquipmentCatalogItems(section?.items, preserveLiteral || section?.importSource?.authoritative || sourceSections.get(section?.id)?.importSource?.authoritative).map(equipmentCatalogSerializedItem)
    }));
  }
  if (override.importSource?.authoritative === true) {
    service.audioOptions = cloneEquipmentCatalogAudioOptions(override.audioOptions || {}, true);
    service.extras = Array.isArray(override.extras) ? JSON.parse(JSON.stringify(override.extras)) : [];
  } else if (override.audioOptions && typeof override.audioOptions === "object" && Object.keys(override.audioOptions).length) {
    service.audioOptions = {
      ...(service.audioOptions || {}),
      ...cloneEquipmentCatalogAudioOptions(override.audioOptions, preserveLiteral)
    };
  }
  if (custom && targetGroup) {
    equipmentServiceGroups.forEach((group) => {
      if (!Array.isArray(group.serviceIds)) group.serviceIds = [];
      group.serviceIds = group.serviceIds.filter((id) => id !== serviceId);
    });
    targetGroup.serviceIds.push(serviceId);
    service.custom = true;
    service.groupId = equipmentCatalogGroupId(targetGroup);
  }
  service.catalogUpdatedAt = override.updatedAt || "";
  if (override.importSource) service.importSource = { ...override.importSource };
  return true;
}

function applyEquipmentCatalogOverrides(payload) {
  if (payload?.baseCatalogVersion && equipmentCatalogBaseVersion && payload.baseCatalogVersion !== equipmentCatalogBaseVersion) return false;
  if (payload?.serviceRevisions && typeof payload.serviceRevisions === "object" && !Array.isArray(payload.serviceRevisions)) {
    equipmentCatalogEditorState.serviceRevisions = Object.fromEntries(Object.entries(payload.serviceRevisions)
      .filter(([, value]) => typeof value === "string" && value.trim()));
  }
  const services = payload?.services && typeof payload.services === "object" ? payload.services : {};
  let changed = false;
  const groups = Array.isArray(payload?.groups) ? payload.groups : Object.values(payload?.groups || {});
  groups.forEach((group) => {
    const id = equipmentCatalogGroupId(group);
    if (!id || !String(group?.label || "").trim()) return;
    if (!equipmentCatalogGroupById(id)) {
      equipmentServiceGroups.push({ id, label: String(group.label), serviceIds: [] });
      changed = true;
    }
  });
  const removed = new Set(payload?.removedServiceIds || []);
  if (payload?.baseCatalogVersion) {
    Object.entries(equipmentServices).forEach(([id, service]) => {
      if (service.importSource && (service.custom || !service.importSource.authoritative) && !services[id]) removed.add(id);
    });
  }
  removed.forEach((id) => {
    if (services[id]) return;
    delete equipmentServices[id];
    equipmentServiceGroups.forEach((group) => { group.serviceIds = (group.serviceIds || []).filter((value) => value !== id); });
    equipmentState.selectedServiceIds.delete(id);
    if (equipmentState.selectedServiceId === id) equipmentState.selectedServiceId = "";
    changed = true;
  });
  Object.entries(services).forEach(([serviceId, override]) => {
    changed = applyEquipmentCatalogServiceOverride(serviceId, override) || changed;
  });
  equipmentCatalogEditorState.loaded = true;
  return changed;
}

async function loadEquipmentCatalogOverrides(force = false) {
  if (equipmentCatalogEditorState.loadingPromise) return equipmentCatalogEditorState.loadingPromise;
  if (equipmentCatalogEditorState.loaded && !force) return null;
  const catalogUrl = `/api/cuadros-equipo/catalogo?baseVersion=${encodeURIComponent(equipmentCatalogBaseVersion)}`;
  equipmentCatalogEditorState.loadingPromise = fetch(catalogUrl, {
    credentials: "same-origin",
    cache: "no-store"
  })
    .then(async (response) => {
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "No se pudo cargar el catálogo editable.");
      const changed = applyEquipmentCatalogOverrides(payload);
      if (changed) populateNativeEquipmentServiceSelect();
      if (changed && !equipmentCatalogEditorState.open) renderEquipmentModule();
      return payload;
    })
    .catch(() => null)
    .finally(() => {
      equipmentCatalogEditorState.loadingPromise = null;
    });
  return equipmentCatalogEditorState.loadingPromise;
}

function equipmentCatalogDraftForService(serviceId) {
  const baseService = equipmentServices[serviceId];
  const resolvedService = equipmentServiceRequiresDjAudio(serviceId) ? baseService : serviceWithEquipmentAudioOption(serviceId);
  if (!baseService || !resolvedService) return null;
  const audioType = baseService.audioOptions?.[equipmentState.djAudioType]
    ? equipmentState.djAudioType
    : Object.keys(baseService.audioOptions || {})[0] || "";
  const serviceGroup = equipmentCatalogGroupForService(serviceId);
  return {
    mode: "edit",
    serviceId,
    ...(Object.prototype.hasOwnProperty.call(equipmentCatalogEditorState.serviceRevisions, serviceId)
      ? { expectedServiceRevision: equipmentCatalogEditorState.serviceRevisions[serviceId] } : {}),
    name: baseService.name,
    custom: baseService.custom === true,
    ...(baseService.importSource ? { importSource: { ...baseService.importSource } } : {}),
    groupId: baseService.groupId || equipmentCatalogGroupId(serviceGroup),
    audioType,
    sections: (resolvedService.mainSections || []).map((section, index) => {
      const baseSection = baseService.mainSections?.[index] || {};
      const persistentSectionId = baseSection.id || section.id || `custom-category-${Date.now()}-${index}`;
      return {
        editorId: `catalog-section-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
        sourceId: persistentSectionId,
        baseTitle: baseSection.title || section.title || "",
        audioVariant: Boolean(baseSection.audioVariant || section.audioVariant),
        title: String(section.title || `Categoría ${index + 1}`),
        ...(Array.isArray(section.notes) ? { notes: [...section.notes] } : {}),
        ...(Array.isArray(section.rows) ? { rows: JSON.parse(JSON.stringify(section.rows)) } : {}),
        ...(Array.isArray(section.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(section.sourceCells)) } : {}),
        ...((section.importSource || baseService.importSource) ? { importSource: { ...(section.importSource || baseService.importSource) } } : {}),
        items: cloneEquipmentCatalogItems(section.items, Boolean(section.importSource?.authoritative || baseService.importSource?.authoritative))
      };
    })
  };
}

function equipmentCatalogEditorValidation(draft = equipmentCatalogEditorState.draft) {
  if (!String(draft?.name || "").trim()) return { ok: false, message: "Escriba el nombre del tipo de servicio." };
  if (draft?.mode === "create" && !equipmentCatalogGroupById(draft.groupId)) {
    return { ok: false, message: "Seleccione la categoría donde se publicará el servicio." };
  }
  if (!draft?.sections?.length) return { ok: false, message: "Agregue al menos una categoría." };
  let equipmentCount = 0;
  for (const [sectionIndex, section] of draft.sections.entries()) {
    if (!String(section.title || "").trim()) {
      return { ok: false, message: `Escriba el nombre de la categoría ${sectionIndex + 1}.` };
    }
    for (const [itemIndex, item] of section.items.entries()) {
      equipmentCount += 1;
      const description = String(item.description || "").trim();
      if (!description) {
        return { ok: false, message: `Escriba el nombre del equipo ${itemIndex + 1} en ${section.title}.` };
      }
      if (!draft.importSource && !equipmentRecognizedInventoryChoice(description)) {
        return { ok: false, message: `No se reconoce "${description}" en ${section.title}. Seleccione el nombre exacto del inventario.` };
      }
      const quantity = Number(item.quantity);
      if (!["number", "string"].includes(typeof item.quantity) || !String(item.quantity).trim() || !Number.isFinite(quantity) || quantity < 0) {
        return { ok: false, message: `Corrija la cantidad de "${description}" en ${section.title}.` };
      }
    }
  }
  if (draft.mode === "create" && equipmentCount === 0) {
    return { ok: false, message: "Agregue al menos una línea de equipo al nuevo servicio." };
  }
  return { ok: true, message: "" };
}

function equipmentCatalogEditorPayload(draft = equipmentCatalogEditorState.draft) {
  const baseService = equipmentServices[draft.serviceId] || {};
  const preserveLiteral = Boolean(draft.importSource?.authoritative || baseService.importSource?.authoritative);
  const audioOptions = cloneEquipmentCatalogAudioOptions(baseService.audioOptions || {}, preserveLiteral);
  const mainSections = draft.sections.map((section) => {
    const preserveSectionLiteral = preserveLiteral || section.importSource?.authoritative;
    const items = section.items.map(item => equipmentCatalogSerializedItem({ ...item, description: preserveSectionLiteral ? String(item.description || "") : String(item.description || "").trim() }));
    if (section.audioVariant) {
      if (draft.audioType && audioOptions[draft.audioType]) audioOptions[draft.audioType].items = items;
      return {
        ...(section.sourceId ? { id: section.sourceId.replace(/-(qsc|t4|turbosound)$/i, "") } : {}),
        title: section.baseTitle || "Audio",
        audioVariant: true,
        items: []
      };
    }
    return {
      ...(section.sourceId ? { id: section.sourceId } : {}),
      title: preserveSectionLiteral ? String(section.title || "") : String(section.title || "").trim(),
      ...(Array.isArray(section.notes) ? { notes: [...section.notes] } : {}),
      ...(Array.isArray(section.rows) ? { rows: JSON.parse(JSON.stringify(section.rows)) } : {}),
      ...(Array.isArray(section.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(section.sourceCells)) } : {}),
      ...(section.importSource ? { importSource: { ...section.importSource } } : {}),
      items
    };
  });
  return {
    baseCatalogVersion: equipmentCatalogBaseVersion,
    serviceId: draft.mode === "create" ? uniqueEquipmentCatalogServiceId(draft.name) : draft.serviceId,
    ...(draft.mode !== "create" && typeof draft.expectedServiceRevision === "string" && draft.expectedServiceRevision.trim()
      ? { expectedServiceRevision: draft.expectedServiceRevision } : {}),
    name: preserveLiteral ? String(draft.name || "") : String(draft.name || "").trim(),
    mainSections,
    audioOptions,
    ...(draft.importSource ? { importSource: { ...draft.importSource } } : {}),
    ...(draft.mode === "create" || draft.custom ? {
      custom: true,
      groupId: equipmentCatalogSlug(draft.groupId)
    } : {}),
    ...(draft.mode === "create" ? { createOnly: true } : {})
  };
}

function equipmentCatalogEditorSectionMarkup(section) {
  const inventoryCategories = equipmentInventoryCategoriesForSection(section);
  const rows = section.items.map((item, itemIndex) => {
    const hasDescription = Boolean(String(item.description || "").trim());
    const recognized = !hasDescription || equipmentRecognizedInventoryChoice(item.description);
    return `
      <div class="equipment-catalog-item${recognized ? "" : " is-unrecognized"}">
        <label>Cantidad<input data-catalog-item-quantity="${escapeEquipmentHtml(section.editorId)}:${itemIndex}" type="number" min="0" step="1" value="${escapeEquipmentHtml(item.quantity)}" /></label>
        <label>Equipo<input class="${recognized ? "" : "is-unrecognized"}" data-catalog-item-description="${escapeEquipmentHtml(section.editorId)}:${itemIndex}" type="text" list="equipmentInventoryNameOptions" value="${escapeEquipmentHtml(item.description)}" aria-invalid="${recognized ? "false" : "true"}" />
          <span class="equipment-name-warning${recognized ? " is-hidden" : ""}">Nombre no reconocido por el inventario.</span>
        </label>
        <button type="button" data-catalog-remove-item="${escapeEquipmentHtml(section.editorId)}:${itemIndex}" aria-label="Eliminar equipo">X</button>
      </div>`;
  }).join("");
  return `
    <details class="equipment-catalog-category" open data-catalog-section="${escapeEquipmentHtml(section.editorId)}">
      <summary>${escapeEquipmentHtml(section.title || "Nueva categoría")}<span>${section.items.length} equipo(s)</span></summary>
      <div class="equipment-catalog-category-body">
        <label class="equipment-catalog-category-title">Nombre del subtítulo<input data-catalog-section-title="${escapeEquipmentHtml(section.editorId)}" type="text" value="${escapeEquipmentHtml(section.title)}" ${section.audioVariant ? "readonly" : ""} /></label>
        <div class="equipment-catalog-grid-heading" aria-hidden="true"><span>Cantidad</span><span>Equipo</span><span></span></div>
        <div class="equipment-catalog-items">${rows || '<p class="equipment-empty">Este subtítulo todavía no tiene equipo.</p>'}</div>
        <button class="equipment-catalog-add-row" type="button" data-catalog-add-blank-item="${escapeEquipmentHtml(section.editorId)}">+ Agregar fila</button>
        <div class="equipment-catalog-add-item">
          <label>Equipo del inventario<select data-catalog-choice="${escapeEquipmentHtml(section.editorId)}"><option value="">Seleccione el equipo</option>${equipmentInventoryOptionsHtml(inventoryCategories)}</select></label>
          <label>Cantidad<input data-catalog-choice-quantity="${escapeEquipmentHtml(section.editorId)}" type="number" min="0" step="1" value="1" /></label>
          <button type="button" data-catalog-add-item="${escapeEquipmentHtml(section.editorId)}">Agregar equipo</button>
          ${section.audioVariant ? "" : `<button class="equipment-catalog-delete-category" type="button" data-catalog-remove-section="${escapeEquipmentHtml(section.editorId)}">Eliminar subtítulo</button>`}
        </div>
      </div>
    </details>`;
}

function equipmentCatalogCreatorMetaMarkup(draft) {
  if (draft.mode !== "create") return { before: "", after: "" };
  const groupOptions = equipmentServiceGroups.map((group) => {
    const groupId = equipmentCatalogGroupId(group);
    const selected = groupId === draft.groupId ? " selected" : "";
    return `<option value="${escapeEquipmentHtml(groupId)}"${selected}>${escapeEquipmentHtml(group.label)}</option>`;
  }).join("");
  return {
    before: `
      <section class="equipment-catalog-creator-step">
        <span class="equipment-catalog-step-number">1</span>
        <label>Nombre del tipo de servicio
          <input data-catalog-service-name type="text" maxlength="240" autocomplete="off" value="${escapeEquipmentHtml(draft.name)}" placeholder="Ej. DJ COMPLETO CON PANTALLA" />
        </label>
      </section>
      <div class="equipment-catalog-creator-guide">
        <strong>2. Agregue los subtítulos del cuadro</strong>
        <span>3. Ingrese cada cantidad y seleccione el nombre exacto del equipo.</span>
      </div>`,
    after: `
      <section class="equipment-catalog-creator-step equipment-catalog-creator-destination">
        <span class="equipment-catalog-step-number">4</span>
        <label>¿En qué categoría desea publicar este servicio?
          <select data-catalog-service-group>
            <option value="">Seleccione una categoría</option>
            ${groupOptions}
          </select>
        </label>
      </section>`
  };
}

function renderEquipmentCatalogEditor() {
  const overlay = equipmentQuery("#equipmentCatalogEditor");
  const content = equipmentQuery("#equipmentCatalogEditorContent");
  if (!overlay || !content) return;
  overlay.classList.toggle("is-hidden", !equipmentCatalogEditorState.open);
  if (!equipmentCatalogEditorState.open || !equipmentCatalogEditorState.draft) return;
  const draft = equipmentCatalogEditorState.draft;
  const title = equipmentQuery("#equipmentCatalogEditorTitle");
  if (title) title.textContent = draft.mode === "create" ? "Generar Nuevo Cuadro de Servicio" : `Editar ${draft.name}`;
  const meta = equipmentCatalogCreatorMetaMarkup(draft);
  content.innerHTML = `${meta.before}${draft.sections.map(equipmentCatalogEditorSectionMarkup).join("")}${meta.after}`;
  const addCategoryButton = equipmentQuery("#equipmentCatalogAddCategoryButton");
  if (addCategoryButton) addCategoryButton.textContent = draft.mode === "create" ? "Agregar subtítulo" : "Agregar categoría";
  const saveButton = equipmentQuery("#equipmentCatalogSaveButton");
  if (saveButton) saveButton.textContent = draft.mode === "create" ? "Publicar servicio" : "Guardar permanentemente";
  bindEquipmentCatalogEditorInputs();
}

function equipmentCatalogDraftSection(sectionId) {
  return equipmentCatalogEditorState.draft?.sections?.find((section) => section.editorId === sectionId) || null;
}

function equipmentCatalogEditorReference(value) {
  const separatorIndex = String(value || "").lastIndexOf(":");
  if (separatorIndex < 0) return { section: null, itemIndex: -1 };
  const section = equipmentCatalogDraftSection(String(value).slice(0, separatorIndex));
  const itemIndex = Number(String(value).slice(separatorIndex + 1));
  return { section, itemIndex };
}

function equipmentCatalogChangeItemDescription(item, description) {
  if (equipmentPurchaseLinkDescriptionKey(item.description) !== equipmentPurchaseLinkDescriptionKey(description)) {
    for (const field of ["warehouseInventoryId", "inventoryCategory", "itemType", "procurementChoice", "procurementPreference", "inventoryIngressReceipts", "libraryExtraId"]) delete item[field];
  }
  item.description = description;
}

function bindEquipmentCatalogEditorInputs() {
  const content = equipmentQuery("#equipmentCatalogEditorContent");
  if (!content) return;
  content.querySelector("[data-catalog-service-name]")?.addEventListener("input", (event) => {
    if (equipmentCatalogEditorState.draft) equipmentCatalogEditorState.draft.name = event.currentTarget.value;
  });
  content.querySelector("[data-catalog-service-group]")?.addEventListener("change", (event) => {
    if (equipmentCatalogEditorState.draft) equipmentCatalogEditorState.draft.groupId = event.currentTarget.value;
  });
  content.querySelectorAll("[data-catalog-section-title]").forEach((input) => {
    input.addEventListener("input", () => {
      const section = equipmentCatalogDraftSection(input.dataset.catalogSectionTitle || "");
      if (section && !section.audioVariant) section.title = input.value;
    });
  });
  content.querySelectorAll("[data-catalog-item-quantity]").forEach((input) => {
    input.addEventListener("input", () => {
      const { section, itemIndex } = equipmentCatalogEditorReference(input.dataset.catalogItemQuantity);
      if (section?.items[itemIndex]) section.items[itemIndex].quantity = input.value;
      input.setAttribute("aria-invalid", String(!String(input.value).trim() || !Number.isFinite(Number(input.value)) || Number(input.value) < 0));
    });
  });
  content.querySelectorAll("[data-catalog-item-description]").forEach((input) => {
    input.addEventListener("input", () => {
      const { section, itemIndex } = equipmentCatalogEditorReference(input.dataset.catalogItemDescription);
      if (section?.items[itemIndex]) equipmentCatalogChangeItemDescription(section.items[itemIndex], input.value);
      const recognized = !String(input.value || "").trim() || equipmentRecognizedInventoryChoice(input.value);
      input.classList.toggle("is-unrecognized", !recognized);
      input.setAttribute("aria-invalid", String(!recognized));
      input.closest(".equipment-catalog-item")?.classList.toggle("is-unrecognized", !recognized);
      input.parentElement?.querySelector(".equipment-name-warning")?.classList.toggle("is-hidden", recognized);
    });
  });
  content.querySelectorAll("[data-catalog-remove-item]").forEach((button) => {
    button.addEventListener("click", () => {
      const { section, itemIndex } = equipmentCatalogEditorReference(button.dataset.catalogRemoveItem);
      if (section && itemIndex >= 0) section.items.splice(itemIndex, 1);
      renderEquipmentCatalogEditor();
    });
  });
  content.querySelectorAll("[data-catalog-add-blank-item]").forEach((button) => {
    button.addEventListener("click", () => {
      const section = equipmentCatalogDraftSection(button.dataset.catalogAddBlankItem || "");
      if (!section) return;
      section.items.push({ id: `catalog-item-${Date.now()}`, quantity: 0, description: "" });
      renderEquipmentCatalogEditor();
      const inputs = equipmentQuery("#equipmentCatalogEditorContent")?.querySelectorAll("[data-catalog-item-description]");
      inputs?.[inputs.length - 1]?.focus();
    });
  });
  content.querySelectorAll("[data-catalog-add-item]").forEach((button) => {
    button.addEventListener("click", () => {
      const sectionId = button.dataset.catalogAddItem || "";
      const section = equipmentCatalogDraftSection(sectionId);
      const choice = [...content.querySelectorAll("[data-catalog-choice]")]
        .find((select) => select.dataset.catalogChoice === sectionId);
      const quantityInput = [...content.querySelectorAll("[data-catalog-choice-quantity]")]
        .find((input) => input.dataset.catalogChoiceQuantity === sectionId);
      const description = String(choice?.value || "").trim();
      if (!section || !description) return;
      const quantity = Number(quantityInput?.value);
      if (!String(quantityInput?.value ?? "").trim() || !Number.isFinite(quantity) || quantity < 0) {
        const status = equipmentQuery("#equipmentCatalogEditorStatus");
        if (status) status.textContent = "Ingrese una cantidad válida mayor o igual a 0 antes de agregar el equipo.";
        quantityInput?.setAttribute("aria-invalid", "true");
        return;
      }
      const existing = section.items.find((item) => equipmentInventoryIdentityForDescription(item.description, section.title) === equipmentInventoryIdentityForDescription(description, section.title));
      if (existing) {
        if (!String(existing.quantity ?? "").trim() || !Number.isFinite(Number(existing.quantity)) || Number(existing.quantity) < 0) {
          const status = equipmentQuery("#equipmentCatalogEditorStatus");
          if (status) status.textContent = "Corrija la cantidad actual de ese equipo antes de sumar otra línea.";
          return;
        }
        existing.quantity = Number(existing.quantity) + quantity;
      }
      else section.items.push({ id: `catalog-item-${Date.now()}`, quantity, description });
      renderEquipmentCatalogEditor();
    });
  });
  content.querySelectorAll("[data-catalog-remove-section]").forEach((button) => {
    button.addEventListener("click", () => {
      const sectionId = button.dataset.catalogRemoveSection || "";
      equipmentCatalogEditorState.draft.sections = equipmentCatalogEditorState.draft.sections
        .filter((section) => section.editorId !== sectionId);
      renderEquipmentCatalogEditor();
    });
  });
}

async function openEquipmentCatalogEditor() {
  const status = equipmentQuery("#equipmentSaveStatus");
  const serviceIds = selectedEquipmentServiceIds();
  if (serviceIds.length !== 1) {
    if (status) status.textContent = "Seleccione exactamente un tipo de servicio para editar su cuadro permanente.";
    return;
  }
  const currentCatalog = await loadEquipmentCatalogOverrides(true);
  if (!currentCatalog?.serviceRevisions || !Object.prototype.hasOwnProperty.call(currentCatalog.serviceRevisions, serviceIds[0])) {
    if (status) status.textContent = "No se pudo comprobar la versión actual del servicio. Actualice la página y vuelva a abrir el editor; no se modificó la plantilla.";
    return;
  }
  const draft = equipmentCatalogDraftForService(serviceIds[0]);
  if (!draft) {
    if (status) status.textContent = "No se pudo abrir la plantilla del servicio seleccionado.";
    return;
  }
  equipmentCatalogEditorState.open = true;
  equipmentCatalogEditorState.mode = "edit";
  equipmentCatalogEditorState.serviceId = serviceIds[0];
  equipmentCatalogEditorState.audioType = draft.audioType;
  equipmentCatalogEditorState.draft = draft;
  const editorStatus = equipmentQuery("#equipmentCatalogEditorStatus");
  if (editorStatus) editorStatus.textContent = "";
  renderEquipmentCatalogEditor();
}

async function openEquipmentCatalogCreator() {
  await loadEquipmentCatalogOverrides(true);
  const now = Date.now();
  equipmentCatalogEditorState.open = true;
  equipmentCatalogEditorState.mode = "create";
  equipmentCatalogEditorState.serviceId = "";
  equipmentCatalogEditorState.audioType = "";
  equipmentCatalogEditorState.draft = {
    mode: "create",
    serviceId: "",
    name: "",
    custom: true,
    groupId: "",
    audioType: "",
    sections: [{
      editorId: `catalog-section-${now}`,
      sourceId: `custom-category-${now}`,
      baseTitle: "",
      audioVariant: false,
      title: "SUBTÍTULO 1",
      items: [{ id: `catalog-item-${now}`, quantity: 0, description: "" }]
    }]
  };
  const editorStatus = equipmentQuery("#equipmentCatalogEditorStatus");
  if (editorStatus) editorStatus.textContent = "";
  renderEquipmentCatalogEditor();
  window.requestAnimationFrame(() => equipmentQuery("[data-catalog-service-name]")?.focus());
}

function closeEquipmentCatalogEditor() {
  if (equipmentCatalogEditorState.saving) return;
  equipmentCatalogEditorState.open = false;
  equipmentCatalogEditorState.mode = "edit";
  equipmentCatalogEditorState.serviceId = "";
  equipmentCatalogEditorState.audioType = "";
  equipmentCatalogEditorState.draft = null;
  renderEquipmentCatalogEditor();
}

function addEquipmentCatalogCategory() {
  const draft = equipmentCatalogEditorState.draft;
  if (!draft) return;
  const sectionNumber = draft.sections.length + 1;
  const now = Date.now();
  draft.sections.push({
    editorId: `catalog-section-${now}-${Math.random().toString(36).slice(2, 7)}`,
    sourceId: `custom-category-${now}-${Math.random().toString(36).slice(2, 7)}`,
    baseTitle: "",
    audioVariant: false,
    title: draft.mode === "create" ? `SUBTÍTULO ${sectionNumber}` : "NUEVA CATEGORÍA",
    items: draft.mode === "create"
      ? [{ id: `catalog-item-${now}`, quantity: 0, description: "" }]
      : []
  });
  renderEquipmentCatalogEditor();
}

async function saveEquipmentCatalogEditor() {
  const editorStatus = equipmentQuery("#equipmentCatalogEditorStatus");
  const saveButton = equipmentQuery("#equipmentCatalogSaveButton");
  const validation = equipmentCatalogEditorValidation();
  if (!validation.ok) {
    if (editorStatus) editorStatus.textContent = validation.message;
    return;
  }
  if (equipmentCatalogEditorState.saving) return;
  const draftAtConfirmation = equipmentCatalogEditorState.draft;
  if (!(await requestEquipmentCatalogPermanentConfirmation())) return;
  if (equipmentCatalogEditorState.saving || !equipmentCatalogEditorState.draft || equipmentCatalogEditorState.draft !== draftAtConfirmation) return;
  const confirmedValidation = equipmentCatalogEditorValidation();
  if (!confirmedValidation.ok) {
    if (editorStatus) editorStatus.textContent = confirmedValidation.message;
    return;
  }
  equipmentCatalogEditorState.saving = true;
  if (saveButton) saveButton.disabled = true;
  const creatingService = equipmentCatalogEditorState.draft?.mode === "create";
  if (editorStatus) editorStatus.textContent = creatingService ? "Publicando nuevo servicio..." : "Guardando plantilla...";
  try {
    const payload = equipmentCatalogEditorPayload();
    const preservedWindow = selectedEquipmentEvent();
    const preservedSections = preservedWindow ? cloneEquipmentSnapshotSections(selectedEquipmentSections()) : null;
    const response = await fetch("/api/cuadros-equipo/catalogo", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "No se pudo guardar la plantilla.");
    if (!data.serviceId || !data.service || typeof data.service !== "object") throw new Error("El servidor no confirmó la plantilla guardada. El borrador se conserva para comprobarlo antes de continuar.");
    if (data.serviceRevisions && typeof data.serviceRevisions === "object" && !Array.isArray(data.serviceRevisions)) {
      equipmentCatalogEditorState.serviceRevisions = Object.fromEntries(Object.entries(data.serviceRevisions)
        .filter(([, value]) => typeof value === "string" && value.trim()));
    } else if (typeof data.serviceRevision === "string" && data.serviceRevision.trim()) {
      equipmentCatalogEditorState.serviceRevisions = { ...equipmentCatalogEditorState.serviceRevisions, [data.serviceId]: data.serviceRevision };
    }
    applyEquipmentCatalogServiceOverride(data.serviceId, data.service);
    populateNativeEquipmentServiceSelect();
    if (creatingService) setEquipmentServiceSelection([data.serviceId], { clearExtras: true });
    if (preservedWindow) {
      preservedWindow.sections = preservedSections;
      preservedWindow.snapshotLocked = true;
      restoreEquipmentEventSnapshot(preservedWindow);
    }
    equipmentCatalogEditorState.saving = false;
    closeEquipmentCatalogEditor();
    renderEquipmentModule();
    const status = equipmentQuery("#equipmentSaveStatus");
    if (status) {
      status.textContent = creatingService
        ? `Servicio publicado en ${equipmentCatalogGroupById(payload.groupId)?.label || "Tipo de Servicio"}: ${payload.name}.`
        : `Plantilla permanente actualizada: ${payload.name}.`;
    }
  } catch (error) {
    if (editorStatus) editorStatus.textContent = error.message || "No se pudo guardar la plantilla.";
  } finally {
    equipmentCatalogEditorState.saving = false;
    if (saveButton) saveButton.disabled = false;
  }
}

async function initEquipmentCatalogSync() {
  const requirementPage = equipmentQuery("#requerimientoEquipoPage");
  await waitForEquipmentAuthenticatedApp();
  if (!equipmentHasModuleAccess()) return;
  await loadEquipmentCatalogOverrides();
  if (requirementPage && typeof MutationObserver === "function") {
    const observer = new MutationObserver(() => {
      if (requirementPage.classList.contains("is-active") && !equipmentCatalogEditorState.open) {
        loadEquipmentCatalogOverrides(true);
      }
    });
    observer.observe(requirementPage, { attributes: true, attributeFilter: ["class"] });
  }
  window.addEventListener("focus", () => {
    if ((!requirementPage || requirementPage.classList.contains("is-active")) && !equipmentCatalogEditorState.open) {
      loadEquipmentCatalogOverrides(true);
    }
  });
}

function equipmentWarehouseInventoryRecordFor(row) {
  if (row?.procurementChoice) return null;
  if (row?.inventorySourceItem?.warehouseRecord) {
    const previous = row.inventorySourceItem.warehouseRecord;
    if (equipmentWarehouseInventoryState.loaded) {
      const id = String(previous.id || previous.item?.id || "");
      return id ? equipmentWarehouseInventoryState.recordsById.get(id) || null
        : equipmentWarehouseInventoryState.records.includes(previous) ? previous : null;
    }
    return equipmentUsesServerWarehouseInventory() ? null : previous;
  }
  const description = row?.description || row?.inventorySourceItem?.description || "";
  const item = {description, warehouseInventoryId: row?.warehouseInventoryId || row?.inventorySourceItem?.warehouseInventoryId,
    inventoryIdentityConfirmed: row?.inventoryIdentityConfirmed};
  return equipmentWarehouseRecordsForItem(item)[0] || null;
}

function equipmentInventoryAvailableValueFor(row) {
  if (row?.sharedPlanning && equipmentKnownPlanningNumber(row.sharedPlanning.capacity)) return Number(row.sharedPlanning.capacity);
  if (row?.procurementChoice) return 0;
  const record = equipmentWarehouseInventoryRecordFor(row);
  if (record) return record.available;
  return equipmentInventoryNumber(inventoryValueFor(row));
}

function equipmentKnownPlanningNumber(value) {
  return value !== null && value !== undefined && String(value).trim() !== "" && Number.isFinite(Number(value));
}

function equipmentSharedPlanningPending(plan) {
  return !!plan && (plan.pending || plan.hardBlocked || plan.procurementBlocked || plan.pendingPlan
    || plan.pendingLogistics || plan.pendingIdentification || plan.pendingClassification
    || !equipmentKnownPlanningNumber(plan.required) || !equipmentKnownPlanningNumber(equipmentPlanningShortage(plan)));
}

function equipmentPlanningShortage(plan) {
  return plan && Object.hasOwn(plan, "shortage") ? plan.shortage : plan?.missing;
}

function equipmentSharedPlanningPendingReasons(plan) {
  const message = value => typeof value === "string" ? value.trim()
    : typeof value?.message === "string" ? value.message.trim() : "";
  const supplied = (Array.isArray(plan.reasons) ? plan.reasons : []).map(message).filter(Boolean);
  if (supplied.length) return [...new Set(supplied)];
  const reason = message(plan.reason);
  if (reason) return [reason];
  const reasons = [];
  if (plan.pendingClassification) {
    const warnings = (Array.isArray(plan.classificationWarnings) ? plan.classificationWarnings : []).map(message).filter(Boolean);
    reasons.push(...(warnings.length ? warnings : ["Revise en Contabilidad si este artículo es equipo reutilizable o consumible."]));
  }
  if (plan.pendingIdentification) reasons.push("Vincule esta referencia con el inventario vigente de Contabilidad o elija renta o compra para ella.");
  if (plan.procurementChoice === "save") reasons.push("El ingreso a Contabilidad de Equipo sigue pendiente; registre la compra para incorporarla al inventario.");
  if (plan.planning?.physicalConflict) reasons.push("Hay un conflicto entre las salidas o trasiegos registrados y las existencias. Revise los movimientos de este equipo en Contabilidad.");
  if (plan.pendingLogistics) reasons.push("Hay fechas u horarios incompletos o inconsistentes en los eventos que usan este equipo. Revise los datos de esos eventos.");
  return [...new Set(reasons.length ? reasons : ["Todavía no hay un cálculo de disponibilidad validado para esta referencia. Actualice el plan antes de emitir renta o compra."])];
}

function equipmentInventoryAutomaticObservationFor(row) {
  if (row?.sharedPlanning) {
    const plan = row.sharedPlanning;
    if (equipmentSharedPlanningPending(plan)) return `Disponibilidad pendiente: ${equipmentSharedPlanningPendingReasons(plan).join(" ")}`;
    const missing = Math.max(0, Number(equipmentPlanningShortage(plan)) || 0);
    const purchase = equipmentRowIsConsumable(row) || plan.itemType === "consumible" || equipmentProcurementActionFor(row) === "COMPRA";
    return missing ? `${purchase ? "COMPRA" : "RENTA"}: faltan ${missing} para cubrir los requerimientos de los eventos.`
      : plan.action === "TRASIEGO" ? "Cobertura mediante un trasiego confirmado en la agenda." : "Disponibilidad comprobada con Contabilidad y las reservas de la agenda.";
  }
  return equipmentWarehouseInventoryRecordFor(row)?.automaticObservation || "";
}

function equipmentInventoryCombinedObservationFor(row) {
  const automatic = equipmentInventoryAutomaticObservationFor(row);
  const manual = String(equipmentState.observations.get(row?.key) || "").trim();
  return [automatic, manual].filter(Boolean).join(" · ");
}

function defaultInventoryValueFor(row) {
  if (equipmentDefaultInventory.has(row?.key)) return equipmentDefaultInventory.get(row.key);
  const lookupKeys = [
    row?.key,
    equipmentInventoryLookupKey(row?.key),
    equipmentInventoryLookupKey(row?.description)
  ].filter(Boolean);
  for (const key of lookupKeys) {
    if (equipmentDefaultInventoryLookup.has(key)) return equipmentDefaultInventoryLookup.get(key);
  }
  for (const key of lookupKeys) {
    const aliasKey = equipmentInventoryAliases[key];
    if (!aliasKey) continue;
    const cleanAliasKey = equipmentInventoryLookupKey(aliasKey);
    if (equipmentDefaultInventoryLookup.has(aliasKey)) return equipmentDefaultInventoryLookup.get(aliasKey);
    if (equipmentDefaultInventoryLookup.has(cleanAliasKey)) return equipmentDefaultInventoryLookup.get(cleanAliasKey);
  }
  return 0;
}

function inventoryValueFor(row) {
  if (row?.procurementChoice) return 0;
  const warehouseRecord = equipmentWarehouseInventoryRecordFor(row);
  if (warehouseRecord) return warehouseRecord.available;
  if (equipmentWarehouseInventoryState.loaded) return 0;
  if (equipmentUsesServerWarehouseInventory()) return "";
  if (equipmentState.inventory.has(row.key)) return equipmentState.inventory.get(row.key);
  return defaultInventoryValueFor(row);
}

function equipmentUsesServerWarehouseInventory() {
  return /^https?:$/.test(window.location?.protocol || "");
}

function equipmentSharedTransferUnavailableReason() {
  const shared = equipmentSharedWorkspace;
  const state = shared.state;
  if (shared.dirty || shared.saving) return "Guarde los cambios de la ventana antes de generar el reporte de trasiego.";
  if (!state?.loaded || state.stale || state.refreshing || Number(state.pending) > 0 || !state.plan
      || !Array.isArray(state.plan.transfers) || !Array.isArray(state.transfers)
      || (state.plan.revision !== undefined && state.revision !== state.plan.revision)) {
    return "Actualice la agenda para verificar las rutas de trasiego y sus cantidades.";
  }
  if (!equipmentWarehouseInventoryState.loaded) return "Espere a que cargue el inventario de Contabilidad de Equipo para identificar el equipo del trasiego.";
  const planInventoryAt = Date.parse(state.plan.inventorySavedAt || "");
  if (Number.isFinite(planInventoryAt) && equipmentWarehouseInventoryState.freshness > planInventoryAt) {
    return "El inventario cambió. Actualice la agenda antes de generar el reporte de trasiego.";
  }
  return "";
}

function equipmentSharedTransferSignature(transfer) {
  return JSON.stringify([transfer?.fromEventId, transfer?.toEventId, Number(transfer?.travelMinutes), Number(transfer?.handlingMinutes),
    (transfer?.items || []).map(item => [String(item.warehouseInventoryId || ""), Number(item.quantity)])]);
}

function equipmentSharedTransferIntersects(event, range) {
  if (window.EquipmentWorkspace?.intersects) return window.EquipmentWorkspace.intersects(event, range);
  if (!range?.from || !range?.to) return true;
  const from = String(event.setupAt || event.startAt || event.date || "").slice(0, 10);
  const to = String(event.equipmentInAt || event.endAt || event.date || from).slice(0, 10);
  return !from || (from <= range.to && to >= range.from);
}

function equipmentSharedTransferMillis(value) {
  const literal = String(value || "");
  return Date.parse(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(literal) ? `${literal}-06:00` : literal);
}

function equipmentSharedTransferPlanData() {
  const state = equipmentSharedWorkspace.state;
  const allEvents = Array.isArray(state?.events) ? state.events.filter(event => event && event.status !== "cancelled") : [];
  const byId = new Map(allEvents.map(event => [event.id, event]));
  const shown = new Map(allEvents.filter(event => equipmentSharedTransferIntersects(event, state?.range)).map(event => [event.id, event]));
  const unavailableReason = equipmentSharedTransferUnavailableReason();
  const routes = [], configuredRoutes = [], excludedTransferIds = [];
  if (!unavailableReason) {
    const invalid = new Set((state.plan.invalidTransfers || []).map(transfer => transfer.id));
    const verified = new Map(state.plan.transfers.map(transfer => [transfer.id, transfer]));
    const seen = new Set();
    for (const transfer of state.transfers) {
      if (!transfer || transfer.status !== "confirmed" || seen.has(transfer.id) || invalid.has(transfer.id)) continue;
      seen.add(transfer.id);
      const checked = verified.get(transfer.id);
      const from = byId.get(transfer.fromEventId), to = byId.get(transfer.toEventId);
      if (!checked || checked.status !== "confirmed" || equipmentSharedTransferSignature(checked) !== equipmentSharedTransferSignature(transfer) || !from || !to || from.id === to.id) {
        excludedTransferIds.push(transfer.id); continue;
      }
      if (!equipmentSharedTransferIntersects(from, state.range) && !equipmentSharedTransferIntersects(to, state.range)) continue;
      const departure = equipmentSharedTransferMillis(from.endAt || from.equipmentInAt);
      const setup = equipmentSharedTransferMillis(to.setupAt || to.equipmentOutAt);
      const travelMinutes = Number(transfer.travelMinutes), handlingMinutes = Number(transfer.handlingMinutes);
      if (![departure, setup, travelMinutes, handlingMinutes].every(Number.isFinite) || travelMinutes < 0 || handlingMinutes < 0
          || departure + (travelMinutes + handlingMinutes) * 60000 > setup || !Array.isArray(transfer.items) || !transfer.items.length) {
        excludedTransferIds.push(transfer.id); continue;
      }
      const seenItems = new Set();
      const items = transfer.items.map(line => {
        const id = String(line.warehouseInventoryId || "");
        const record = equipmentWarehouseInventoryState.recordsById.get(id);
        const quantity = Number(line.quantity);
        if (!record || record.item?.archived || record.consumable || record.item?.itemType === "consumible"
            || !Number.isFinite(quantity) || quantity <= 0 || seenItems.has(id)) return null;
        seenItems.add(id);
        return { identity: `inventario-bodega-${id}`, warehouseInventoryId: id, quantity, availableQuantity: quantity,
          description: String(record.item.name), categoryTitle: String(record.item.category || "Equipo sin categoria"),
          inventoryCategory: String(record.item.category || "Equipo sin categoria"), itemType: "equipo" };
      });
      if (items.some(item => !item)) { excludedTransferIds.push(transfer.id); continue; }
      const routeIndex = configuredRoutes.length;
      const route = { id: transfer.id, eventIds: [from.id, to.id], shared: true, confirmed: true,
        legSelections: { [equipmentTransferLegKey(from.id, to.id)]: items.map(item => ({ identity: item.identity, quantity: item.quantity })) },
        travelMinutes, handlingMinutes };
      shown.set(from.id, from); shown.set(to.id, to);
      configuredRoutes.push({ route, events: [from, to], index: routeIndex });
      routes.push({ route, routeIndex, legIndex: 0, from, to, dateKey: equipmentEventOperationalDateKey(to),
        configured: true, shared: true, confirmed: true, items, candidates: items,
        timing: { timingKnown: true, rentApplies: false, overlaps: false, rawGapMinutes: (setup - departure) / 60000,
          travelMinutes, handlingMinutes, departureAt: from.endAt || from.equipmentInAt } });
    }
  }
  const events = sortEquipmentEventsByDate([...shown.values()]);
  const groups = equipmentEventsByOperationalDate(events);
  return { shared: true, events, groups, routes, configuredRoutes, comparisonRows: [], unavailableReason, excludedTransferIds,
    missingDateEvents: events.filter(event => !Number.isFinite(equipmentSharedTransferMillis(event.setupAt || event.equipmentOutAt)) || !Number.isFinite(equipmentSharedTransferMillis(event.equipmentInAt))),
    hasDifferentDates: groups.size > 1 };
}

function equipmentTransferPlanData() {
  if (equipmentSharedWorkspace.enabled) return equipmentSharedTransferPlanData();
  // This also initializes automatic routes when the PDF/editor is requested first.
  const comparisonRows = equipmentTransferComparisonRows();
  const events = sortEquipmentEventsByDate(equipmentState.events);
  const groups = equipmentEventsByOperationalDate(events);
  const missingDateEvents = events.filter((event) => {
    const usage = equipmentEventUsageWindow(event);
    return !Number.isFinite(usage.startMs) || !Number.isFinite(usage.endMs);
  });
  const routes = [];
  const configuredRoutes = equipmentState.summaryTransferEnabled
    ? equipmentSummaryTransferRoutesWithEvents(events, true)
    : [];
  if (configuredRoutes.length) {
    configuredRoutes.forEach(({ route, events: routeEvents, index: routeIndex }) => {
      for (let index = 0; index < routeEvents.length - 1; index += 1) {
        routes.push({
          route,
          routeIndex,
          legIndex: index,
          dateKey: equipmentEventOperationalDateKey(routeEvents[index + 1]),
          from: routeEvents[index],
          to: routeEvents[index + 1],
          configured: true
        });
      }
    });
  }
  const effectiveRoutes = equipmentEffectiveTransferRoutes(configuredRoutes, comparisonRows);
  const detailedRoutes = routes.map((entry) => {
    const route = { ...entry, route: effectiveRoutes.find((item) => item.route.id === entry.route.id)?.route || entry.route };
    const candidates = equipmentTransferredItemsBetweenEvents(route.from, route.to, comparisonRows);
    return {
      ...route,
      candidates,
      items: equipmentSelectedTransferredItemsBetweenEvents(route.route, route.from, route.to, candidates),
      timing: equipmentLogisticsPairAnalysis(route.from, route.to)
    };
  });
  return {
    events,
    groups,
    routes: detailedRoutes,
    configuredRoutes,
    missingDateEvents,
    hasDifferentDates: groups.size > 1,
    comparisonRows
  };
}

function equipmentTransferItemCount(items = []) {
  return items.reduce((total, item) => total + (Number(item.quantity) || 0), 0);
}

function equipmentTransferItemsTable(items = [], destination = null) {
  const destinationLabel = destination?.place || "Lugar por definir";
  const itemRows = items
    .map((item) => `
      <tr>
        <td>${escapeEquipmentHtml(item.quantity)}</td>
        <td>${escapeEquipmentHtml(item.description)}</td>
        <td>${escapeEquipmentHtml(destinationLabel)}</td>
        <td>${escapeEquipmentHtml(item.categoryTitle)}</td>
      </tr>`)
    .join("");
  if (!itemRows) return '<p class="equipment-empty">No hay equipo idéntico requerido en ambos eventos.</p>';
  return `
    <table class="equipment-transfer-items-table">
      <colgroup><col class="equipment-transfer-quantity-column" /><col /><col class="equipment-transfer-destination-column" /><col class="equipment-transfer-category-column" /></colgroup>
      <thead><tr><th>Cantidad</th><th>Equipo</th><th>Destino</th><th>Categoría</th></tr></thead>
      <tbody>${itemRows}</tbody>
    </table>`;
}

function equipmentConfiguredTransferRoutesWithItems(plan = equipmentTransferPlanData()) {
  return plan.routes.filter((route) => route.configured && route.items.length);
}

function equipmentTransferDestinationSentence(route) {
  return `Destino: ${route.to?.place || "Lugar por definir"} · Evento: ${route.to?.name || "Por definir"} · Montaje: ${equipmentEventSetupDateTimeLabel(route.to)}`;
}

function equipmentTransferDepartureSentence(entry) {
  const from = entry.from || {};
  return entry.shared || entry.route?.shared
    ? `Salida directa desde ${from.place || "Lugar por definir"} al finalizar el evento ${String(from.endAt || from.equipmentInAt || "Por definir").replace("T", " · ")}. Transporte: ${Number(entry.route?.travelMinutes) || 0} min. Desmontaje y preparación: ${Number(entry.route?.handlingMinutes) || 0} min.`
    : `Salida desde ${from.place || "Lugar por definir"} después del ingreso ${equipmentEventReturnDateTime(from)}.`;
}

function renderEquipmentTransferPdf(plan = equipmentTransferPlanData()) {
  const host = equipmentQuery("#equipmentTransferPdfRoutes");
  const saveButton = equipmentQuery("#equipmentSaveTransferPdfButton");
  const routes = equipmentConfiguredTransferRoutesWithItems(plan);
  if (saveButton) {
    saveButton.disabled = !routes.length;
    saveButton.title = routes.length
      ? "Guardar como PDF el equipo de todos los trasiegos configurados"
      : "Seleccione equipo en al menos un tramo para generar el PDF";
  }
  if (!host) return;
  if (!routes.length) {
    host.innerHTML = '<p class="equipment-empty">Configure un tramo y seleccione el equipo que se trasladará para generar este PDF.</p>';
    return;
  }
  host.innerHTML = routes.map(({ route, shared, routeIndex, legIndex, from, to, items }) => `
    <section class="equipment-transfer-pdf-route">
      <div class="equipment-transfer-pdf-route-heading">
        <div>
          <span>${escapeEquipmentHtml(`Trasiego ${routeIndex + 1} · tramo ${legIndex + 1}`)}</span>
          <h3>${escapeEquipmentHtml(`${from.place || "Lugar por definir"} hacia ${to.place || "Lugar por definir"}`)}</h3>
        </div>
        <strong>${escapeEquipmentHtml(`${items.length} tipos · ${equipmentTransferItemCount(items)} unidades`)}</strong>
      </div>
      <div class="equipment-transfer-pdf-meta">
        <div><span>Origen</span><strong>${escapeEquipmentHtml(from.place || "Lugar por definir")}</strong><small>Evento: ${escapeEquipmentHtml(from.name || "Por definir")}</small></div>
        <div><span>Destino</span><strong>${escapeEquipmentHtml(to.place || "Lugar por definir")}</strong><small>Evento: ${escapeEquipmentHtml(to.name || "Por definir")}</small></div>
        <div><span>Montaje en destino</span><strong>${escapeEquipmentHtml(equipmentEventSetupDateTimeLabel(to))}</strong><small>Fecha del evento: ${escapeEquipmentHtml(equipmentEventDateLabel(to))}</small></div>
      </div>
      ${equipmentTransferItemsTable(items, to)}
      <p class="equipment-transfer-route-note">${escapeEquipmentHtml(`${equipmentTransferDepartureSentence({ route, shared, from })} ${equipmentTransferDestinationSentence({ to })}`)}</p>
    </section>`).join("");
}

function renderEquipmentPdfTransferDestinations(plan = equipmentTransferPlanData()) {
  const host = equipmentQuery("#equipmentPdfTransferDestinations");
  if (!host) return;
  const selectedEventId = equipmentState.selectedEventId;
  const routes = plan.routes.filter((route) => route.configured && route.items.length && route.from?.id === selectedEventId);
  host.classList.toggle("is-hidden", !routes.length);
  if (!routes.length) {
    host.innerHTML = "";
    return;
  }
  host.innerHTML = `
    <strong class="equipment-pdf-transfer-title">Destino del equipo trasegado</strong>
    <div class="equipment-pdf-transfer-grid">
      ${routes.map(({ routeIndex, legIndex, to, items }) => `
        <div>
          <span>${escapeEquipmentHtml(`Trasiego ${routeIndex + 1} · tramo ${legIndex + 1}`)}</span>
          <strong>${escapeEquipmentHtml(to.place || "Lugar por definir")}</strong>
          <small>Evento: ${escapeEquipmentHtml(to.name || "Por definir")}</small>
          <small>Montaje: ${escapeEquipmentHtml(equipmentEventSetupDateTimeLabel(to))}</small>
          <small>${escapeEquipmentHtml(`${items.length} tipos · ${equipmentTransferItemCount(items)} unidades`)}</small>
        </div>`).join("")}
    </div>`;
}

function renderEquipmentTransferPanel() {
  const host = equipmentQuery("#equipmentTransferPlan");
  if (!host) return;
  const plan = equipmentTransferPlanData();
  renderEquipmentTransferPdf(plan);
  if (plan.events.length < 2) {
    host.innerHTML = `<p class="equipment-empty">Agregue al menos dos ventanas para calcular el trasego de equipo.</p>`;
    return;
  }

  const messages = [];
  if (plan.shared) messages.push(plan.unavailableReason || "Rutas confirmadas en la agenda compartida. Para agregar o cancelar un trasiego, use las recomendaciones del Resumen de Equipo.");
  if (plan.configuredRoutes.length) {
    messages.push(`${plan.configuredRoutes.length} trasiego(s) configurado(s). Cada ruta puede continuar por varios eventos.`);
  } else if (plan.hasDifferentDates) {
    messages.push("Configure una ruta. El equipo compatible se marca automáticamente; desmarque lo que no se trasladará.");
  }
  if (plan.missingDateEvents.length) {
    messages.push("Hay ventanas sin fecha operativa; complete fecha de montaje e ingreso para evaluar el trasiego.");
  }
  if (!plan.routes.length) {
    messages.push("No hay tramos configurados. Use Trasegar Equipo en el resumen para elegir origen, destino y equipo.");
  }

  const messageHtml = messages
    .map((message) => `<p class="equipment-transfer-note">${escapeEquipmentHtml(message)}</p>`)
    .join("");
  const routeHtml = plan.routes
    .map(({ route, routeIndex, legIndex, dateKey, from, to, configured, items }) => {
      const itemCount = equipmentTransferItemCount(items);
      return `
        <article class="equipment-transfer-card">
          <div class="equipment-transfer-location">
            <span>${escapeEquipmentHtml(configured ? `Trasiego ${routeIndex + 1} · tramo ${legIndex + 1} · origen` : "Trasiego sugerido · origen")}</span>
            <strong>${escapeEquipmentHtml(from.place || "Lugar por definir")}</strong>
            <p>Evento: ${escapeEquipmentHtml(from.name || "Por definir")}</p>
            <p>Servicio: ${escapeEquipmentHtml(from.serviceName || "Por definir")}</p>
          </div>
          <div class="equipment-transfer-location">
            <span>Trasegar hacia</span>
            <strong>${escapeEquipmentHtml(to.place || "Lugar por definir")}</strong>
            <p>Evento: ${escapeEquipmentHtml(to.name || "Por definir")}</p>
            <p>Servicio: ${escapeEquipmentHtml(to.serviceName || "Por definir")}</p>
          </div>
          <div class="equipment-transfer-location">
            <span>Fecha y hora de montaje en destino</span>
            <strong>${escapeEquipmentHtml(equipmentEventSetupDateTimeLabel(to))}</strong>
            <p>Fecha del evento: ${escapeEquipmentHtml(equipmentEventDateLabel(to))}</p>
          </div>
          <section class="equipment-transfer-equipment-list">
            <header>
              <strong>Equipo que se trasegará</strong>
              <span>${escapeEquipmentHtml(`${items.length} tipos · ${itemCount} unidades`)}</span>
            </header>
            ${plan.shared ? equipmentTransferItemsTable(items, to) : equipmentTransferLegEditorHtml(route, from, to, legIndex, plan.comparisonRows)}
          </section>
          <p class="equipment-transfer-route-note">${escapeEquipmentHtml(equipmentTransferDepartureSentence({ route, shared: plan.shared, from }))} ${escapeEquipmentHtml(equipmentTransferDestinationSentence({ to }))}${dateKey ? ` · Fecha operativa: ${escapeEquipmentHtml(formatEquipmentDate(dateKey))}` : ""}</p>
        </article>`;
    })
    .join("");

  host.innerHTML = `${messageHtml}${routeHtml || ""}`;
  if (!plan.shared) bindEquipmentTransferLegEditors(host);
}

function tableForEquipmentInventory(rows, editable = true) {
  if (!rows.length) {
    return `<p class="equipment-empty">No hay equipo requerido con cantidad mayor a 0.</p>`;
  }
  const events = activeEquipmentEvents();
  const inventoryReadOnly = equipmentWarehouseInventoryState.loaded || equipmentUsesServerWarehouseInventory();
  const inventorySyncTitle = equipmentWarehouseInventoryState.loaded
    ? "Sincronizado con Contabilidad de equipo" : "Esperando el inventario actual de Contabilidad de equipo";
  const eventDateHeaders = events
    .map((event) => `<th class="equipment-event-column equipment-date-column"><span>Fecha del evento</span><strong>${escapeEquipmentHtml(equipmentEventDateLabel(event))}</strong></th>`)
    .join("");
  const eventSetupHeaders = events
    .map((event) => `<th class="equipment-event-column equipment-date-column"><span>Fecha y hora del montaje</span><strong>${escapeEquipmentHtml(equipmentEventSetupDateTimeLabel(event))}</strong></th>`)
    .join("");
  const summaryHeaders = equipmentPlannerInstance?.summaryHeaders?.(events)
    || window.EquipmentTransferPresentation?.summaryHeaders?.({}, events) || [];
  const eventHeaders = events
    .map((event, index) => {
      const metadata = summaryHeaders.find(header => header.eventId === String(event.id));
      return `<th class="equipment-event-column equipment-location-column">${escapeEquipmentHtml(equipmentSummaryColumnName(event, index))}${metadata?.setupNotice ? `<small data-summary-setup-alert role="note" title="${escapeEquipmentHtml(metadata.setupNotice)}" aria-label="${escapeEquipmentHtml(metadata.setupNotice)}">${escapeEquipmentHtml(metadata.setupSummary || metadata.setupNotice)}</small>` : ""}${(metadata?.transfers || []).map(transfer => `<small data-summary-transfer="${escapeEquipmentHtml(transfer.direction)}" title="${escapeEquipmentHtml(transfer.label)}" aria-label="${escapeEquipmentHtml(transfer.label)}">${escapeEquipmentHtml(transfer.displayLabel || transfer.label)}</small>`).join("")}</th>`;
    })
    .join("");
  const eventQuantityHeaders = events.map(() => `<th class="equipment-event-column">CANTIDAD</th>`).join("");
  const body = rows
    .map((row) => {
      if (row.type === "category") {
        return `
          <tr class="equipment-category-row">
            <td colspan="${events.length + 6}">${escapeEquipmentHtml(row.title)}</td>
          </tr>`;
      }
      const inventory = inventoryValueFor(row);
      const availableInventory = equipmentInventoryAvailableValueFor(row);
      const required = Number(row.quantity) || 0;
      const warehouseRecord = equipmentWarehouseInventoryRecordFor(row);
      const pendingIdentity = !warehouseRecord && !["rent","purchase"].includes(row.procurementChoice);
      const pendingType = !!(warehouseRecord && window.EquipmentIdentity?.classification(warehouseRecord.item).pending);
      const pendingPlan = equipmentSharedPlanningPending(row.sharedPlanning);
      const availableAfterRequirement = pendingIdentity || pendingType || pendingPlan ? null : row.sharedPlanning
        ? Math.max(0, Number(equipmentPlanningShortage(row.sharedPlanning))) : Math.max(0, required - availableInventory);
      const needsRent = availableAfterRequirement > 0;
      const procurementAction = equipmentProcurementActionFor(row);
      const zeroInventory = !warehouseRecord && equipmentInventoryNeedsManualEntry(inventory);
      const shortageClass = needsRent ? "equipment-shortage-cell" : "equipment-rest-ok";
      const transferApplied = Boolean(row.transferApplied);
      const multipleTransfers = (Number(row.transferRouteCount) || 0) > 1;
      const transferLabel = "TRASIEGO";
      const actionLabel = pendingIdentity ? "IDENTIFICAR" : pendingType ? "REVISAR TIPO" : pendingPlan ? "PENDIENTE" : needsRent
        ? (transferApplied ? `${procurementAction} + ${transferLabel}` : procurementAction)
        : transferApplied
          ? transferLabel
          : "";
      const actionClass = needsRent
        ? procurementAction === "COMPRA" ? "equipment-action-buy" : "equipment-action-rent"
        : transferApplied ? "equipment-action-transfer" : "equipment-action-empty";
      const observation = equipmentState.observations.get(row.key) || "";
      const automaticObservation = equipmentInventoryAutomaticObservationFor(row);
      const combinedObservation = equipmentInventoryCombinedObservationFor(row);
      const eventCells = events
        .map((event) => `<td class="equipment-qty equipment-event-column">${escapeEquipmentHtml(row.eventQuantities.get(event.id) || 0)}</td>`)
        .join("");
      return `
        <tr class="${zeroInventory ? "equipment-inventory-zero-row" : ""}${transferApplied ? " equipment-transfer-summary-row" : ""}" data-equipment-key="${escapeEquipmentHtml(row.key)}">
          <td>${escapeEquipmentHtml(row.description)}</td>
          ${eventCells}
          <td class="equipment-qty equipment-required-total">
            <strong>${escapeEquipmentHtml(required)}</strong>
            ${transferApplied ? `<small>${escapeEquipmentHtml(multipleTransfers ? `${row.transferRouteCount} trasiegos` : "Trasiego de equipo")}</small>` : ""}
          </td>
          <td>
            ${
              editable
                ? `<input class="equipment-inventory-input${warehouseRecord ? " is-warehouse-synced" : ""}" type="text" inputmode="decimal" value="${escapeEquipmentHtml(pendingIdentity ? "" : inventory)}" placeholder="Por identificar" aria-label="Inventario físico de ${escapeEquipmentHtml(row.description)}" ${inventoryReadOnly ? `readonly aria-readonly="true" title="${inventorySyncTitle}"` : ""} />`
                : escapeEquipmentHtml(pendingIdentity ? "Por identificar" : inventory)
            }
          </td>
          <td class="equipment-qty ${shortageClass}">${availableAfterRequirement === null ? "Pendiente" : escapeEquipmentHtml(availableAfterRequirement)}</td>
          <td class="${actionClass}">${escapeEquipmentHtml(actionLabel)}</td>
          <td>
            ${
              editable
                ? `${automaticObservation ? `<small class="equipment-inventory-auto-observation">${escapeEquipmentHtml(automaticObservation)}</small>` : ""}<input class="equipment-observation-input" type="text" value="${escapeEquipmentHtml(observation)}" placeholder="Observaciones" />`
                : escapeEquipmentHtml(combinedObservation)
            }
          </td>
        </tr>`;
    })
    .join("");

  return `
    <table class="equipment-base-table equipment-inventory-table${editable ? "" : " equipment-table-compact"}">
      <thead>
        <tr class="equipment-summary-date-row">
          <th class="equipment-description-column" rowspan="4">DESCRIPCION DE EQUIPO</th>
          ${eventDateHeaders}
          <th class="equipment-total-column" rowspan="3">EQUIPO REQUERIDO</th>
          <th class="equipment-inventory-column" rowspan="3">DISPONIBLE EN BODEGA</th>
          <th class="equipment-shortage-column" rowspan="3">FALTANTE</th>
          <th class="equipment-action-column" rowspan="3">ACCION</th>
          <th class="equipment-observation-column" rowspan="3">OBSERVACIONES</th>
        </tr>
        <tr class="equipment-summary-date-row">
          ${eventSetupHeaders}
        </tr>
        <tr>
          ${eventHeaders}
        </tr>
        <tr class="equipment-inventory-subhead">
          ${eventQuantityHeaders}
          <th class="equipment-total-column">TOTAL</th>
          <th class="equipment-inventory-column">TOTAL</th>
          <th class="equipment-shortage-column">TOTAL</th>
          <th class="equipment-action-column"></th>
          <th class="equipment-observation-column"></th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>`;
}

function consolidateEquipmentRentalRows(summaryRows, events) {
  const groups = new Map();
  (Array.isArray(summaryRows) ? summaryRows : []).forEach((row) => {
    if (!row || row.type === "category") return;
    const identity = equipmentSummaryRowIdentity(row);
    if (!identity) return;
    let group = groups.get(identity);
    if (!group) {
      group = {
        baseRow: row,
        identity,
        description: row.description,
        descriptionFromInventory: Boolean(row.inventorySourceItem),
        quantity: 0,
        eventQuantities: new Map(),
        inventoryEntries: new Map(),
        observations: []
      };
      groups.set(identity, group);
    } else if (row.inventorySourceItem && !group.descriptionFromInventory) {
      group.baseRow = row;
      group.description = row.description;
      group.descriptionFromInventory = true;
    }

    group.quantity += Number(row.quantity) || 0;
    row.eventQuantities?.forEach((quantity, eventId) => {
      group.eventQuantities.set(
        eventId,
        (Number(group.eventQuantities.get(eventId)) || 0) + (Number(quantity) || 0)
      );
    });

    const inventorySourceKey = row.inventorySourceItem ? row.key : `equipo-${identity}`;
    if (!group.inventoryEntries.has(inventorySourceKey)) {
      group.inventoryEntries.set(inventorySourceKey, equipmentInventoryAvailableValueFor(row));
    }
    const observation = equipmentInventoryCombinedObservationFor(row);
    if (observation && !group.observations.includes(observation)) group.observations.push(observation);
  });

  return [...groups.values()]
    .map((group) => {
      const inventoryEntries = [...group.inventoryEntries.values()];
      const inventoryNumber = inventoryEntries.reduce(
        (total, inventory) => total + equipmentInventoryNumber(inventory),
        0
      );
      const inventory = inventoryEntries.length === 1
        ? inventoryEntries[0]
        : inventoryEntries.some((value) => String(value ?? "").trim() !== "")
          ? inventoryNumber
          : "";
      const missing = Math.max(0, group.quantity - inventoryNumber);
      const eventDetails = events
        .map((event) => {
          const quantity = Number(group.eventQuantities.get(event.id)) || 0;
          return quantity > 0 ? `${eventColumnName(event)}: ${quantity}` : "";
        })
        .filter(Boolean)
        .join(" / ");
      return {
        ...group.baseRow,
        key: `renta-${group.identity}`,
        matchKey: group.identity,
        description: group.description,
        quantity: group.quantity,
        eventQuantities: group.eventQuantities,
        inventory,
        missing,
        eventDetails,
        observation: group.observations.join(" / ")
      };
    });
}

function equipmentRentalRows() {
  const pendingInventory = equipmentUsesServerWarehouseInventory() && !equipmentWarehouseInventoryState.loaded;
  if (pendingInventory && !equipmentSharedWorkspace.enabled) return [];
  const events = activeEquipmentEvents();
  const summaryRows = equipmentRowsSummary();
  const verifiedRows = summaryRows.filter(row => !equipmentSharedPlanningPending(row.sharedPlanning)
    && (!pendingInventory || equipmentKnownPlanningNumber(row.sharedPlanning?.capacity)));
  return consolidateEquipmentRentalRows(verifiedRows, events)
    .map((row) => {
      const rentalKey = row.matchKey || row.key;
      const override = equipmentState.rentalOverrides.get(rentalKey) || {};
      const quantity = Object.hasOwn(override, "quantity") ? Math.max(0, Number(override.quantity) || 0) : row.quantity;
      const inventory = Object.hasOwn(override, "inventory") ? Math.max(0, Number(override.inventory) || 0) : row.inventory;
      const calculatedMissing = row.sharedPlanning && !Object.hasOwn(override,"quantity") && !Object.hasOwn(override,"inventory")
        ? Math.max(0, Number(equipmentPlanningShortage(row.sharedPlanning))) : Math.max(0, quantity - equipmentInventoryNumber(inventory));
      const missing = override.missingManual
        ? Math.max(0, Number(override.missing) || 0)
        : calculatedMissing;
      const description = Object.hasOwn(override, "description") ? String(override.description || "") : row.description;
      return {
        ...row,
        rentalKey,
        description,
        eventDetails: Object.hasOwn(override, "eventDetails") ? String(override.eventDetails || "") : row.eventDetails,
        quantity,
        inventory,
        missing,
        action: equipmentProcurementActionFor({ ...row, description }),
        observation: Object.hasOwn(override, "observation") ? String(override.observation || "") : row.observation
      };
    })
    .filter((row) => row.missing > 0 || equipmentState.rentalOverrides.has(row.rentalKey));
}

function equipmentProcurementReportRows(mode = "rent") {
  const action = mode === "purchase" ? "COMPRA" : "RENTA";
  return equipmentRentalRows().filter((row) => row.action === action && row.missing > 0);
}

function previewEquipmentPurchaseReport() {
  const status = equipmentQuery("#equipmentSaveStatus");
  const validationMessage = equipmentRentReportValidationMessage("purchase");
  if (validationMessage) {
    if (status) status.textContent = validationMessage;
    return;
  }
  equipmentState.activeWindow = "summary";
  equipmentState.rentPreviewVisible = false;
  equipmentState.purchasePreviewVisible = true;
  renderEquipmentModule();
  if (status) status.textContent = "Informe de compra listo. Incluye únicamente las líneas con acción COMPRA.";
  equipmentQuery("#equipmentPurchasePdfPreview")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
}

function tableForEquipmentRentalReport(rows, editable = false) {
  if (!rows.length) {
    return `<p class="equipment-empty">No hay equipo faltante para renta o compra con el inventario actual.</p>`;
  }
  const body = rows
    .map(
      (row) => `
        <tr data-equipment-rental-key="${escapeEquipmentHtml(row.rentalKey)}">
          <td>${editable ? `<textarea class="equipment-rental-edit-input" data-equipment-rental-field="description" rows="2">${escapeEquipmentHtml(row.description)}</textarea>` : escapeEquipmentHtml(row.description)}</td>
          <td>${editable ? `<textarea class="equipment-rental-edit-input" data-equipment-rental-field="eventDetails" rows="2">${escapeEquipmentHtml(row.eventDetails)}</textarea>` : escapeEquipmentHtml(row.eventDetails)}</td>
          <td class="equipment-qty">${editable ? `<input class="equipment-rental-edit-input" data-equipment-rental-field="quantity" type="number" min="0" step="1" value="${escapeEquipmentHtml(row.quantity)}" />` : escapeEquipmentHtml(row.quantity)}</td>
          <td class="equipment-qty">${editable ? `<input class="equipment-rental-edit-input" data-equipment-rental-field="inventory" type="number" min="0" step="1" value="${escapeEquipmentHtml(row.inventory)}" />` : escapeEquipmentHtml(row.inventory)}</td>
          <td class="equipment-rent-needed">${editable ? `<input class="equipment-rental-edit-input equipment-rental-missing-input" data-equipment-rental-field="missing" type="number" min="0" step="1" value="${escapeEquipmentHtml(row.missing)}" />` : escapeEquipmentHtml(row.missing)}</td>
          <td class="${row.action === "COMPRA" ? "equipment-action-buy" : "equipment-action-rent"}">${escapeEquipmentHtml(row.action || "RENTA")}</td>
          <td>${editable ? `<textarea class="equipment-rental-edit-input" data-equipment-rental-field="observation" rows="2">${escapeEquipmentHtml(row.observation)}</textarea>` : escapeEquipmentHtml(row.observation)}</td>
        </tr>`
    )
    .join("");
  return `
    <table class="equipment-base-table equipment-rental-table equipment-table-compact">
      <thead>
        <tr>
          <th>Equipo</th>
          <th>Eventos</th>
          <th>Total requerido</th>
          <th>Inventario disponible</th>
          <th>Cantidad faltante</th>
          <th>Acción</th>
          <th>Observaciones</th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>`;
}

function bindEquipmentRentalReportInputs() {
  const host = equipmentQuery("#equipmentRentPdfTable");
  if (!host) return;
  host.querySelectorAll("tr[data-equipment-rental-key]").forEach((rowElement) => {
    const rentalKey = rowElement.dataset.equipmentRentalKey || "";
    rowElement.querySelectorAll("[data-equipment-rental-field]").forEach((input) => {
      input.addEventListener("input", () => {
        const field = input.dataset.equipmentRentalField;
        const override = { ...(equipmentState.rentalOverrides.get(rentalKey) || {}) };
        if (["quantity", "inventory", "missing"].includes(field)) {
          override[field] = Math.max(0, Number(input.value) || 0);
        } else {
          override[field] = input.value;
        }
        if (field === "missing") {
          override.missingManual = true;
        } else if (["quantity", "inventory"].includes(field) && !override.missingManual) {
          const currentRentalRow = equipmentRentalRows().find((row) => row.rentalKey === rentalKey);
          const quantity = field === "quantity" ? override.quantity : currentRentalRow?.quantity;
          const inventory = field === "inventory" ? override.inventory : currentRentalRow?.inventory;
          override.missing = Math.max(0, (Number(quantity) || 0) - (Number(inventory) || 0));
          const missingInput = rowElement.querySelector('[data-equipment-rental-field="missing"]');
          if (missingInput) missingInput.value = String(override.missing);
        }
        equipmentState.rentalOverrides.set(rentalKey, override);
      });
    });
  });
}

function bindEquipmentInventoryInputs() {
  equipmentQuery("#equipmentInventoryTable")
    ?.querySelectorAll("tr[data-equipment-key]")
    .forEach((row) => {
      const key = row.dataset.equipmentKey;
      const inventoryInput = row.querySelector(".equipment-inventory-input");
      if (inventoryInput && !inventoryInput.readOnly) {
        inventoryInput.addEventListener("input", (event) => {
          invalidateEquipmentRentalPreview();
          equipmentState.inventory.set(key, event.target.value);
          row.classList.toggle("equipment-inventory-zero-row", equipmentInventoryNeedsManualEntry(event.target.value));
          renderEquipmentPdfPreview();
        });
        inventoryInput.addEventListener("change", (event) => {
          invalidateEquipmentRentalPreview();
          equipmentState.inventory.set(key, event.target.value);
          renderEquipmentModule();
        });
      }
      row.querySelector(".equipment-observation-input")?.addEventListener("change", (event) => {
        equipmentState.observations.set(key, event.target.value);
        renderEquipmentPdfPreview();
      });
    });
}

function waitForEquipmentAuthenticatedApp() {
  const siteApp = equipmentQuery("#siteApp");
  if (!siteApp || !siteApp.classList.contains("is-hidden")) return Promise.resolve();
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (siteApp.classList.contains("is-hidden")) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(siteApp, { attributes: true, attributeFilter: ["class"] });
  });
}

function equipmentHasModuleAccess() {
  return !window.LiveAccess || !equipmentUsesServerWarehouseInventory()
    || window.LiveAccess.canPage(window.LIVE_SESSION, "requerimiento-equipo");
}

async function refreshEquipmentWarehouseInventory() {
  if (equipmentWarehouseInventoryState.refreshPromise) return equipmentWarehouseInventoryState.refreshPromise;
  if (!/^https?:$/.test(window.location.protocol)) return false;
  if (!equipmentHasModuleAccess()) return false;
  equipmentWarehouseInventoryState.refreshPromise = fetch("/api/inventario-bodega", {
    credentials: "same-origin",
    cache: "no-store"
  })
    .then((response) => {
      if (!response.ok) throw new Error("Inventario de Contabilidad no disponible");
      return response.json();
    })
    .then((payload) => {
      const changed = applyEquipmentWarehouseInventoryPayload(payload);
      if (changed) renderEquipmentModule();
      if (equipmentSharedWorkspace.enabled) {
        awaitEquipmentSharedPurchaseLinks();
        if (changed) equipmentSharedWorkspace.client?.refresh().catch(error => equipmentSharedStatus(error.message, true));
      }
      return changed;
    })
    .catch(() => false)
    .finally(() => {
      equipmentWarehouseInventoryState.refreshPromise = null;
    });
  return equipmentWarehouseInventoryState.refreshPromise;
}

async function initEquipmentWarehouseInventorySync() {
  await waitForEquipmentAuthenticatedApp();
  if (!equipmentHasModuleAccess()) return;
  await refreshEquipmentWarehouseInventory();
  const requirementPage = equipmentQuery("#requerimientoEquipoPage");
  if (requirementPage && typeof MutationObserver === "function") {
    const observer = new MutationObserver(() => {
      if (!requirementPage.classList.contains("is-active")) return;
      refreshEquipmentWarehouseInventory();
      window.setTimeout(refreshEquipmentWarehouseInventory, 900);
    });
    observer.observe(requirementPage, { attributes: true, attributeFilter: ["class"] });
  }
  window.addEventListener("focus", () => {
    if (!requirementPage || requirementPage.classList.contains("is-active")) {
      refreshEquipmentWarehouseInventory();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && (!requirementPage || requirementPage.classList.contains("is-active"))) {
      refreshEquipmentWarehouseInventory();
    }
  });
  window.addEventListener("hashchange", () => {
    if (window.location.hash === "#requerimiento-equipo") refreshEquipmentWarehouseInventory();
  });
  window.addEventListener("storage", (event) => {
    if (!event.key || event.key.startsWith("liveWarehouse")) refreshEquipmentWarehouseInventory();
  });
  if (typeof window.BroadcastChannel === "function" && !equipmentWarehouseInventoryState.broadcastChannel) {
    const channel = new window.BroadcastChannel("live-warehouse-inventory");
    channel.addEventListener("message", (event) => {
      if (applyEquipmentWarehouseInventoryPayload(event.data)) renderEquipmentModule();
    });
    equipmentWarehouseInventoryState.broadcastChannel = channel;
  }
  equipmentWarehouseInventoryState.refreshTimer = window.setInterval(() => {
    if (!requirementPage || requirementPage.classList.contains("is-active")) {
      refreshEquipmentWarehouseInventory();
    }
  }, 5000);
}

function renderEquipmentWindowState() {
  const activeWindow = ["summary", "transfer"].includes(equipmentState.activeWindow) ? equipmentState.activeWindow : "review";
  const mainPanel = equipmentQuery("#equipmentMainPanel");
  const extrasPanel = equipmentQuery("#equipmentExtrasPanel");
  const inventoryPanel = equipmentQuery("#equipmentInventoryPanel");
  const transferPanel = equipmentQuery("#equipmentTransferPanel");
  const reviewButton = equipmentQuery("#equipmentReviewWindowButton");
  const summaryButton = equipmentQuery("#equipmentSummaryWindowButton");
  const transferButton = equipmentQuery("#equipmentTransferWindowButton");
  const addEventButton = equipmentQuery("#equipmentAddEventButton");
  const saveWindowButton = equipmentQuery("#equipmentSaveWindowButton");
  const summaryTransferButton = equipmentQuery("#equipmentSummaryTransferButton");
  const summarySearch = equipmentQuery("#equipmentSummarySearch");
  const reviewPdfPreview = equipmentQuery("#equipmentReviewPdfPreview");
  const rentPdfPreview = equipmentQuery("#equipmentRentPdfPreview");
  const purchasePdfPreview = equipmentQuery("#equipmentPurchasePdfPreview");
  const transferPdfPreview = equipmentQuery("#equipmentTransferPdfPreview");
  if (summaryTransferButton) {
    summaryTransferButton.classList.toggle("is-active", false);
    summaryTransferButton.removeAttribute?.("aria-pressed");
    summaryTransferButton.textContent = "Generar trasiego";
  }
  if (summarySearch && summarySearch.value !== equipmentState.summarySearchTerm) summarySearch.value = equipmentState.summarySearchTerm;
  if (mainPanel) mainPanel.classList.toggle("is-hidden", activeWindow !== "review");
  if (extrasPanel) extrasPanel.classList.toggle("is-hidden", activeWindow !== "review");
  if (inventoryPanel) inventoryPanel.classList.toggle("is-hidden", activeWindow !== "summary");
  if (transferPanel) transferPanel.classList.toggle("is-hidden", activeWindow !== "transfer");
  if (reviewPdfPreview) reviewPdfPreview.classList.toggle("is-hidden", activeWindow !== "review");
  if (rentPdfPreview) {
    rentPdfPreview.classList.toggle(
      "is-hidden",
      activeWindow !== "summary" || !equipmentState.rentPreviewVisible
    );
  }
  if (purchasePdfPreview) purchasePdfPreview.classList.toggle("is-hidden", activeWindow !== "summary" || !equipmentState.purchasePreviewVisible);
  if (transferPdfPreview) transferPdfPreview.classList.toggle("is-hidden", activeWindow !== "transfer");
  if (reviewButton) reviewButton.classList.toggle("is-active", activeWindow === "review");
  if (summaryButton) summaryButton.classList.toggle("is-active", activeWindow === "summary");
  if (transferButton) transferButton.classList.toggle("is-active", activeWindow === "transfer");
  if (addEventButton) addEventButton.textContent = "Agregar ventana";
  if (saveWindowButton) {
    const hasSelectedEvent = Boolean(selectedEquipmentEvent());
    const hasCurrentService = Boolean(currentEquipmentService());
    saveWindowButton.disabled = !hasSelectedEvent && !hasCurrentService;
    saveWindowButton.textContent = hasSelectedEvent ? "Guardar cambios" : "Guardar ventana";
    saveWindowButton.title = hasSelectedEvent
      ? "Guardar inmediatamente los cambios de la ventana seleccionada"
      : hasCurrentService ? "Guardar la nueva ventana con el equipo agregado" : "Seleccione un servicio o importe un cuadro para guardar la ventana";
  }
}

function switchEquipmentWindow(windowName) {
  equipmentState.activeWindow = ["summary", "transfer"].includes(windowName) ? windowName : "review";
  renderEquipmentModule();
}

function resetEquipmentWindowDraft() {
  equipmentSharedWorkspace.dirty = false;
  equipmentState.selectedEventId = "";
  equipmentState.selectedServiceId = "";
  equipmentState.selectedServiceIds.clear();
  equipmentState.djAudioType = "qsc";
  equipmentState.djAudioSelections = {};
  equipmentState.selectedExtraIds.clear();
  equipmentState.manualMainItems = [];
  equipmentState.manualMainSections = [];
  equipmentState.documentSections = [];
  equipmentState.documentServiceName = "";
  equipmentState.manualExtras = [];
  equipmentState.itemOverrides.clear();
  equipmentState.sectionAddedItems.clear();
  equipmentState.removedItemIds.clear();
  equipmentState.deletedStack = [];
  equipmentState.activeWindow = "review";
  equipmentState.rentPreviewVisible = false;
  equipmentState.purchasePreviewVisible = false;
  equipmentState.servicePickerOpen = false;
  equipmentState.expandedEquipmentSectionIds.clear();
  equipmentState.draftWarehouseDispatchId = createEquipmentWarehouseDispatchId();
  updateNativeEquipmentServiceSelect();
  populateEquipmentEventFields(null);
  const notesInput = equipmentQuery("#equipmentNotes");
  if (notesInput) notesInput.value = "";
  syncEquipmentEventDateBounds();
}

function syncEquipmentEventDateBounds() {
  const setupInput = equipmentQuery("#equipmentEventSetupAt");
  const dateInput = equipmentQuery("#equipmentEventDate");
  const returnInput = equipmentQuery("#equipmentEventInAt");
  if (!dateInput) return;
  const startInput = equipmentQuery("#equipmentEventStartAt");
  const endInput = equipmentQuery("#equipmentEventEndAt");
  if (startInput?.value) dateInput.value = startInput.value.slice(0, 10);
  if (startInput) { startInput.min = setupInput?.value || ""; startInput.max = endInput?.value || returnInput?.value || ""; }
  if (endInput) { endInput.min = startInput?.value || setupInput?.value || ""; endInput.max = returnInput?.value || ""; }
  dateInput.min = equipmentDateKeyFromDateTime(setupInput?.value || "");
  dateInput.max = equipmentDateKeyFromDateTime(returnInput?.value || "");
}

function markEquipmentTimelineValidation(validation = { valid: true, invalidFields: [] }) {
  const invalidFields = new Set(validation.invalidFields || []);
  const fieldMap = {
    setupAt: "#equipmentEventSetupAt",
    startAt: "#equipmentEventStartAt",
    endAt: "#equipmentEventEndAt",
    date: "#equipmentEventDate",
    equipmentInAt: "#equipmentEventInAt"
  };
  Object.entries(fieldMap).forEach(([field, selector]) => {
    const input = equipmentQuery(selector);
    if (!input) return;
    const missingLabel = field === "setupAt"
      ? "fecha y hora de montaje"
      : field === "date"
        ? "fecha del evento"
        : "fecha y hora de ingreso del equipo";
    const invalid = invalidFields.has(field) || invalidFields.has(missingLabel);
    input.setAttribute("aria-invalid", String(invalid));
  });
}

function reportEquipmentTimelineValidation(validation) {
  const status = equipmentQuery("#equipmentSaveStatus");
  markEquipmentTimelineValidation(validation);
  if (status) {
    status.textContent = validation?.summary || "Revise las fechas del evento.";
    status.classList.add("is-error");
  }
  openEquipmentTimelineValidationDialog(validation);
}

function equipmentRentReportValidationMessage(mode = "rent") {
  if (equipmentUsesServerWarehouseInventory() && !equipmentWarehouseInventoryState.loaded && !equipmentSharedWorkspace.enabled) {
    return "Espere a que cargue el inventario actual de Contabilidad de Equipo antes de generar el reporte. Si la conexión falló, vuelva a actualizar el inventario.";
  }
  if (equipmentSharedWorkspace.enabled) {
    const shared = equipmentSharedWorkspace, state = shared.state;
    if (shared.dirty || shared.saving) return "Guarde los cambios de la ventana antes de generar el reporte.";
    if (!state?.loaded || state.stale || state.refreshing || Number(state.pending) > 0 || !Array.isArray(state.plan?.rows)
        || (state.plan.revision !== undefined && state.revision !== state.plan.revision)) return "Actualice la agenda y el inventario antes de generar el reporte.";
    if (state.plan.rows.some(row => Number(row.quantity) > 0 && (row.pendingLogistics || row.pendingIdentification || row.action === "PENDIENTE"))) return "Complete los horarios y la identificación del equipo antes de generar el reporte.";
    if ((state.plan.invalidTransfers || []).length || state.plan.rows.some(row => row.planning?.physicalConflict || Number(row.planning?.mandatoryShortage) > 0)) return "Revise los trasiegos y las existencias físicas antes de generar el reporte.";
    const planInventoryAt = Date.parse(state.plan.inventorySavedAt || "");
    if (Number.isFinite(planInventoryAt) && equipmentWarehouseInventoryState.freshness > planInventoryAt) return "El inventario cambió. Actualice la agenda antes de generar el reporte.";
  }
  if (!equipmentRowsSummary().some((row) => row.type !== "category")) {
    return "Agregue al menos una ventana con equipo antes de generar el resumen.";
  }
  if (!equipmentProcurementReportRows(mode).length) {
    return mode === "purchase" ? "No hay líneas con acción COMPRA pendientes con el inventario actual." : "No hay equipo para rentar con el inventario actual.";
  }
  return "";
}

function closeEquipmentLogisticsDecision() {
  const dialog = equipmentQuery("#equipmentLogisticsDialog");
  equipmentLogisticsDecision = null;
  if (!dialog) return;
  if (typeof dialog.close === "function" && dialog.open) dialog.close();
  else dialog.removeAttribute("open");
}

function openEquipmentTimelineValidationDialog(validation) {
  const dialog = equipmentQuery("#equipmentLogisticsDialog");
  if (!dialog || !validation) return false;
  const title = equipmentQuery("#equipmentLogisticsDialogTitle");
  const summary = equipmentQuery("#equipmentLogisticsDialogSummary");
  const detail = equipmentQuery("#equipmentLogisticsDialogDetail");
  const recommendation = equipmentQuery("#equipmentLogisticsDialogRecommendation");
  const cancelButton = equipmentQuery("#equipmentLogisticsCancelButton");
  const rentButton = equipmentQuery("#equipmentLogisticsRentButton");
  const transferButton = equipmentQuery("#equipmentLogisticsTransferButton");
  if (title) title.textContent = validation.title || "Revise las fechas";
  if (summary) summary.textContent = validation.summary || "Las fechas del evento no son válidas.";
  if (detail) detail.textContent = validation.detail || "Corrija los datos antes de continuar.";
  if (recommendation) recommendation.textContent = "El evento no se guardará hasta que las fechas sean coherentes.";
  if (cancelButton) cancelButton.textContent = "Corregir datos";
  if (rentButton) rentButton.hidden = true;
  if (transferButton) transferButton.hidden = true;
  dialog.dataset.status = "danger";
  equipmentLogisticsDecision = null;
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  return true;
}

function runEquipmentLogisticsDecision(action) {
  const callback = action === "rent"
    ? equipmentLogisticsDecision?.onRent
    : equipmentLogisticsDecision?.onTransfer;
  closeEquipmentLogisticsDecision();
  if (typeof callback === "function") callback();
}

function equipmentLogisticsDecisionMessage(analysis, context = "transfer") {
  const from = analysis?.from;
  const to = analysis?.to;
  const fromDate = equipmentEventReturnDateTime(from);
  const toDate = equipmentEventSetupDateTimeLabel(to);
  const fromEventDate = equipmentEventDateLabel(from);
  const toEventDate = equipmentEventDateLabel(to);
  const movement = `El equipo utilizado el ${fromEventDate} en ${from?.place || "el evento de origen"} se propone usar el ${toEventDate} en ${to?.place || "el evento de destino"}.`;
  const timingDetail = `Ingreso del origen: ${fromDate}. Montaje del destino: ${toDate}.`;
  if (!analysis?.timingKnown) {
    return {
      title: "Fechas y horas por confirmar",
      summary: movement,
      detail: `${timingDetail} Complete ambos horarios para que la recomendación sea exacta.`,
      recommendation: "Puede continuar con trasiego o revisar la renta manualmente.",
      status: "warning"
    };
  }
  if (analysis.overlaps) {
    return {
      title: "El equipo aún estará ocupado",
      summary: movement,
      detail: `${timingDetail} El montaje del destino comienza ${formatEquipmentMinutes(analysis.rawGapMinutes)} antes del ingreso del equipo del origen.`,
      recommendation: "La renta aplica por cruce de horarios. También puede forzar el trasiego si confirma otra logística.",
      status: "danger"
    };
  }
  if (analysis.sameDayTurnaround) {
    return {
      title: "Se recomienda trasegar",
      summary: movement,
      detail: `${timingDetail} Hay ${formatEquipmentMinutes(analysis.rawGapMinutes)} entre ambos horarios. FALTA TIEMPO PARA INGRESAR, REVISAR Y PREPARAR EL EQUIPO EN BODEGA.`,
      recommendation: "SE RECOMIENDA TRASEGAR el equipo directamente al siguiente evento. También puede elegir renta o cancelar.",
      status: "warning"
    };
  }
  if (analysis.tight) {
    return {
      title: "Tiempo ajustado para trasegar",
      summary: movement,
      detail: `${timingDetail} Hay ${formatEquipmentMinutes(analysis.rawGapMinutes)} entre ambos horarios; el margen operativo recomendado es de ${formatEquipmentMinutes(EQUIPMENT_TRANSFER_BUFFER_MINUTES)}.`,
      recommendation: "Decida si corresponde rentar, trasegar o cancelar.",
      status: "warning"
    };
  }
  return {
    title: context === "rent" ? "No aplica renta conjunta por horario" : "Trasiego disponible",
    summary: movement,
    detail: `${timingDetail} Hay ${formatEquipmentMinutes(analysis.rawGapMinutes)} entre ambos horarios.`,
    recommendation: context === "rent"
      ? "Los eventos no se sumarán entre sí; el reporte conservará únicamente faltantes individuales o simultáneos reales."
      : "El equipo puede seleccionarse para trasiego sin duplicarlo en la renta.",
    status: "ok"
  };
}

function openEquipmentLogisticsDecision({ from, to, context = "transfer", onRent = null, onTransfer = null } = {}) {
  const dialog = equipmentQuery("#equipmentLogisticsDialog");
  if (!dialog || !from || !to) return false;
  const analysis = equipmentLogisticsPairAnalysis(from, to);
  const content = equipmentLogisticsDecisionMessage(analysis, context);
  const title = equipmentQuery("#equipmentLogisticsDialogTitle");
  const summary = equipmentQuery("#equipmentLogisticsDialogSummary");
  const detail = equipmentQuery("#equipmentLogisticsDialogDetail");
  const recommendation = equipmentQuery("#equipmentLogisticsDialogRecommendation");
  const rentButton = equipmentQuery("#equipmentLogisticsRentButton");
  const transferButton = equipmentQuery("#equipmentLogisticsTransferButton");
  const cancelButton = equipmentQuery("#equipmentLogisticsCancelButton");
  if (title) title.textContent = content.title;
  if (summary) summary.textContent = content.summary;
  if (detail) detail.textContent = content.detail;
  if (recommendation) recommendation.textContent = content.recommendation;
  dialog.dataset.status = content.status;
  if (cancelButton) cancelButton.textContent = "Cancelar";
  if (rentButton) {
    rentButton.hidden = false;
    rentButton.disabled = typeof onRent !== "function";
    rentButton.textContent = "Rentar";
  }
  if (transferButton) {
    transferButton.hidden = false;
    transferButton.disabled = typeof onTransfer !== "function";
    transferButton.textContent = analysis.rentApplies ? "Trasegar de todos modos" : "Trasegar";
  }
  equipmentLogisticsDecision = { onRent, onTransfer };
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  return true;
}

function enableEquipmentTransferConfiguration() {
  equipmentState.summaryTransferAutomatic = false;
  equipmentState.summaryTransferEnabled = true;
  equipmentState.activeWindow = "summary";
  cleanupEquipmentSummaryTransferRoutes(activeEquipmentEvents());
  renderEquipmentModule();
  const selector = equipmentQuery("#equipmentSummaryTransferSelector");
  if (selector && typeof selector.scrollIntoView === "function") {
    window.requestAnimationFrame(() => selector.scrollIntoView({ behavior: "smooth", block: "start" }));
  }
}

function configureEquipmentTransferPair(from, to, target = "summary") {
  if (!from?.id || !to?.id || from.id === to.id) {
    enableEquipmentTransferConfiguration();
    return;
  }
  equipmentState.summaryTransferAutomatic = false;
  equipmentState.summaryTransferEnabled = true;
  cleanupEquipmentSummaryTransferRoutes(activeEquipmentEvents());
  let route = equipmentState.summaryTransferRoutes.find((candidate) => (
    candidate.eventIds.slice(0, -1).some((eventId, index) => (
      eventId === from.id && candidate.eventIds[index + 1] === to.id
    ))
  ));
  if (!route) {
    route = equipmentState.summaryTransferRoutes.find((candidate) => !candidate.eventIds.length) || null;
  }
  if (!route) {
    route = createEquipmentSummaryTransferRoute();
    equipmentState.summaryTransferRoutes.push(route);
  }
  if (!route.eventIds.includes(from.id) && !route.eventIds.includes(to.id)) {
    route.eventIds = [from.id, to.id];
  } else if (!route.eventIds.includes(from.id)) {
    route.eventIds.unshift(from.id);
  } else if (!route.eventIds.includes(to.id)) {
    route.eventIds.push(to.id);
  }
  equipmentState.activeSummaryTransferRouteId = route.id;
  equipmentState.activeWindow = target === "preview" ? "transfer" : "summary";
  invalidateEquipmentRentalPreview();
  renderEquipmentModule();
  const selector = equipmentQuery(target === "preview" ? "#equipmentTransferPanel" : "#equipmentSummaryTransferSelector");
  if (selector && typeof selector.scrollIntoView === "function") {
    window.requestAnimationFrame(() => selector.scrollIntoView({ behavior: "smooth", block: "start" }));
  }
}

function equipmentAutomaticLogisticsPair(focusEventId = "") {
  const schedule = equipmentScheduleAnalysis(equipmentState.events);
  return schedule.pairs
    .filter((pair) => !focusEventId || pair.from?.id === focusEventId || pair.to?.id === focusEventId)
    .filter((pair) => pair.rentApplies || pair.sameDayTurnaround)
    .filter((pair) => !equipmentPairHasConfiguredTransfer(pair.from, pair.to, schedule.events))
    .sort((first, second) => {
      if (first.overlaps !== second.overlaps) return first.overlaps ? -1 : 1;
      return (first.rawGapMinutes || 0) - (second.rawGapMinutes || 0);
    })[0] || null;
}

function maybeOpenEquipmentAutomaticLogisticsRecommendation(focusEventId = "") {
  if (equipmentSharedWorkspace.enabled) return false;
  const pair = equipmentAutomaticLogisticsPair(focusEventId);
  if (!pair) return false;
  return openEquipmentLogisticsDecision({
    from: pair.from,
    to: pair.to,
    context: "transfer",
    onRent: () => previewEquipmentRentReport({ skipLogisticsDecision: true }),
    onTransfer: () => configureEquipmentTransferPair(pair.from, pair.to)
  });
}

function queueEquipmentAutomaticLogisticsRecommendation(focusEventId = "") {
  const callback = () => maybeOpenEquipmentAutomaticLogisticsRecommendation(focusEventId);
  if (typeof window.setTimeout === "function") window.setTimeout(callback, 0);
  else callback();
}

function equipmentHasTransferDrafts() {
  return equipmentSharedWorkspace.enabled && (equipmentSharedWorkspace.dirty
    || activeEquipmentEvents().some(event => event.status === "draft" || !event.updatedAt));
}

async function openEquipmentPlanningReport(mode, button = null) {
  const status = equipmentQuery("#equipmentSaveStatus");
  const label = { transfer: "trasiego", rent: "renta con y sin trasiego", purchase: "compra de consumibles" }[mode];
  if (!label) return { ok: false, message: "Seleccione trasiego, renta o compra de consumibles." };
  if (window.LiveAccess?.can && !window.LiveAccess.can(window.LIVE_SESSION, "equipment.reports")) {
    const message = "Su usuario no tiene permiso para generar reportes de equipo.";
    if (status) status.textContent = message;
    return { ok: false, message };
  }
  if (equipmentSharedWorkspace.saving) {
    const message = "Espere a que termine el guardado actual para abrir el reporte.";
    if (status) status.textContent = message;
    return { ok: false, message };
  }
  if (!equipmentPlannerInstance?.download) {
    const message = "No se pudo abrir el generador de reportes. Sus cuadros se conservan; vuelva a intentarlo.";
    if (status) status.textContent = message;
    return { ok: false, message };
  }
  if (status) status.textContent = `Preparando el reporte de ${label} con los eventos cargados…`;
  let result;
  try { result = await equipmentPlannerInstance.download(mode, button); }
  catch (error) { result = { ok: false, message: error.message || "No se pudo abrir el reporte. Sus eventos se conservan para reintentar." }; }
  if (status) status.textContent = result?.ok
    ? result.reportClosed ? "El reporte se cerró. Puede volver a abrirlo con los mismos eventos."
      : result.reportOpened ? `Reporte de ${label} listo para revisar e imprimir.`
      : mode === "transfer" ? "Trasiego provisional descargado. Incluye las propuestas y los datos pendientes de los eventos cargados." : `Reporte de ${label} listo.`
    : result?.message || "No se pudo abrir el reporte. Sus eventos se conservan para reintentar.";
  return result;
}

async function downloadEquipmentDraftTransfer(button = null) {
  return openEquipmentPlanningReport("transfer", button);
}

async function openEquipmentDraftTransferSelector() {
  const status=equipmentQuery("#equipmentSaveStatus");
  let message='';
  if(window.LiveAccess?.can&&!window.LiveAccess.can(window.LIVE_SESSION,"equipment.reports"))message="Su usuario no tiene permiso para generar reportes de equipo.";
  else if(equipmentSharedWorkspace.saving)message="Espere a que termine el guardado actual.";
  else if(!equipmentPlannerInstance?.openTransfers)message="No se pudo abrir el generador de trasiegos. Actualice la página; sus cuadros se conservan.";
  if(message){if(status)status.textContent=message;return {ok:false,message};}
  try{return await equipmentPlannerInstance.openTransfers();}
  catch(error){const result={ok:false,message:error.message||"No se pudo calcular el trasiego. Sus cuadros se conservan."};if(status)status.textContent=result.message;return result;}
}

function requestEquipmentTransferDecision(target = "summary") {
  if(equipmentPlannerInstance) return openEquipmentDraftTransferSelector();
  if (equipmentHasTransferDrafts()) return downloadEquipmentDraftTransfer(equipmentQuery(target === "preview" ? "#equipmentTransferWindowButton" : "#equipmentSummaryTransferButton"));
  const status = equipmentQuery("#equipmentSaveStatus");
  if (equipmentSharedWorkspace.enabled) {
    const plan = equipmentSharedTransferPlanData();
    const showReport = target === "preview" && !plan.unavailableReason && plan.routes.length > 0;
    equipmentState.summaryTransferEnabled = false;
    equipmentState.activeWindow = showReport ? "transfer" : "summary";
    renderEquipmentModule();
    const message = plan.unavailableReason || (showReport
      ? "Reporte de trasiego listo. Incluye únicamente rutas confirmadas en la agenda compartida."
      : "Revise y confirme los trasiegos en las recomendaciones de la agenda compartida. Las rutas se comprueban antes de reservar equipo.");
    if (status) status.textContent = message;
    equipmentSharedStatus(message, Boolean(plan.unavailableReason));
    const host = equipmentQuery(showReport ? "#equipmentTransferPanel" : "#equipmentSharedRecommendations");
    if (host && typeof host.scrollIntoView === "function") window.requestAnimationFrame(() => host.scrollIntoView({ behavior: "smooth", block: "start" }));
    return showReport;
  }
  const schedule = equipmentScheduleAnalysis(equipmentState.events);
  if (schedule.events.length < 2 || !schedule.focusPair) {
    if (status) status.textContent = "Agregue al menos dos ventanas para configurar un trasiego.";
    return;
  }
  if (equipmentHasConfiguredTransferRoutes(schedule.events)) {
    equipmentState.activeWindow = target === "preview" ? "transfer" : "summary";
    renderEquipmentModule();
    return;
  }
  openEquipmentLogisticsDecision({
    from: schedule.focusPair.from,
    to: schedule.focusPair.to,
    context: "transfer",
    onRent: () => previewEquipmentRentReport({ skipLogisticsDecision: true }),
    onTransfer: () => configureEquipmentTransferPair(schedule.focusPair.from, schedule.focusPair.to, target)
  });
}

function previewEquipmentRentReport(options = {}) {
  const status = equipmentQuery("#equipmentSaveStatus");
  const skipLogisticsDecision = Boolean(options?.skipLogisticsDecision);
  const schedule = equipmentScheduleAnalysis(equipmentState.events);
  if (!equipmentSharedWorkspace.enabled && !skipLogisticsDecision && schedule.events.length > 1 && schedule.focusPair) {
    const hasRentalRows = equipmentProcurementReportRows("rent").length > 0;
    openEquipmentLogisticsDecision({
      from: schedule.focusPair.from,
      to: schedule.focusPair.to,
      context: "rent",
      onRent: hasRentalRows ? () => previewEquipmentRentReport({ skipLogisticsDecision: true }) : null,
      onTransfer: enableEquipmentTransferConfiguration
    });
    if (!hasRentalRows && status) {
      status.textContent = "No hay faltantes para rentar o comprar con el inventario y los horarios actuales.";
    }
    return;
  }
  const validationMessage = equipmentRentReportValidationMessage();
  if (validationMessage) {
    if (status) status.textContent = validationMessage;
    return;
  }
  equipmentState.activeWindow = "summary";
  equipmentState.rentPreviewVisible = true;
  equipmentState.purchasePreviewVisible = false;
  renderEquipmentModule();
  if (status) status.textContent = "Previsualización del Resumen de Renta lista para revisar y guardar.";
  const preview = equipmentQuery("#equipmentRentPdfPreview");
  if (preview && typeof preview.scrollIntoView === "function") {
    window.requestAnimationFrame(() => preview.scrollIntoView({ behavior: "smooth", block: "start" }));
  }
}

function validateCurrentEquipmentWindowDraft() {
  const status = equipmentQuery("#equipmentSaveStatus");
  if (!currentEquipmentService()) {
    if (status) status.textContent = "Seleccione el tipo de servicio antes de guardar la ventana.";
    return false;
  }
  const shared = Boolean(equipmentSharedWorkspace.enabled);
  const persisted = shared ? equipmentSharedWorkspace.client?.getState?.().events?.find(event => event.id === equipmentState.selectedEventId && event.updatedAt) : null;
  const allowMissingEventHours = persisted ? ["startAt", "endAt"].filter(field => !String(persisted[field] || "").trim()) : [];
  const timelineValidation = equipmentEventTimelineValidation(currentEquipmentEventDraft(), {
    requireComplete: shared, requireEventHours: shared, allowMissingEventHours
  });
  if (!timelineValidation.valid) {
    reportEquipmentTimelineValidation(timelineValidation);
    return false;
  }
  return true;
}

function saveCurrentEquipmentWindow(options = {}) {
  if (!validateCurrentEquipmentWindowDraft()) return false;
  const draft = currentEquipmentEventDraft();
  let event = selectedEquipmentEvent();
  invalidateEquipmentRentalPreview();
  if (!event) {
    event = {
      ...draft,
      ...captureEquipmentEventSnapshot(),
      id: `event-${Date.now()}-${equipmentEventCounter++}`,
      warehouseDispatchId: equipmentState.draftWarehouseDispatchId
    };
    equipmentState.events.push(event);
    equipmentPlanEventIds?.add(event.id);
    equipmentState.selectedEventId = event.id;
  } else {
    updateEquipmentEventFromCurrent(event);
  }
  const clearAfterSave = options?.clearAfterSave === true;
  if (clearAfterSave) resetEquipmentWindowDraft();
  markEquipmentTimelineValidation({ valid: true, invalidFields: [] });
  renderEquipmentModule();
  const status = equipmentQuery("#equipmentSaveStatus");
  if (status) {
    status.textContent = clearAfterSave
      ? `Ventana guardada: ${event.serviceName}. Seleccione otro servicio para agregar la siguiente.`
      : `Ventana guardada: ${event.serviceName || event.place || event.name}`;
    status.classList.remove("is-error");
  }
  queueEquipmentAutomaticLogisticsRecommendation(event.id);
  return true;
}

async function saveEquipmentWindowById(eventId) {
  const event = equipmentState.events.find((item) => item.id === eventId);
  const status = equipmentQuery("#equipmentSaveStatus");
  if (!event) {
    if (status) status.textContent = "No se encontró la ventana que desea guardar.";
    return false;
  }
  if (equipmentState.selectedEventId !== eventId && loadEquipmentEvent(eventId) === false) return false;
  return saveCurrentEquipmentWindowWithExtraChoices();
}

async function saveEquipmentEventPdf(eventId) {
  if (equipmentPlannerInstance && window.liveEquipmentPlanner) {
    const event = window.liveEquipmentPlanner.events().find(event => event.id === eventId);
    if (event) return equipmentPlannerInstance.download("summary", null, [event]);
    return;
  }
  if (!(await saveEquipmentWindowById(eventId))) return;
  await saveEquipmentPdf("full");
}

function removeEquipmentEventById(eventId, options = {}) {
  if (equipmentSharedWorkspace.enabled && !options.localOnly) return cancelEquipmentSharedEvent(eventId);
  if (!eventId) return;
  const status = equipmentQuery("#equipmentSaveStatus");
  if (equipmentState.selectedEventId && equipmentState.selectedEventId !== eventId) {
    syncActiveEquipmentEvent();
  }
  const index = equipmentState.events.findIndex((event) => event.id === eventId);
  if (index < 0) return;
  const removed = equipmentState.events[index];
  const wasSelected = equipmentState.selectedEventId === eventId;
  invalidateEquipmentRentalPreview();
  equipmentState.events.splice(index, 1);
  equipmentPlanEventIds?.delete(eventId);
  equipmentState.summaryTransferRoutes.forEach((route) => {
    route.eventIds = route.eventIds.filter((routeEventId) => routeEventId !== eventId);
  });
  if (wasSelected) {
    const nextEvent = equipmentState.events[index] || equipmentState.events[index - 1] || null;
    equipmentState.selectedEventId = "";
    if (nextEvent) {
      loadEquipmentEvent(nextEvent.id);
      if (status) status.textContent = `Ventana eliminada: ${removed.place || removed.name || "sin nombre"}`;
      return;
    }
    resetEquipmentWindowDraft();
  }
  if (status) status.textContent = `Ventana eliminada: ${removed.place || removed.name || "sin nombre"}`;
  renderEquipmentModule();
}

function removeEquipmentActiveWindow() {
  const status = equipmentQuery("#equipmentSaveStatus");
  if (!equipmentState.selectedEventId) {
    if (status) status.textContent = "Seleccione una ventana para eliminarla.";
    return;
  }
  removeEquipmentEventById(equipmentState.selectedEventId);
}

function equipmentPlanResetBlocked() {
  return equipmentSharedWorkspace.saving || equipmentState.stockIngressSaving || !!equipmentState.pendingStockIngressRequest
    || equipmentExtraEntryBusy || equipmentDjServiceSelectionBusy
    || !!equipmentSharedWorkspace.purchaseSyncPromise || Number(equipmentSharedWorkspace.state?.pending) > 0
    || equipmentSharedWorkspace.batchImport?.isBusy?.() || equipmentSharedWorkspace.extras?.getState?.()?.pending;
}

function requestEquipmentPlanResetConfirmation() {
  const dialog = equipmentQuery("#equipmentPlanResetDialog");
  if (!dialog || typeof dialog.showModal !== "function") {
    return Promise.resolve(typeof window.confirm === "function" && window.confirm("¿Limpiar todo y empezar de cero? Se quitarán los eventos y trasiegos del plan actual. El inventario, los servicios y las reservas guardadas se conservarán."));
  }
  if (dialog.open) return Promise.resolve(false);
  return new Promise(resolve => {
    const accept = equipmentQuery("#equipmentPlanResetAccept"), cancel = equipmentQuery("#equipmentPlanResetCancel"), close = equipmentQuery("#equipmentPlanResetClose");
    let finished = false;
    const finish = accepted => {
      if (finished) return;
      finished = true;
      accept.removeEventListener("click", onAccept); cancel.removeEventListener("click", onCancel); close.removeEventListener("click", onCancel);
      dialog.removeEventListener("cancel", onEscape); dialog.removeEventListener("close", onCancel);
      if (dialog.open) dialog.close();
      resolve(accepted);
    };
    const onAccept = () => finish(true), onCancel = () => finish(false), onEscape = event => { event.preventDefault(); finish(false); };
    accept.addEventListener("click", onAccept); cancel.addEventListener("click", onCancel); close.addEventListener("click", onCancel);
    dialog.addEventListener("cancel", onEscape); dialog.addEventListener("close", onCancel);
    dialog.showModal(); cancel.focus?.();
  });
}

async function clearEquipmentWorkingArea() {
  if (equipmentPlanResetPending) return false;
  const waiting = equipmentState.pendingStockIngressRequest
    ? "Hay un ingreso a Contabilidad pendiente de confirmar. Reintente esa operación antes de limpiar el plan para evitar duplicar el ingreso."
    : "Espere a que termine la operación actual antes de limpiar el plan.";
  if (equipmentPlanResetBlocked()) { equipmentSharedStatus(waiting, true); return false; }
  equipmentPlanResetPending = true;
  try {
    if (!await requestEquipmentPlanResetConfirmation()) return false;
    if (equipmentPlanResetBlocked()) { equipmentSharedStatus(waiting, true); return false; }
    if (equipmentSharedWorkspace.personalizer?.close?.() === false) { equipmentSharedStatus(waiting, true); return false; }
    if (equipmentSharedWorkspace.batchImport?.clear?.() === false) { equipmentSharedStatus(waiting, true); return false; }
    equipmentSharedWorkspace.extras?.close?.();
    closeEquipmentLogisticsDecision(); resolveEquipmentUnknownDecision(); resolveEquipmentDjAudioDecision();
    equipmentState.events = [];
    equipmentPlanEventIds = new Set();
    equipmentPlannerDirtyIds.clear();
    resetEquipmentWindowDraft();
    equipmentState.summaryTransferRoutes = [];
    equipmentState.activeSummaryTransferRouteId = "";
    equipmentState.summaryTransferEnabled = false;
    equipmentState.summaryTransferAutomatic = true;
    equipmentState.summarySearchTerm = "";
    invalidateEquipmentRentalPreview();
    equipmentState.inventory.clear(); equipmentState.observations.clear();
    for (const selector of ["#equipmentSummarySearch", "#equipmentPlannerSearch", "#equipmentEditableFileInput"]) {
      const input = equipmentQuery(selector); if (input) input.value = "";
    }
    for (const selector of ["#equipmentPlannerOnlyPending", "#equipmentShowPendingOnly"]) {
      const input = equipmentQuery(selector); if (input) input.checked = false;
    }
    equipmentSharedWorkspace.renderFingerprint = null;
    equipmentPlannerInstance?.reset?.();
    renderEquipmentModule();
    const message = "Plan limpio: 0 eventos y 0 trasiegos. Elija un archivo para empezar de cero.";
    for (const selector of ["#equipmentSaveStatus", "#equipmentPlannerStatus"]) {
      const status = equipmentQuery(selector); if (status) status.textContent = message;
    }
    equipmentSharedStatus(message);
    equipmentSharedWorkspace.batchImport?.open?.();
    return true;
  } finally { equipmentPlanResetPending = false; }
}

function renderEquipmentPdfPreview() {
  const service = currentEquipmentService();
  const sections = warehousePdfSections();
  const events = equipmentPdfEvents();
  const summaryEvents = activeEquipmentEvents();
  const place = eventSummaryText(events, "place", "Lugar por definir");
  const eventName = eventSummaryText(events, "name");
  const setupAt = eventSummarySetupDateTimeText(events);
  const date = eventSummaryText(events, "date");
  const rentPlace = eventSummaryText(summaryEvents, "place", "Lugar por definir");
  const rentEventName = eventSummaryText(summaryEvents, "name");
  const rentSetupAt = eventSummarySetupDateTimeText(summaryEvents);
  const rentDate = eventSummaryText(summaryEvents, "date");
  const notes = equipmentQuery("#equipmentNotes")?.value.trim() || "";
  const rentalRows = equipmentProcurementReportRows("rent");
  const transferPlan = equipmentTransferPlanData();

  const title = service?.name || "Cuadro de equipo";
  const rentTitle = "Resumen de renta";
  if (equipmentQuery("#equipmentPdfTitle")) equipmentQuery("#equipmentPdfTitle").textContent = title;
  if (equipmentQuery("#equipmentPdfPlace")) equipmentQuery("#equipmentPdfPlace").textContent = place;
  if (equipmentQuery("#equipmentPdfEvent")) equipmentQuery("#equipmentPdfEvent").textContent = eventName;
  if (equipmentQuery("#equipmentPdfEventType")) equipmentQuery("#equipmentPdfEventType").textContent = eventSummaryText(events, "type", "Por definir");
  if (equipmentQuery("#equipmentPdfEventStartAt")) equipmentQuery("#equipmentPdfEventStartAt").textContent = eventSummaryDateTimeText(events, "startAt");
  if (equipmentQuery("#equipmentPdfEventEndAt")) equipmentQuery("#equipmentPdfEventEndAt").textContent = eventSummaryDateTimeText(events, "endAt");
  if (equipmentQuery("#equipmentPdfSetupAt")) equipmentQuery("#equipmentPdfSetupAt").textContent = setupAt;
  if (equipmentQuery("#equipmentPdfDate")) equipmentQuery("#equipmentPdfDate").textContent = date;
  if (equipmentQuery("#equipmentPdfInAt")) equipmentQuery("#equipmentPdfInAt").textContent = eventSummaryDateTimeText(events, "equipmentInAt");

  const notesEl = equipmentQuery("#equipmentPdfNotes");
  if (notesEl) {
    notesEl.textContent = notes;
    notesEl.classList.toggle("is-hidden", !notes);
  }

  if (equipmentQuery("#equipmentPdfMainTable")) {
    equipmentQuery("#equipmentPdfMainTable").innerHTML = tableForEquipmentSections(sections, true);
  }
  renderEquipmentPdfTransferDestinations(transferPlan);
  renderEquipmentTransferPdf(transferPlan);
  if (equipmentQuery("#equipmentRentPdfTitle")) equipmentQuery("#equipmentRentPdfTitle").textContent = rentTitle;
  if (equipmentQuery("#equipmentRentPdfPlace")) equipmentQuery("#equipmentRentPdfPlace").textContent = rentPlace;
  if (equipmentQuery("#equipmentRentPdfEvents")) equipmentQuery("#equipmentRentPdfEvents").textContent = rentEventName;
  if (equipmentQuery("#equipmentRentPdfSetupAt")) equipmentQuery("#equipmentRentPdfSetupAt").textContent = rentSetupAt;
  if (equipmentQuery("#equipmentRentPdfDate")) equipmentQuery("#equipmentRentPdfDate").textContent = rentDate;
  if (equipmentQuery("#equipmentRentPdfInAt")) equipmentQuery("#equipmentRentPdfInAt").textContent = eventSummaryDateTimeText(summaryEvents, "equipmentInAt");
  const rentNotesEl = equipmentQuery("#equipmentRentPdfNotes");
  if (rentNotesEl) {
    rentNotesEl.textContent = notes;
    rentNotesEl.classList.toggle("is-hidden", !notes);
  }
  if (equipmentQuery("#equipmentRentPdfTable")) {
    equipmentQuery("#equipmentRentPdfTable").innerHTML = tableForEquipmentRentalReport(rentalRows, true);
  }
  bindEquipmentRentalReportInputs();
  const purchaseMeta = { Title: "Informe de compra", Place: rentPlace, Events: rentEventName,
    SetupAt: rentSetupAt, Date: rentDate, InAt: eventSummaryDateTimeText(summaryEvents, "equipmentInAt") };
  Object.entries(purchaseMeta).forEach(([key, value]) => {
    const element = equipmentQuery(`#equipmentPurchasePdf${key}`);
    if (element) element.textContent = value;
  });
  const purchaseNotes = equipmentQuery("#equipmentPurchasePdfNotes");
  if (purchaseNotes) {
    purchaseNotes.textContent = notes;
    purchaseNotes.classList.toggle("is-hidden", !notes);
  }
  const purchaseTable = equipmentQuery("#equipmentPurchasePdfTable");
  if (purchaseTable) purchaseTable.innerHTML = tableForEquipmentRentalReport(equipmentProcurementReportRows("purchase"), false);
}

function renderEquipmentModule() {
  syncSelectedEquipmentService();
  const service = currentEquipmentService();
  const workspace = equipmentQuery("#equipmentWorkspace");
  const shouldShowWorkspace = Boolean(service) || equipmentState.events.length > 0 || ["summary", "transfer"].includes(equipmentState.activeWindow);
  if (workspace) workspace.classList.toggle("is-hidden", !shouldShowWorkspace);
  if (equipmentQuery("#equipmentServiceName")) equipmentQuery("#equipmentServiceName").textContent = service?.name || "";
  const editTemplateButton = equipmentQuery("#equipmentEditServiceTemplateButton");
  if (editTemplateButton) {
    const selectedServiceCount = selectedEquipmentServiceIds().length;
    editTemplateButton.disabled = selectedServiceCount !== 1;
    editTemplateButton.title = selectedServiceCount === 1
      ? "Editar y guardar permanentemente el cuadro de este servicio"
      : "Seleccione exactamente un tipo de servicio para editar su cuadro";
  }
  renderEquipmentInventoryNameOptions();
  bindEquipmentExtraNamePickers();
  renderDjAudioOptions();
  renderEquipmentServicePicker();
  renderEquipmentEvents();
  if (equipmentQuery("#equipmentMainTable")) {
    equipmentQuery("#equipmentMainTable").innerHTML = tableForEquipmentSections(selectedEquipmentSections());
  }
  bindEquipmentSectionInputs();
  renderEquipmentPredefinedExtras();
  renderManualEquipmentExtras();
  const summaryRows = equipmentRowsSummary();
  renderEquipmentSummaryTransferSelector();
  if (equipmentQuery("#equipmentInventoryTable")) {
    equipmentQuery("#equipmentInventoryTable").innerHTML = tableForEquipmentInventory(equipmentFilterSummaryRows(summaryRows), true);
  }
  bindEquipmentInventoryInputs();
  bindEquipmentSummaryTransferSelector();
  renderEquipmentSummaryTransferNotice();
  renderEquipmentTransferUnusedPanel();
  renderEquipmentTransferPanel();
  renderEquipmentPdfPreview();
  renderEquipmentWindowState();
  renderEquipmentCatalogEditor();
  if (equipmentSharedWorkspace.enabled) renderEquipmentSharedPlan();
  equipmentPlannerInstance?.render();
  if (equipmentSharedWorkspace.state) equipmentSharedWorkspace.renderFingerprint = equipmentSharedRenderFingerprint(equipmentSharedWorkspace.state);
}

function renderDjAudioOptions() {
  const audioOptions = equipmentQuery("#equipmentDjAudioOptions");
  if (!audioOptions) return;
  const selectedDjIds = selectedEquipmentServiceIds().filter(equipmentServiceRequiresDjAudio);
  const djHost = equipmentQuery("#equipmentDjAudioSelections");
  if (djHost) {
    djHost.innerHTML = selectedDjIds.map((serviceId) => {
      const audioId = cloneEquipmentDjAudioSelections(equipmentState.djAudioSelections)[serviceId];
      const audioName = equipmentServices[audioId]?.name || "Audio por elegir";
      return `<div class="equipment-dj-audio-selection"><span><strong>${escapeEquipmentHtml(equipmentServices[serviceId].name)}</strong><small>${escapeEquipmentHtml(audioName)}</small></span><button type="button" data-equipment-change-dj-audio="${escapeEquipmentHtml(serviceId)}">Cambiar audio</button></div>`;
    }).join("");
    djHost.classList.toggle("is-hidden", !selectedDjIds.length);
    djHost.querySelectorAll("[data-equipment-change-dj-audio]").forEach((button) => {
      button.addEventListener("click", () => changeEquipmentDjAudio(button.dataset.equipmentChangeDjAudio));
    });
  }
  const audioServices = currentEquipmentServices().filter((service) => service.audioOptions);
  const service = audioServices[0] || null;
  const hasAudioOptions = Boolean(service);
  audioOptions.classList.toggle("is-hidden", !hasAudioOptions);
  const label = audioOptions.querySelector("[data-audio-options-label]");
  if (label) {
    label.textContent = audioServices.length > 1
      ? `Tipo de audio para ${audioServices.length} servicios`
      : hasAudioOptions ? `Tipo de audio para ${service.name}` : "Tipo de audio";
  }
  audioOptions.querySelectorAll("[data-dj-audio-type]").forEach((button) => {
    const audioType = button.dataset.djAudioType;
    const isAvailable = hasAudioOptions && audioServices.some((audioService) => Boolean(audioService.audioOptions?.[audioType]));
    button.hidden = hasAudioOptions && !isAvailable;
    button.classList.toggle("is-active", button.dataset.djAudioType === equipmentState.djAudioType);
  });
}

async function equipmentPdfHtml(documentSelector = "#equipmentPdfDocument", title = "Cuadro de equipo") {
  const [stylesheet, logoSource] = await Promise.all([
    fetch("styles.css", { credentials: "same-origin" }).then((response) => response.text()),
    equipmentPdfLogoSource()
  ]);
  const sourceElement = equipmentQuery(documentSelector);
  const sourceClone = sourceElement?.cloneNode(true) || null;
  sourceClone?.querySelectorAll("input, textarea, select").forEach((control) => {
    const value = control.tagName === "SELECT"
      ? control.selectedOptions?.[0]?.textContent || ""
      : control.value;
    const replacement = document.createElement("span");
    replacement.className = "equipment-pdf-control-value";
    replacement.textContent = value;
    control.replaceWith(replacement);
  });
  const sourceHtml = sourceClone?.outerHTML || "";
  const documentHtml = equipmentHtmlWithPdfAssets(sourceHtml, logoSource);
  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeEquipmentHtml(title)}</title>
    <style>
      ${stylesheet}
      body { margin: 0; background: #ffffff; }
      .equipment-pdf-document { display: block; max-width: none; margin: 0; box-shadow: none; border: 0; }
      .equipment-pdf-document .equipment-base-table { min-width: 0; }
      .equipment-pdf-document input { border: 0; padding: 0; }
      @page { size: letter; margin: 8mm; }
    </style>
  </head>
  <body>${documentHtml}</body>
</html>`;
}

async function equipmentUsagePdfHtml() {
  const stylesheet = await fetch("styles.css", { credentials: "same-origin" }).then((response) => response.text());
  const service = currentEquipmentService();
  const title = service?.name ? `Equipo y extras - ${service.name}` : "Equipo y extras";
  const tableHtml = tableForEquipmentSections(warehousePdfSections(), true);
  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeEquipmentHtml(title)}</title>
    <style>
      ${stylesheet}
      body { margin: 0; background: #ffffff; }
      .equipment-pdf-document { display: block; max-width: none; margin: 0; padding: 0; box-shadow: none; border: 0; }
      .equipment-pdf-document .equipment-base-table { min-width: 0; width: 100%; }
      .equipment-pdf-document .equipment-base-table th,
      .equipment-pdf-document .equipment-base-table td { break-inside: avoid; }
      @page { size: letter; margin: 8mm; }
    </style>
  </head>
  <body>
    <section class="equipment-pdf-document equipment-usage-pdf-document">
      ${tableHtml}
    </section>
  </body>
</html>`;
}

const equipmentDirectoryPickerId = "requerimiento-equipo-cuadros";

function equipmentPdfFileName(mode = "full") {
  if (mode === "rent") {
    return `Resumen de renta - ${formatEquipmentDateForFile(currentEquipmentDateKey())}.pdf`;
  }
  if (mode === "purchase") {
    return `Informe de compra - ${formatEquipmentDateForFile(currentEquipmentDateKey())}.pdf`;
  }
  if (mode === "transfer") {
    return `Resumen de trasiego - ${formatEquipmentDateForFile(currentEquipmentDateKey())}.pdf`;
  }
  const service = currentEquipmentService();
  const events = equipmentPdfEvents();
  const eventName = cleanEquipmentFilePart(events.map(equipmentEventNameForFile).join(" - ") || "Evento por definir", "Evento por definir");
  const setupName = cleanEquipmentFilePart(
    events.map((event) => formatEquipmentDateTimeForFile(equipmentEventSetupAt(event))).join(" - "),
    "Montaje por definir"
  );
  const serviceName = cleanEquipmentFilePart(service?.name || "Extras", "Extras");
  const eventDates = cleanEquipmentFilePart(events.map((event) => formatEquipmentDateForFile(event.date)).join(" - "), "Fecha por definir");
  return `${eventName} - ${setupName} - ${serviceName} - ${eventDates}.pdf`;
}

function equipmentEditableJsonFileName(fileName) {
  const pdfName = cleanEquipmentFilePart(fileName || equipmentPdfFileName(), "Cuadro de Equipo.pdf");
  return pdfName.replace(/\.pdf$/i, "") + ".requerimiento-equipo.json";
}

function cleanEquipmentJsonFilePart(value, fallback = "Cuadro de Equipo.requerimiento-equipo.json") {
  const baseName = cleanEquipmentFilePart(value || fallback, fallback).replace(/\.pdf$/i, "");
  return baseName.toLocaleLowerCase("es-GT").endsWith(".json") ? baseName : `${baseName}.json`;
}

function cloneEquipmentEventForEditable(event, index = 0) {
  const documentSections = equipmentDocumentSectionsForEvent(event || {});
  return {
    id: event?.id || `event-editable-${index}`,
    ...(event?.sourceCells ? {sourceCells:JSON.parse(JSON.stringify(event.sourceCells))} : {}),
    ...(event?.sourceImport ? {sourceImport:JSON.parse(JSON.stringify(event.sourceImport))} : {}),
    ...(event?.metadataCells ? {metadataCells:JSON.parse(JSON.stringify(event.metadataCells))} : {}),
    ...(Array.isArray(event?.equipmentDeliveryPlan) ? {equipmentDeliveryPlan:JSON.parse(JSON.stringify(event.equipmentDeliveryPlan))} : {}),
    warehouseDispatchId: event?.warehouseDispatchId || "",
    place: event?.place || "",
    name: event?.name || "",
    type: event?.type || "",
    startAt: event?.startAt || "",
    endAt: event?.endAt || "",
    ...(event?.snapshotLocked === true ? { snapshotLocked: true } : {}),
    ...(event?.updatedAt ? { updatedAt: event.updatedAt } : {}),
    setupAt: equipmentEventSetupAt(event),
    ...(typeof event?.setupApplies === "boolean" ? { setupApplies: event.setupApplies } : {}),
    ...Object.fromEntries(["setupDate", "setupTime", "startDate", "startTime", "endDate", "endTime", "equipmentInDate", "equipmentInTime"]
      .filter(field => event?.[field] !== undefined).map(field => [field, String(event[field])])),
    phone: event?.phone || "",
    date: event?.date || "",
    equipmentOutAt: event?.equipmentOutAt || "",
    equipmentInAt: event?.equipmentInAt || "",
    responsible: event?.responsible || "",
    notes: String(event?.notes ?? ""),
    serviceIds: equipmentNormalizeServiceIds(event?.serviceIds?.length ? event.serviceIds : event?.serviceId),
    serviceId: equipmentNormalizeServiceIds(event?.serviceIds?.length ? event.serviceIds : event?.serviceId)[0] || "",
    serviceName: event?.serviceName || "",
    documentSections,
    documentServiceName: documentSections.length ? event?.documentServiceName || event?.serviceName || "Cuadro importado" : "",
    djAudioType: event?.djAudioType || "qsc",
    djAudioSelections: cloneEquipmentDjAudioSelections(event?.djAudioSelections, event?.serviceIds?.length ? event.serviceIds : event?.serviceId),
    selectedExtraIds: Array.isArray(event?.selectedExtraIds) ? [...event.selectedExtraIds] : [],
    manualMainItems: cloneEquipmentSnapshotItems(event?.manualMainItems || []),
    manualMainSections: (event?.manualMainSections || []).map((section, sectionIndex) => ({
      id: section.id || `manual-section-${index}-${sectionIndex}`,
      title: section.title || "",
      items: cloneEquipmentSnapshotItems(section.items || [])
    })),
    manualExtras: cloneEquipmentSnapshotItems(event?.manualExtras || []),
    itemOverrides: Array.isArray(event?.itemOverrides) ? event.itemOverrides.map(([key, value]) => [key, { ...(value || {}) }]) : [],
    sectionAddedItems: Array.isArray(event?.sectionAddedItems)
      ? event.sectionAddedItems.map(([key, items]) => [String(key || ""), cloneEquipmentSnapshotItems(items || [])])
      : [],
    removedItemIds: Array.isArray(event?.removedItemIds) ? [...event.removedItemIds] : [],
    sections: cloneEquipmentSnapshotSections(Array.isArray(event?.sections) ? event.sections : documentSections)
  };
}

function currentEquipmentEditableEvent() {
  const selectedEvent = selectedEquipmentEvent();
  const warehouseDispatchId = selectedEvent?.warehouseDispatchId || equipmentState.draftWarehouseDispatchId;
  if (selectedEvent && !selectedEvent.warehouseDispatchId) selectedEvent.warehouseDispatchId = warehouseDispatchId;
  return cloneEquipmentEventForEditable({
    ...currentEquipmentEventDraft(),
    ...captureEquipmentEventSnapshot(),
    id: equipmentState.selectedEventId || "event-draft",
    warehouseDispatchId
  });
}

function equipmentWarehouseDispatchItems(event) {
  const groups = new Map();
  const sections = event ? sectionsForEquipmentEvent(event) : selectedEquipmentSections();
  const categories = equipmentFallbackCategoryMap(sections);
  sections.forEach((section) => {
    (section.items || []).forEach((rawItem) => {
      const item = normalizeEquipmentItem(rawItem);
      const quantity = Math.max(0, Number(item.quantity) || 0);
      const description = String(item.description || "").trim();
      if (!description || quantity <= 0) return;
      const procurementChoice = equipmentPendingProcurementChoice(item);
      const matches = procurementChoice ? [] : equipmentWarehouseRecordsForItem(item, section);
      const unresolved = Boolean(section.manualSection && matches.length !== 1);
      const key = procurementChoice ? `extra-${procurementChoice}:${equipmentInventoryCanonicalKey(description)}` : matches.length === 1 ? equipmentWarehouseRecordIdentity(matches[0])
        : `${unresolved ? "sin-coincidencia-" : ""}${equipmentFallbackIdentityForItem(item, section, categories)}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          description: matches.length === 1 ? matches[0].item.name || description : description,
          category: matches.length === 1 ? matches[0].item.category || section.title || "Equipo" : item.inventoryCategory || section.inventoryCategory || section.title || "Equipo",
          quantity: 0,
          ...(item.warehouseInventoryId && !procurementChoice ? { warehouseInventoryId: item.warehouseInventoryId } : {}),
          ...(procurementChoice ? { procurementChoice, procurementAction: equipmentProcurementActionFor({ procurementChoice }) } : {}),
          ...(unresolved ? { inventoryMatchUnresolved: true } : {}),
          warehouseItemIds: [],
          consumable: matches.length ? matches.some((record) => record.consumable) : equipmentDescriptionEndsWithConsumable(description)
        };
        groups.set(key, group);
      }
      group.warehouseItemIds = [...new Set([...group.warehouseItemIds, ...matches.map((record) => record.id).filter(Boolean)])];
      group.quantity += quantity;
    });
  });

  groups.forEach((group) => {
    const matches = group.warehouseItemIds.map((id) => equipmentWarehouseInventoryState.recordsById.get(id)).filter(Boolean);
    if (matches.length === 1) {
      group.description = matches[0].item.name || group.description;
      group.category = matches[0].item.category || group.category;
    }
    group.consumable = matches.length ? matches.some((record) => record.consumable) : group.consumable;
  });
  return [...groups.values()];
}

function equipmentWarehouseDispatchPayload(event) {
  return {
    id: event.warehouseDispatchId || equipmentState.draftWarehouseDispatchId,
    eventId: event.id || "event-draft",
    source: "requerimiento-equipo",
    name: event.name || "Evento por definir",
    place: event.place || "Lugar por definir",
    setupAt: equipmentEventSetupAt(event),
    ...(typeof event.setupApplies === "boolean" ? { setupApplies: event.setupApplies } : {}),
    startAt: event.startAt || "",
    endAt: event.endAt || "",
    planner: "",
    eventDate: event.date || "",
    equipmentOutAt: equipmentEventReservationStartAt(event),
    equipmentInAt: event.equipmentInAt || "",
    responsible: event.responsible && event.responsible !== "Por definir" ? event.responsible : "",
    items: equipmentWarehouseDispatchItems(event)
  };
}

function equipmentEditablePayload(mode = "full", savedData = {}) {
  const currentEvent = currentEquipmentEditableEvent();
  const events = mode === "rent" || equipmentHasConfiguredTransferRoutes()
    || (equipmentState.summaryTransferAutomatic && equipmentState.events.length > 1)
    ? (equipmentState.events.length ? sortEquipmentEventsByDate(equipmentState.events).map(cloneEquipmentEventForEditable) : [currentEvent])
    : [currentEvent];
  return {
    type: "live-productions-equipment-requirement",
    version: 7,
    mode,
    savedAt: new Date().toISOString(),
    fileName: savedData.fileName || equipmentPdfFileName(mode),
    pdfFileName: savedData.fileName || equipmentPdfFileName(mode),
    jsonFileName: savedData.jsonFileName || equipmentEditableJsonFileName(savedData.fileName || equipmentPdfFileName(mode)),
    pdfUrl: savedData.pdfUrl || "",
    jsonUrl: savedData.jsonUrl || "",
    event: currentEvent,
    events,
    warehouseDispatch: mode === "full" ? equipmentWarehouseDispatchPayload(currentEvent) : null,
    inventory: [...equipmentState.inventory.entries()],
    observations: [...equipmentState.observations.entries()],
    summaryTransferEnabled: equipmentState.summaryTransferEnabled,
    summaryTransferAutomatic: equipmentState.summaryTransferAutomatic,
    summaryTransferRoutes: equipmentState.summaryTransferRoutes.map((route) => ({
      id: route.id,
      eventIds: [...route.eventIds],
      legSelections: normalizeEquipmentTransferLegSelections(route.legSelections),
      legOptions: normalizeEquipmentTransferLegOptions(route.legOptions),
      automatic: route.automatic === true,
      automaticActive: route.automaticActive !== false
    })),
    activeSummaryTransferRouteId: equipmentState.activeSummaryTransferRouteId,
    summaryTransferEventIds: [...(equipmentState.summaryTransferRoutes[0]?.eventIds || [])],
    notes: equipmentQuery("#equipmentNotes")?.value || ""
  };
}

function equipmentPdfDownloadUrl(pdfUrl) {
  try {
    return new URL(pdfUrl, window.location.origin).href;
  } catch {
    return pdfUrl;
  }
}

function clickEquipmentDownloadLink(link) {
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function downloadEquipmentUrlFallback(fileName, url) {
  const link = document.createElement("a");
  link.href = equipmentPdfDownloadUrl(url);
  link.download = fileName;
  link.target = "_blank";
  link.rel = "noopener";
  clickEquipmentDownloadLink(link);
}

function downloadEquipmentBlobFallback(fileName, blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  link.target = "_blank";
  link.rel = "noopener";
  clickEquipmentDownloadLink(link);
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function downloadEquipmentPdfFallback(fileName, pdfBlob, pdfUrl = "") {
  if (pdfUrl) {
    downloadEquipmentUrlFallback(fileName, pdfUrl);
    return;
  }
  downloadEquipmentBlobFallback(fileName, pdfBlob);
}

function downloadEquipmentJsonFallback(fileName, editablePayload) {
  downloadEquipmentBlobFallback(
    fileName,
    new Blob([JSON.stringify(editablePayload, null, 2)], { type: "application/json;charset=utf-8" })
  );
}

const equipmentPdfLogoPath = "assets/logo-live-productions.jpeg";
let equipmentPdfLogoDataUrlPromise = null;

function equipmentBinaryToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

async function equipmentAssetDataUrl(assetPath) {
  const response = await fetch(assetPath, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`No se pudo cargar ${assetPath}`);
  const contentType = response.headers?.get("Content-Type") || "image/jpeg";
  const bytes = new Uint8Array(await response.arrayBuffer());
  return `data:${contentType};base64,${equipmentBinaryToBase64(bytes)}`;
}

async function equipmentPdfLogoSource() {
  if (!equipmentPdfLogoDataUrlPromise) {
    equipmentPdfLogoDataUrlPromise = equipmentAssetDataUrl(equipmentPdfLogoPath).catch(() => {
      try {
        return new URL(equipmentPdfLogoPath, window.location.origin).href;
      } catch {
        return equipmentPdfLogoPath;
      }
    });
  }
  return equipmentPdfLogoDataUrlPromise;
}

function equipmentHtmlWithPdfAssets(documentHtml, logoSource) {
  return String(documentHtml || "").replace(
    /src=["']assets\/logo-live-productions\.jpeg["']/g,
    `src="${escapeEquipmentHtml(logoSource)}"`
  );
}

async function writableEquipmentFolderHandle(directoryHandle) {
  if (!directoryHandle) return null;
  if (typeof directoryHandle.queryPermission === "function") {
    const currentPermission = await directoryHandle.queryPermission({ mode: "readwrite" });
    if (currentPermission === "granted") return directoryHandle;
  }
  if (typeof directoryHandle.requestPermission === "function") {
    const requestedPermission = await directoryHandle.requestPermission({ mode: "readwrite" });
    if (requestedPermission === "granted") return directoryHandle;
  }
  return null;
}

async function chooseEquipmentSaveFolder() {
  if (!window.showDirectoryPicker) return null;
  const directoryHandle = await window.showDirectoryPicker({
    id: equipmentDirectoryPickerId,
    mode: "readwrite",
    startIn: "documents"
  });
  const writableHandle = await writableEquipmentFolderHandle(directoryHandle);
  if (!writableHandle) throw new Error("No se otorgó permiso para escribir en la carpeta seleccionada.");
  return writableHandle;
}

async function writeEquipmentFileToFolder(directoryHandle, fileName, content) {
  const fileHandle = await directoryHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(content);
  } finally {
    await writable.close();
  }
}

async function saveEquipmentPdfCopyToComputer(data, savedLabel, editablePayload, directoryHandle = null) {
  const fileName = cleanEquipmentFilePart(data?.fileName || "Cuadro de Equipo.pdf", "Cuadro de Equipo.pdf");
  const jsonFileName = cleanEquipmentJsonFilePart(data?.jsonFileName || equipmentEditableJsonFileName(fileName), equipmentEditableJsonFileName(fileName));
  const finalEditablePayload = {
    ...editablePayload,
    fileName,
    pdfFileName: fileName,
    jsonFileName,
    pdfUrl: data?.pdfUrl || "",
    jsonUrl: data?.jsonUrl || "",
    absolutePdfUrl: data?.absolutePdfUrl || "",
    absoluteJsonUrl: data?.absoluteJsonUrl || ""
  };
  const pdfUrl = data?.pdfUrl || data?.absolutePdfUrl;
  if (!pdfUrl) return `${savedLabel}: ${fileName} + editable ${jsonFileName}`;

  const pdfResponse = await fetch(equipmentPdfDownloadUrl(pdfUrl), { credentials: "same-origin" });
  if (!pdfResponse.ok) throw new Error("No se pudo descargar el PDF generado para guardarlo en esta Mac.");
  const pdfBlob = await pdfResponse.blob();

  if (!directoryHandle) {
    downloadEquipmentPdfFallback(fileName, pdfBlob, pdfUrl);
    downloadEquipmentJsonFallback(jsonFileName, finalEditablePayload);
    return `${savedLabel}: ${fileName}. Si no aparece selector de carpeta, revise Descargas o use Guardar en Archivos. También se descargó el editable ${jsonFileName}.`;
  }

  await writeEquipmentFileToFolder(directoryHandle, fileName, pdfBlob);
  await writeEquipmentFileToFolder(
    directoryHandle,
    jsonFileName,
    new Blob([JSON.stringify(finalEditablePayload, null, 2)], { type: "application/json;charset=utf-8" })
  );

  return `${savedLabel}: ${fileName} + editable ${jsonFileName} en ${directoryHandle.name || "carpeta seleccionada"}`;
}

async function saveEquipmentPdfOnlyCopyToComputer(data, savedLabel, directoryHandle = null) {
  const fileName = cleanEquipmentFilePart(data?.fileName || "Resumen de trasiego.pdf", "Resumen de trasiego.pdf");
  const pdfUrl = data?.pdfUrl || data?.absolutePdfUrl;
  if (!pdfUrl) throw new Error("El servidor no devolvió la dirección del PDF generado.");
  const pdfResponse = await fetch(equipmentPdfDownloadUrl(pdfUrl), { credentials: "same-origin" });
  if (!pdfResponse.ok) throw new Error("No se pudo descargar el PDF de trasiego generado.");
  const pdfBlob = await pdfResponse.blob();
  if (!directoryHandle) {
    downloadEquipmentPdfFallback(fileName, pdfBlob, pdfUrl);
    return `${savedLabel}: ${fileName}. Use Guardar en Archivos o revise las descargas del navegador.`;
  }
  await writeEquipmentFileToFolder(directoryHandle, fileName, pdfBlob);
  return `${savedLabel}: ${fileName} en ${directoryHandle.name || "carpeta seleccionada"}`;
}

async function saveEquipmentPdf(mode = "full") {
  const status = equipmentQuery("#equipmentSaveStatus");
  if (mode === "transfer" && equipmentHasTransferDrafts()) return downloadEquipmentDraftTransfer(equipmentQuery("#equipmentSaveTransferPdfButton"));
  if (equipmentExtraEntryBusy) return;
  let purchases;
  try { purchases = await resolveEquipmentPendingExtraChoices(); }
  catch (error) {
    if (status) { status.textContent = error.message || "No se pudo confirmar el ingreso en bodega."; status.classList.add("is-error"); }
    return;
  }
  if (!purchases) return;
  if (purchases.length) {
    renderEquipmentModule();
    sendEquipmentPurchaseRequest(purchases);
    return;
  }
  if (equipmentSharedWorkspace.enabled) {
    if (equipmentSharedWorkspace.saving) {
      if (status) status.textContent = "Espere a que termine el guardado de la ventana antes de generar el PDF.";
      return;
    }
    if (mode !== "full" && equipmentSharedWorkspace.dirty) {
      if (status) status.textContent = "Guarde la ventana antes de generar los reportes de renta, compra o trasiego.";
      return;
    }
    if (mode === "full" && (equipmentSharedWorkspace.dirty || !selectedEquipmentEvent()?.updatedAt)) {
      if (!validateCurrentEquipmentWindowDraft()) return;
      try {
        const saved = await saveEquipmentSharedWindow();
        if (saved === false) throw new Error("No se pudo guardar la ventana en la agenda compartida. Revise el cuadro antes de generar el PDF.");
      } catch (error) {
        const message = error.message || "No se pudo guardar la ventana en la agenda compartida. El borrador se conserva.";
        if (status) { status.textContent = message; status.classList.add("is-error"); }
        equipmentSharedStatus(message, true);
        return;
      }
    }
  }
  if (mode === "full" && !currentEquipmentService()) {
    if (status) status.textContent = "Seleccione un servicio antes de guardar.";
    return;
  }
  if (mode === "rent" || mode === "purchase") {
    const validationMessage = equipmentRentReportValidationMessage(mode);
    if (validationMessage) {
      if (status) status.textContent = validationMessage;
      return;
    }
  }
  if (mode === "transfer") {
    renderEquipmentTransferPdf();
    if (!equipmentConfiguredTransferRoutesWithItems().length) {
      if (status) status.textContent = "Configure al menos un trasiego con equipo compartido antes de generar el PDF.";
      return;
    }
  }
  try {
    const canChooseFolder = typeof window.showDirectoryPicker === "function";
    const pdfOnly = mode === "transfer" || mode === "purchase";
    if (status) {
      status.textContent = canChooseFolder
        ? `Seleccione cualquier carpeta donde desea guardar ${pdfOnly ? (mode === "purchase" ? "el PDF de compra" : "el PDF de trasiego") : "el PDF y el JSON editable"}.`
        : `El navegador descargará ${pdfOnly ? "el PDF" : "el PDF y el JSON"}; en Safari, Firefox o celular elija Guardar desde su sistema de descargas.`;
    }
    let directoryHandle = null;
    if (canChooseFolder) {
      try {
        directoryHandle = await chooseEquipmentSaveFolder();
      } catch (pickerError) {
        if (pickerError?.name === "AbortError") throw pickerError;
        if (status) status.textContent = "No se pudo abrir el selector de carpeta. Se guardará en el servidor y se usarán las descargas del navegador.";
      }
    }
    if (status) {
      status.textContent = mode === "purchase" ? "Generando PDF de compra..." : mode === "rent"
        ? "Generando PDF de renta..."
        : mode === "transfer"
          ? "Generando PDF de trasiego..."
          : "Generando PDF para bodega...";
    }
    renderEquipmentPdfPreview();
    const documentSelector = mode === "purchase" ? "#equipmentPurchasePdfDocument" : mode === "rent"
      ? "#equipmentRentPdfDocument"
      : mode === "transfer"
        ? "#equipmentTransferPdfDocument"
        : "#equipmentPdfDocument";
    const title = mode === "purchase" ? "Informe de compra" : mode === "rent"
      ? "Resumen de renta"
      : mode === "transfer"
        ? "Resumen de trasiego"
        : "Equipo y extras para bodega";
    const html = await equipmentPdfHtml(documentSelector, title);
    const requestedFileName = equipmentPdfFileName(mode);
    const editablePayload = pdfOnly ? null : equipmentEditablePayload(mode, { fileName: requestedFileName });
    const response = await fetch("/api/cuadros-equipo", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: requestedFileName,
        html,
        ...(pdfOnly ? { pdfOnly: true } : { editableData: editablePayload })
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "No se pudo guardar el cuadro de equipo.");
    if (data.warehouseInventory) {
      applyEquipmentWarehouseInventoryPayload(data.warehouseInventory);
      document.dispatchEvent(new CustomEvent("live:warehouse-server-updated", {
        detail: data.warehouseInventory
      }));
    }
    const savedLabel = mode === "purchase" ? "PDF de compra guardado" : mode === "rent"
      ? "PDF + JSON de renta guardado"
      : mode === "transfer"
        ? "PDF de trasiego guardado"
        : "PDF + JSON de bodega guardado";
    let statusMessage = pdfOnly
      ? `${savedLabel}: ${data.fileName} en ${data.folder}`
      : `${savedLabel}: ${data.fileName} + ${data.jsonFileName} en ${data.folder}`;
    try {
      statusMessage = pdfOnly
        ? await saveEquipmentPdfOnlyCopyToComputer(data, savedLabel, directoryHandle)
        : await saveEquipmentPdfCopyToComputer(data, savedLabel, equipmentEditablePayload(mode, data), directoryHandle);
    } catch (saveError) {
      const destinationLabel = directoryHandle ? "la carpeta seleccionada" : "las descargas del navegador";
      statusMessage = pdfOnly
        ? `${savedLabel}: ${data.fileName}. No se copió a ${destinationLabel}: ${saveError.message}`
        : `${savedLabel}: ${data.fileName} + ${data.jsonFileName}. No se copió a ${destinationLabel}: ${saveError.message}`;
    }
    if (mode === "full" && data.warehouseReceipt?.received) {
      const receiptAction = data.warehouseReceipt.updated ? "actualizado" : "recibido";
      statusMessage += ` Cuadro ${receiptAction} en Fuera / Eventos sin duplicar la salida.`;
      const purchaseQuantity = Math.max(0, Number(data.warehouseReceipt.purchaseQuantity) || 0);
      const unavailableQuantity = Math.max(
        0,
        (Number(data.warehouseReceipt.unmappedQuantity) || 0) - purchaseQuantity
      );
      if (purchaseQuantity > 0) {
        statusMessage += ` ${purchaseQuantity} unidades consumibles deben comprarse; no se enviaron a renta.`;
      }
      if (unavailableQuantity > 0) {
        statusMessage += ` ${unavailableQuantity} unidades quedaron identificadas como renta o no disponibles, sin restarlas de bodega.`;
      }
    }
    if (status) status.textContent = statusMessage;
    if (directoryHandle) window.open(data.pdfUrl, "_blank", "noopener");
  } catch (error) {
    if (status) {
      status.textContent = error?.name === "AbortError"
        ? "Selección de carpeta cancelada. No se guardó el PDF."
        : error.message || "No se pudo guardar el PDF.";
    }
  }
}

function equipmentSimpleEntriesToMap(entries = []) {
  if (!Array.isArray(entries)) return new Map();
  return new Map(entries.map(([key, value]) => [String(key || ""), String(value ?? "")]).filter(([key]) => key));
}

function importedEquipmentEvent(rawEvent, index = 0) {
  const serviceIds = equipmentNormalizeServiceIds(rawEvent?.serviceIds?.length ? rawEvent.serviceIds : rawEvent?.serviceId);
  const documentSections = equipmentDocumentSectionsForEvent(rawEvent || {});
  const snapshot = cloneEquipmentEventForEditable({ ...rawEvent, serviceIds }, index);
  // JSON import creates a new local draft. A prior server timestamp cannot
  // identify this new event or authorize overwriting the event it came from.
  delete snapshot.updatedAt;
  delete snapshot.createdAt;
  return {
    ...snapshot,
    id: `event-${Date.now()}-${equipmentEventCounter++}`,
    warehouseDispatchId: rawEvent?.warehouseDispatchId || createEquipmentWarehouseDispatchId(),
    place: rawEvent?.place || "",
    name: rawEvent?.name || "",
    setupAt: equipmentEventSetupAt(rawEvent),
    phone: rawEvent?.phone || "",
    date: rawEvent?.date || "",
    equipmentOutAt: rawEvent?.equipmentOutAt || "",
    equipmentInAt: rawEvent?.equipmentInAt || "",
    responsible: rawEvent?.responsible || "",
    serviceIds,
    serviceId: serviceIds[0] || "",
    serviceName: rawEvent?.serviceName || (documentSections.length
      ? rawEvent?.documentServiceName || "Cuadro importado"
      : equipmentServicesLabel(serviceIds.map(serviceWithEquipmentAudioOption).filter(Boolean), "Sin servicio"))
  };
}

function importEquipmentEditablePayload(payload) {
  if (payload?.type !== "live-productions-equipment-requirement") {
    throw new Error("Este JSON no pertenece a Requerimiento de Equipo.");
  }
  if (equipmentSharedDraftBlocksNavigation()) {
    throw new Error(equipmentSharedWorkspace.saving
      ? "Espere a que termine el guardado actual antes de importar un cuadro."
      : "Guarde los cambios de la ventana actual antes de importar un cuadro.");
  }
  if (equipmentSharedWorkspace.dirty && equipmentState.selectedEventId) throw new Error("Hay cambios pendientes en la ventana actual. Use Importar varios eventos para agregar cuadros sin reemplazar sus borradores.");
  const rawEvents = Array.isArray(payload.events) && payload.events.length
    ? payload.events
    : payload.event
      ? [payload.event]
      : [];
  if (equipmentSharedWorkspace.enabled) {
    const savedEvents = equipmentSharedWorkspace.client?.getState?.().events || [];
    if (rawEvents.some(event => event?.warehouseDispatchId && savedEvents.some(saved => saved.warehouseDispatchId === event.warehouseDispatchId))) {
      throw new Error("Este cuadro ya está en la agenda. Ábralo desde las ventanas para actualizarlo.");
    }
  }
  const idMap = new Map();
  const events = rawEvents
    .map((rawEvent, index) => {
      const importedEvent = importedEquipmentEvent({
        ...rawEvent,
        notes: rawEvent?.notes === undefined ? payload.notes || "" : rawEvent.notes
      }, index);
      if (rawEvent?.id) idMap.set(String(rawEvent.id), importedEvent.id);
      return importedEvent;
    })
    .filter((event) => event.serviceIds.length || event.sections.length || event.documentSections.length);
  if (!events.length) throw new Error("El JSON no contiene una ventana editable válida.");
  const availableIds = new Set(events.map((event) => event.id));
  const mapRestoredTransferIds = (eventIds) => (Array.isArray(eventIds) ? eventIds : [])
    .map((eventId) => idMap.get(String(eventId)) || String(eventId || ""))
    .filter((eventId) => availableIds.has(eventId));
  let restoredTransferRoutes = Array.isArray(payload.summaryTransferRoutes)
    ? payload.summaryTransferRoutes.map((route) => {
        const originalEventIds = (Array.isArray(route?.eventIds) ? route.eventIds : []).map(String);
        const restoredEventIds = mapRestoredTransferIds(originalEventIds);
        const restoredLegSelections = {};
        const restoredLegOptions = {};
        originalEventIds.slice(0, -1).forEach((fromId, index) => {
          const toId = originalEventIds[index + 1];
          const restoredFromId = idMap.get(fromId) || fromId;
          const restoredToId = idMap.get(toId) || toId;
          const selections = normalizeEquipmentTransferLegSelections(route?.legSelections)?.[
            equipmentTransferLegKey(fromId, toId)
          ] || [];
          const oldLegKey = equipmentTransferLegKey(fromId, toId);
          const newLegKey = equipmentTransferLegKey(restoredFromId, restoredToId);
          if (Object.hasOwn(route?.legSelections || {}, oldLegKey)) {
            restoredLegSelections[newLegKey] = selections;
          }
          if (Object.hasOwn(route?.legOptions || {}, oldLegKey)) {
            restoredLegOptions[newLegKey] = normalizeEquipmentTransferLegOptions(route.legOptions)[oldLegKey];
          }
        });
        const restoredRoute = createEquipmentSummaryTransferRoute(
          restoredEventIds,
          String(route?.id || ""),
          restoredLegSelections,
          restoredLegOptions,
          route?.automatic === true
        );
        restoredRoute.automaticActive = route?.automaticActive !== false;
        return restoredRoute;
      })
    : [];
  if (!restoredTransferRoutes.length) {
    const legacyTransferIds = mapRestoredTransferIds(payload.summaryTransferEventIds);
    if (legacyTransferIds.length) {
      restoredTransferRoutes = [createEquipmentSummaryTransferRoute(legacyTransferIds)];
    }
  }
  equipmentState.events = events;
  equipmentPlanEventIds = new Set(events.map(event => event.id));
  invalidateEquipmentRentalPreview();
  equipmentState.inventory = equipmentSimpleEntriesToMap(payload.inventory);
  equipmentState.observations = equipmentSimpleEntriesToMap(payload.observations);
  equipmentState.summaryTransferRoutes = restoredTransferRoutes;
  equipmentState.summaryTransferAutomatic = typeof payload.summaryTransferAutomatic === "boolean"
    ? payload.summaryTransferAutomatic
    : !restoredTransferRoutes.some((route) => route.eventIds.length);
  equipmentState.activeSummaryTransferRouteId = restoredTransferRoutes.some(
    (route) => route.id === payload.activeSummaryTransferRouteId
  )
    ? payload.activeSummaryTransferRouteId
    : restoredTransferRoutes[0]?.id || "";
  equipmentState.summaryTransferEnabled = false;
  cleanupEquipmentSummaryTransferRoutes(events);
  equipmentState.summaryTransferEnabled = Boolean(
    payload.summaryTransferEnabled && equipmentState.summaryTransferRoutes.some((route) => route.eventIds.length >= 2)
  );
  equipmentState.deletedStack = [];
  equipmentState.activeWindow = equipmentState.summaryTransferEnabled ? "summary" : "review";
  const notesInput = equipmentQuery("#equipmentNotes");
  if (notesInput) notesInput.value = payload.notes || "";
  loadEquipmentEvent(sortEquipmentEventsByDate(events)[0].id);
  markEquipmentSharedDirty();
  if (equipmentState.summaryTransferEnabled) {
    equipmentState.activeWindow = "summary";
    renderEquipmentModule();
  }
}

async function openEquipmentEditableFile(event) {
  const file = event?.target?.files?.[0];
  const status = equipmentQuery("#equipmentSaveStatus");
  if (!file) return;
  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    importEquipmentEditablePayload(payload);
    if (status) status.textContent = `Editable cargado: ${file.name}`;
  } catch (error) {
    if (status) status.textContent = error.message || "No se pudo abrir el JSON editable.";
  } finally {
    if (event?.target) event.target.value = "";
  }
}

function requestEquipmentCatalogPermanentConfirmation() {
  const dialog = equipmentQuery("#equipmentCatalogConfirmDialog");
  if (!dialog || typeof dialog.showModal !== "function") {
    return Promise.resolve(typeof window.confirm === "function" && window.confirm("Los cambios son permanentes. ¿Estás seguro de que deseas continuar?"));
  }
  if (dialog.open) return Promise.resolve(false);
  return new Promise((resolve) => {
    const accept = equipmentQuery("#equipmentCatalogConfirmAccept");
    const cancel = equipmentQuery("#equipmentCatalogConfirmCancel");
    const close = equipmentQuery("#equipmentCatalogConfirmClose");
    let finished = false;
    const finish = (accepted, discard = false) => {
      if (finished) return;
      finished = true;
      accept.removeEventListener("click", onAccept);
      cancel.removeEventListener("click", onCancel);
      close.removeEventListener("click", onClose);
      dialog.removeEventListener("cancel", onEscape);
      dialog.removeEventListener("close", onDismiss);
      if (dialog.open) dialog.close();
      if (discard) closeEquipmentCatalogEditor();
      resolve(accepted);
    };
    const onAccept = () => finish(true);
    const onCancel = () => finish(false);
    const onClose = () => finish(false, true);
    const onEscape = event => { event.preventDefault(); finish(false, true); };
    const onDismiss = () => finish(false, true);
    accept.addEventListener("click", onAccept);
    cancel.addEventListener("click", onCancel);
    close.addEventListener("click", onClose);
    dialog.addEventListener("cancel", onEscape);
    dialog.addEventListener("close", onDismiss);
    dialog.showModal();
  });
}

function equipmentSharedStatus(message, error = false) {
  const status = equipmentQuery("#equipmentSharedStatus");
  if (status) {
    status.textContent = message;
    status.classList?.toggle("is-error", error);
  }
}

function equipmentSharedInventoryRecords() {
  return equipmentWarehouseInventoryState.records.map(record => ({
    id: record.id, name: record.item.name, category: record.item.category,
    itemType: record.item.itemType || (record.consumable ? "consumible" : "equipo"),
    available: record.available, archived: record.item.archived
  }));
}

async function equipmentSharedBeforeOpen() {
  if (equipmentSharedWorkspace.saving) throw new Error("Espere a que termine el guardado actual.");
  if (equipmentSharedWorkspace.dirty && equipmentState.selectedEventId) { equipmentPlannerDirtyIds.add(equipmentState.selectedEventId); syncActiveEquipmentEvent(); }
  const response = await fetch("/api/inventario-bodega", { credentials: "same-origin", cache: "no-store" });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "No se pudo comprobar el inventario de Contabilidad. Intente nuevamente.");
  applyEquipmentWarehouseInventoryPayload(payload);
  return equipmentSharedWorkspace.client.refresh();
}

function equipmentApplySharedPlanning(rows) {
  const shared = equipmentSharedWorkspace;
  const usesCurrentPlanner = typeof equipmentPlannerInstance?.planningResult === "function";
  const current = usesCurrentPlanner ? equipmentPlannerInstance.planningResult(activeEquipmentEvents()) : null;
  const legacyCurrent = !usesCurrentPlanner && shared.enabled && !shared.dirty && equipmentPlanEventIds === null
    && !shared.state?.stale && Array.isArray(shared.state?.plan?.rows);
  if (!usesCurrentPlanner && !legacyCurrent) return rows;
  const plans = current?.rows || (legacyCurrent ? shared.state.plan.rows : []);
  return rows.map(row => {
    if (row.type === "category") return row;
    const demanded = [...(row.eventQuantities?.values() || [])].some(quantity => Number(quantity) > 0);
    // Inventory references that were not requested remain zero references,
    // rather than inheriting another row's requirement or becoming unknown.
    if (!demanded && !(Number(row.originalQuantity ?? row.quantity) > 0)) return row;
    const id = row.procurementChoice ? "" : row.warehouseInventoryId || row.inventorySourceItem?.warehouseInventoryId
      || equipmentWarehouseInventoryRecordFor(row)?.id;
    const matches = plans.filter(plan => id ? plan.warehouseInventoryId === id
      : !plan.warehouseInventoryId && equipmentInventoryCanonicalKey(plan.description) === equipmentInventoryCanonicalKey(row.description)
        && (!row.procurementChoice || plan.procurementChoice === row.procurementChoice || plan.action === (row.procurementChoice === "purchase" ? "COMPRA" : "RENTA"))
        && (!plan.category || normalizeEquipmentKey(plan.category) === normalizeEquipmentKey(row.inventoryCategory || row.categoryTitle)));
    const unmatchedReason = !current && !legacyCurrent
      ? "Todavía no hay un cálculo vigente para esta referencia. Espere el resultado o actualice el plan antes de emitir renta o compra."
      : matches.length > 1
        ? "Esta fila coincide con varias referencias del cálculo actual. Revise su identificación antes de emitir renta o compra."
        : "Esta fila no coincide con una referencia del cálculo actual. Revise su vínculo con Contabilidad o actualice el plan.";
    const plan = matches.length === 1 ? matches[0] : { required:null,missing:null,shortage:null,capacity:null,action:"PENDIENTE",
      pending:true,pendingPlan:true,pendingLogistics:false,
      pendingReasonCode:!current && !legacyCurrent ? "plan_unavailable" : matches.length > 1 ? "plan_row_ambiguous" : "plan_row_unmatched",
      reasons:[unmatchedReason],reason:unmatchedReason };
    const pending = equipmentSharedPlanningPending(plan);
    return { ...row, quantity: equipmentKnownPlanningNumber(plan.required) ? Number(plan.required) : row.quantity, sharedPlanning: plan,
      pendingLogistics:plan.pendingLogistics, pendingIdentification:plan.pendingIdentification, pendingClassification:plan.pendingClassification,
      transferApplied: !pending && (plan.action === "TRASIEGO" || Number(plan.reusedUnits)>0), transferRouteCount: !pending ? (plan.selectedTransferIds?.length || (plan.action === "TRASIEGO" ? 1 : 0)) : 0,
      itemType: plan.itemType || row.itemType };
  });
}

function equipmentSharedRenderFingerprint(state) {
  // Workspace emits at the start and end of a GET as well as when data arrives.
  // Only the request's `refreshing` phase can change without rebuilding tables.
  // Include local snapshots and stock so edits and inventory updates never use
  // an old render merely because the remote agenda revision stayed the same.
  const selected = selectedEquipmentEvent();
  const events = equipmentState.events.map(event => event.id === selected?.id
    ? { ...event, ...currentEquipmentEventDraft(), ...captureEquipmentEventSnapshot(), id: event.id } : event);
  return JSON.stringify({
    events,
    planEventIds: equipmentPlanEventIds === null ? null : [...equipmentPlanEventIds].sort(),
    selectedEventId: equipmentState.selectedEventId,
    activeWindow: equipmentState.activeWindow,
    dirty: equipmentSharedWorkspace.dirty,
    saving: equipmentSharedWorkspace.saving,
    inventory: equipmentWarehouseInventoryState.fingerprint,
    revision: state.revision,
    range: state.range,
    plan: state.plan,
    transfers: state.transfers,
    routeEstimates: state.routeEstimates,
    loaded: state.loaded,
    stale: state.stale,
    pending: state.pending,
    lastError: state.lastError
  });
}

function updateEquipmentSharedStatus(state) {
  if (state.lastError) {
    equipmentSharedStatus(state.lastError.message || "No se pudo actualizar la agenda. Sus cuadros se conservan.", true);
  } else if (equipmentSharedWorkspace.saving || state.pending) {
    equipmentSharedStatus("Guardando cambios en la agenda compartida…");
  } else if (state.refreshing) {
    equipmentSharedStatus(equipmentSharedWorkspace.dirty
      ? "Actualizando agenda. Sus cambios sin guardar se conservan."
      : "Actualizando agenda e inventario de Contabilidad…");
  } else if (!state.loaded || state.stale) {
    equipmentSharedStatus("Agenda pendiente de actualizar. Sus cuadros se conservan.");
  } else {
    equipmentSharedStatus(equipmentSharedWorkspace.dirty ? "Cambios sin guardar. Confirme la ventana para actualizar sus reservas." : "Agenda compartida · Inventario sincronizado con Contabilidad de Equipo.");
  }
}

function applyEquipmentSharedState(state) {
  equipmentSharedWorkspace.state = state;
  if (equipmentSharedWorkspace.dirty && equipmentState.selectedEventId) { equipmentPlannerDirtyIds.add(equipmentState.selectedEventId); syncActiveEquipmentEvent(); }
  const current = new Map(equipmentState.events.map(event => [event.id, event]));
  const selected = selectedEquipmentEvent();
  const remote = equipmentEventsInCurrentPlan(state.events).filter(event => window.EquipmentWorkspace.intersects(event, state.range));
  const remoteIds = new Set(state.events.map(event => event.id));
  equipmentState.events = remote.map(event => equipmentPlannerDirtyIds.has(event.id) && current.has(event.id)
    ? current.get(event.id) : event);
  current.forEach(event => {
    if ((!event.updatedAt && !remoteIds.has(event.id)) || (equipmentPlannerDirtyIds.has(event.id) && !equipmentState.events.some(item => item.id === event.id))) {
      equipmentState.events.push(event);
      equipmentPlanEventIds?.add(event.id);
    }
  });
  const refreshed = selectedEquipmentEvent();
  if (selected && refreshed && !equipmentSharedWorkspace.dirty && selected.updatedAt !== refreshed.updatedAt && !equipmentSharedWorkspace.saving) {
    restoreEquipmentEventSnapshot(refreshed);
    populateEquipmentEventFields(refreshed);
  }
  if (selected && !refreshed && !equipmentSharedWorkspace.dirty && !equipmentSharedWorkspace.saving) resetEquipmentWindowDraft();
  const fromInput = equipmentQuery("#equipmentAgendaFrom");
  const toInput = equipmentQuery("#equipmentAgendaTo");
  if (fromInput) fromInput.value = state.range.from;
  if (toInput) toInput.value = state.range.to;
  updateEquipmentSharedStatus(state);
  if (equipmentSharedWorkspace.renderFingerprint !== equipmentSharedRenderFingerprint(state)) renderEquipmentModule();
  awaitEquipmentSharedPurchaseLinks();
}

function equipmentLogisticsPlaceKey(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLocaleLowerCase("es-GT").replace(/\s+/g, " ");
}

function equipmentLogisticsPairKey(route) {
  return JSON.stringify([equipmentLogisticsPlaceKey(route.fromPlace), equipmentLogisticsPlaceKey(route.toPlace)]);
}

function equipmentLogisticsTime(value) {
  if (!value) return "Por definir";
  const literal = String(value);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(literal)) return literal.slice(0, 16).replace("T", " · ");
  return literal;
}

async function showAllEquipmentSharedEvents() {
  if (equipmentSharedDraftBlocksNavigation()) return false;
  const client = equipmentSharedWorkspace.client;
  const current = await client.refresh();
  const events = current.events || [];
  const dates = events.flatMap(event => [event.setupAt || event.startAt || event.date, event.equipmentInAt || event.endAt || event.date])
    .map(value => String(value || "").slice(0, 10)).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)).sort();
  if (!dates.length) { equipmentSharedStatus("Todavía no hay eventos guardados con fechas. Puede agregar un evento personalizado."); return false; }
  client.setRange({ from: dates[0], to: dates.at(-1) });
  equipmentPlanEventIds = null;
  await client.refresh();
  switchEquipmentWindow("summary");
  return true;
}

function renderEquipmentSharedPlan() {
  const host = equipmentQuery("#equipmentSharedRecommendations");
  if (!host) return;
  const state = equipmentSharedWorkspace.state;
  if (!state?.plan || equipmentSharedWorkspace.dirty || equipmentPlanEventIds !== null) {
    host.innerHTML = equipmentSharedWorkspace.dirty || equipmentPlanEventIds !== null ? '<p class="equipment-summary-notice">Puede generar trasiego, renta y compra con los eventos cargados. Los reportes incluyen los datos pendientes; confirme el evento cuando desee reservar equipo.</p>' : "";
    return;
  }
  const rows = state.plan.rows || [];
  const missing = rows.filter(row => Number(row.missing) > 0 && !row.procurementBlocked && !row.pendingIdentification && !row.pendingClassification && ["COMPRA","RENTA"].includes(row.action));
  const pending = rows.filter(row => (row.pendingLogistics || row.pendingIdentification || row.pendingClassification || row.procurementBlocked || ["PENDIENTE","REVISAR"].includes(row.action)) && Number(row.quantity) > 0);
  const physicalConflict = rows.some(row => row.planning?.physicalConflict || Number(row.planning?.mandatoryShortage) > 0);
  const proposed = rows.flatMap(row => (row.transfers || []).filter(route => route.requiresConfirmation !== false && Number(route.quantity) > 0)
    .map(route => ({ ...route, warehouseInventoryId: row.warehouseInventoryId, description: row.description })));
  const confirmed = (state.transfers || []).filter(route => route.status !== "cancelled" && state.events.some(event => event.id === route.toEventId && window.EquipmentWorkspace.intersects(event, state.range)));
  const logistics = state.plan.logistics || {};
  const pairs = logistics.routePairs || [];
  const rentalRoutes = rows.flatMap(row => (row.planning?.rentalRoutes || []).map(route => ({ ...route, description: row.description })));
  const warnings = [...new Set([...(logistics.warnings || []), ...rows.flatMap(row => row.planning?.warnings || [])].map(warning => typeof warning === "string" ? warning : warning.message).filter(Boolean))];
  const drafts = equipmentSharedWorkspace.logisticsDrafts || (equipmentSharedWorkspace.logisticsDrafts = new Map());
  const savedEstimates = new Map((state.routeEstimates || []).map(route => [equipmentLogisticsPairKey(route), route]));
  const rangeText = `${formatEquipmentDate(state.range.from)} al ${formatEquipmentDate(state.range.to)}`;
  host.innerHTML = `<section class="equipment-logistics-plan"><h3>Plan de equipo y logística</h3><p>Período: ${escapeEquipmentHtml(rangeText)}. El resumen reúne los eventos de estas fechas. Use «Ver todos los eventos» para ampliar el período.</p>`
    + `<div class="equipment-plan-overview"><strong>${equipmentState.events.length} eventos en el período · ${state.events.length} guardados en total</strong><span>${missing.filter(row => row.action === "RENTA").length} equipos con renta pendiente</span><span>${missing.filter(row => row.action === "COMPRA").length} equipos o consumibles con compra pendiente</span></div>`
    + (pending.length ? '<p class="equipment-logistics-warning" role="alert">El cálculo está pendiente de completar: hay horarios o equipos sin identificar. No se puede asegurar todavía que el inventario cubra todos los eventos.</p>' : "")
    + (physicalConflict ? '<p class="equipment-logistics-warning" role="alert">Hay una incompatibilidad entre las existencias físicas y las rutas confirmadas. Revise las rutas y los movimientos de bodega antes de utilizar este plan.</p>' : "")
    + (missing.length ? `<div class="equipment-logistics-warning"><strong>Faltantes con las reservas actuales</strong><ul class="equipment-plan-shortages">${missing.map(row => `<li><strong>${escapeEquipmentHtml(row.description)}</strong>: ${Number(row.missing)} por ${row.action === "COMPRA" ? "comprar" : "rentar"}. <small>${escapeEquipmentHtml((row.events || []).map(event => event.place || event.name || event.eventId).join(" · "))}</small></li>`).join("")}</ul><p>Los trasiegos sugeridos sólo reducen estos faltantes después de confirmarlos.</p></div>`
      : !pending.length && !physicalConflict && !(state.plan.invalidTransfers || []).length ? '<p class="equipment-plan-ready">El inventario cubre las reservas guardadas de este período con la logística actualmente confirmada.</p>' : "")
    + (rows.some(row => row.planning) ? `<details class="equipment-logistics-analysis" open><summary>Comparación del plan de trasiego y renta</summary><p>Se comparan horarios, lugares y existencias físicas. El plan busca reducir la renta y, entre alternativas equivalentes, el tiempo de traslado. Cada unidad se asigna a una sola cadena de eventos. Las rutas estimadas requieren revisar sus tiempos; no se consulta tráfico real.</p><div class="equipment-logistics-table-scroll"><table><thead><tr><th>Equipo</th><th>Total solicitado</th><th>Unidades necesarias con reservas actuales</th><th>Capacidad propia</th><th>Renta con el plan sugerido</th><th>Decisión</th></tr></thead><tbody>${rows.map(row => {
      const planning = row.planning;
      const rent = planning ? Number(planning.rentalPotential) : Number(row.missing);
      const action = pending.includes(row) ? (row.pendingClassification ? "Revisar tipo en Contabilidad" : "Completar datos e identidad") : row.itemType === "consumible" || row.action === "COMPRA" ? `${Number(row.missing) || 0} por comprar` : !planning ? "Revisar identificación o acción elegida" : planning.optimal === false ? "Revisar restricciones antes de confirmar" : rent > 0 ? `Rentar ${rent}${(row.transfers || []).length ? " y confirmar trasiegos" : ""}` : (row.transfers || []).length ? "Confirmar trasiegos propuestos" : "Cubierto";
      return `<tr><td><strong>${escapeEquipmentHtml(row.description)}</strong><small>${escapeEquipmentHtml(row.category || "")}</small></td><td>${Number(row.quantity) || 0}</td><td>${Number(row.required) || 0}</td><td>${Number(row.capacity) || 0}</td><td>${row.itemType === "consumible" || row.action === "COMPRA" ? "No aplica" : planning ? escapeEquipmentHtml(rent) : "Pendiente"}</td><td>${escapeEquipmentHtml(action)}</td></tr>`;
    }).join("")}</tbody></table></div></details>` : "")
    + (warnings.length ? `<ul class="equipment-logistics-warnings" role="alert">${warnings.map(warning => `<li>${escapeEquipmentHtml(warning)}</li>`).join("")}</ul>` : "")
    + (pairs.length ? `<details class="equipment-logistics-times"${equipmentSharedWorkspace.logisticsTimesOpen ? " open" : ""}><summary>Revisar tiempos entre lugares (${pairs.length} trayectos)</summary><p>Indique minutos reales o una estimación conservadora. Marque los trayectos revisados y recalcule. Estos tiempos se conservan durante esta sesión; cada trasiego confirmado guarda sus tiempos de forma permanente.</p><div class="equipment-logistics-pairs">${pairs.map((route, index) => {
      const draft = drafts.get(equipmentLogisticsPairKey(route));
      const saved = savedEstimates.get(equipmentLogisticsPairKey(route));
      const values = draft || saved || route;
      return `<article class="equipment-logistics-pair"><strong>${escapeEquipmentHtml(route.fromPlace || "Lugar por definir")} → ${escapeEquipmentHtml(route.toPlace || "Lugar por definir")}</strong><label>Transporte (min)<input data-logistics-travel="${index}" type="number" min="0" step="1" value="${escapeEquipmentHtml(values.travelMinutes ?? 60)}" /></label><label>Desmontaje y preparación (min)<input data-logistics-handling="${index}" type="number" min="0" step="1" value="${escapeEquipmentHtml(values.handlingMinutes ?? 120)}" /></label><label class="equipment-logistics-check"><input data-logistics-reviewed="${index}" type="checkbox"${(draft ? draft.reviewed : !!saved) ? " checked" : ""} />Revisé estos tiempos</label></article>`;
    }).join("")}</div><button type="button" data-logistics-recalculate>Recalcular plan con los tiempos revisados</button><p data-logistics-error role="alert"></p></details>` : "")
    + (proposed.length ? `<details class="equipment-shared-transfer-options" open><summary>${proposed.length} trasiegos del plan para confirmar</summary>${proposed.map((route, index) => `<div class="equipment-shared-transfer-proposal"><strong>${escapeEquipmentHtml(route.description)} · ${Number(route.quantity)} unidades</strong><p>${escapeEquipmentHtml(route.fromPlace || route.fromEventName || route.fromName || route.fromEventId || "Origen")} → ${escapeEquipmentHtml(route.toPlace || route.toEventName || route.toName || route.toEventId || "Destino")}</p><p>Finalización de origen: ${escapeEquipmentHtml(equipmentLogisticsTime(route.departureAt))}. Montaje de destino: ${escapeEquipmentHtml(equipmentLogisticsTime(route.setupAt))}.</p><p>Transporte: ${Number(route.travelMinutes) || 0} min · Desmontaje y preparación: ${Number(route.handlingMinutes) || 0} min · Margen disponible: ${Number(route.availableMinutes) || 0} min${Number.isFinite(route.slackMinutes) ? ` · Holgura: ${route.slackMinutes} min` : ""}.</p>${route.requiresTimeConfirmation ? `<p class="equipment-logistics-warning">Tiempos estimados: revise el trayecto antes de confirmar. Puede cambiarlos en «Revisar tiempos entre lugares».</p><label class="equipment-logistics-check"><input data-shared-review-transfer="${index}" type="checkbox" />Revisé los tiempos de esta ruta</label>` : '<p>Tiempos revisados para este cálculo.</p>'}<button type="button" data-shared-confirm-transfer="${index}"${route.requiresTimeConfirmation ? " disabled" : ""} data-live-permission="equipment.write">Confirmar trasiego</button></div>`).join("")}</details>` : "")
    + (rentalRoutes.length ? `<details class="equipment-logistics-rental-itinerary"><summary>Traslados necesarios del equipo a rentar (${rentalRoutes.length})</summary><p>La renta calculada supone reutilizar las mismas unidades alquiladas en estas rutas. Coordine con el proveedor la disponibilidad, el transporte y los tiempos. Esta propuesta no aumenta las existencias de bodega ni modifica los reportes confirmados.</p>${rentalRoutes.map(route => `<div class="equipment-shared-transfer-proposal"><strong>${escapeEquipmentHtml(route.description)} · ${Number(route.quantity)} unidades rentadas</strong><p>${escapeEquipmentHtml(route.fromPlace)} → ${escapeEquipmentHtml(route.toPlace)}</p><p>Finaliza en origen: ${escapeEquipmentHtml(equipmentLogisticsTime(route.departureAt))} · Montaje en destino: ${escapeEquipmentHtml(equipmentLogisticsTime(route.setupAt))} · Transporte ${Number(route.travelMinutes) || 0} min · Preparación ${Number(route.handlingMinutes) || 0} min.</p><p>Requiere coordinación con el proveedor${route.requiresTimeConfirmation ? " y revisión de los tiempos estimados" : ""}.</p></div>`).join("")}</details>` : "")
    + (confirmed.length ? `<details><summary>${confirmed.length} trasiegos confirmados</summary>${confirmed.map((route, index) => `<div class="equipment-shared-transfer-proposal"><span>${escapeEquipmentHtml(state.events.find(event => event.id === route.fromEventId)?.place || route.fromEventId)} → ${escapeEquipmentHtml(state.events.find(event => event.id === route.toEventId)?.place || route.toEventId)}</span><button type="button" data-shared-cancel-transfer="${index}" data-live-permission="equipment.write">Cancelar trasiego</button></div>`).join("")}</details>` : "")
    + ((state.plan.invalidTransfers || []).length ? `<div class="equipment-logistics-warning" role="alert"><strong>Hay trasiegos que requieren revisión; no cuentan como disponibilidad.</strong><ul>${state.plan.invalidTransfers.map(route => `<li>${escapeEquipmentHtml(route.message || route.id)}</li>`).join("")}</ul></div>` : "")
    + '</section>';
  const times = host.querySelector(".equipment-logistics-times");
  times?.addEventListener("toggle", () => { equipmentSharedWorkspace.logisticsTimesOpen = times.open; });
  const capturePair = index => {
    const route = pairs[index];
    const draft = { ...route, travelMinutes: host.querySelector(`[data-logistics-travel="${index}"]`)?.value,
      handlingMinutes: host.querySelector(`[data-logistics-handling="${index}"]`)?.value,
      reviewed: !!host.querySelector(`[data-logistics-reviewed="${index}"]`)?.checked };
    drafts.set(equipmentLogisticsPairKey(route), draft);
    return draft;
  };
  host.querySelectorAll("[data-logistics-travel],[data-logistics-handling],[data-logistics-reviewed]").forEach(input => {
    const index = Number(input.dataset.logisticsTravel ?? input.dataset.logisticsHandling ?? input.dataset.logisticsReviewed);
    input.addEventListener("input", () => capturePair(index));
    input.addEventListener("change", () => capturePair(index));
  });
  host.querySelector("[data-logistics-recalculate]")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    try {
      const estimates = pairs.map((_, index) => capturePair(index)).filter(route => route.reviewed).map(route => {
        if (route.travelMinutes === "" || route.handlingMinutes === "") throw new Error("Complete transporte y preparación para los trayectos revisados. El valor 0 es válido.");
        const travelMinutes = Number(route.travelMinutes), handlingMinutes = Number(route.handlingMinutes);
        if (![travelMinutes, handlingMinutes].every(value => Number.isFinite(value) && value >= 0)) throw new Error("Los minutos deben ser números mayores o iguales a cero.");
        return { fromPlace: route.fromPlace, toPlace: route.toPlace, travelMinutes, handlingMinutes };
      });
      button.disabled = true;
      equipmentSharedWorkspace.client.setLogisticsEstimates(estimates);
      await equipmentSharedWorkspace.client.refresh();
      equipmentSharedStatus("Plan recalculado. Confirme los trasiegos elegidos para aplicar las reservas; los reportes usan únicamente rutas confirmadas.");
    } catch (error) {
      const errorHost = host.querySelector("[data-logistics-error]");
      if (errorHost) errorHost.textContent = error.message;
      equipmentSharedStatus(error.message, true); button.disabled = false;
    }
  });
  host.querySelectorAll("[data-shared-review-transfer]").forEach(input => input.addEventListener("change", () => {
    const button = host.querySelector(`[data-shared-confirm-transfer="${input.dataset.sharedReviewTransfer}"]`);
    if (button) button.disabled = !input.checked;
  }));
  host.querySelectorAll("[data-shared-confirm-transfer]").forEach(button => button.addEventListener("click", async () => {
    const index = Number(button.dataset.sharedConfirmTransfer), candidate = proposed[index];
    if (candidate.requiresTimeConfirmation && !host.querySelector(`[data-shared-review-transfer="${index}"]`)?.checked) return;
    button.disabled = true;
    try {
      await equipmentSharedWorkspace.client.confirmTransfer({ ...candidate, items: [{ warehouseInventoryId: candidate.warehouseInventoryId, quantity: candidate.quantity }] });
      await equipmentSharedWorkspace.client.refresh();
      equipmentSharedStatus("Trasiego confirmado. Se recalcularon las reservas y los faltantes con el inventario actual.");
    } catch (error) { equipmentSharedStatus(error.message, true); button.disabled = false; }
  }));
  host.querySelectorAll("[data-shared-cancel-transfer]").forEach(button => button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await equipmentSharedWorkspace.client.cancelTransfer(confirmed[Number(button.dataset.sharedCancelTransfer)]);
      await equipmentSharedWorkspace.client.refresh();
      equipmentSharedStatus("Trasiego cancelado. Las cantidades vuelven a comprobarse con sus horarios.");
    } catch (error) { equipmentSharedStatus(error.message, true); button.disabled = false; }
  }));
}

function equipmentBindSharedInventory(event, options = {}) {
  const sections = (event.sections || []).map(section => ({ ...section, items: (section.items || []).map(raw => {
    const item = { ...(!Array.isArray(raw) && raw || {}), ...normalizeEquipmentItem(raw) };
    if (equipmentPendingProcurementChoice(item)) return item;
    const resolution = window.EquipmentIdentity?.resolve(item,equipmentWarehouseInventoryState.records.map(record=>record.item));
    if (!options.allowPending && Number(item.quantity)>0 && resolution && !resolution.item) throw new Error(`Identifique «${item.description}» o elija renta o compra en Resolver pendientes antes de confirmar el evento.`);
    if (!options.allowPending && Number(item.quantity)>0 && resolution?.item && window.EquipmentIdentity.classification(resolution.item).pending) throw new Error(`Revise el tipo de «${resolution.item.name}» en Contabilidad antes de confirmar el evento.`);
    const matches = equipmentWarehouseRecordsForItem(item, section);
    if (matches.length > 1 && Number(item.quantity) > 0) throw new Error(`El equipo «${item.description}» coincide con varios registros físicos. Seleccione el registro exacto en Personaliza tu Cuadro de Evento.`);
    if (matches.length !== 1) return item;
    const record = matches[0];
    return { ...item, warehouseInventoryId: record.id, inventoryCategory: record.item.category,
      itemType: record.item.itemType || (record.consumable ? "consumible" : "equipo") };
  }) }));
  return { ...event, sections, ...(event.snapshotLocked ? { documentSections: cloneEquipmentSnapshotSections(sections) } : {}) };
}

async function previewEquipmentSharedEvent(event) {
  const range = window.EquipmentWorkspace.weekFor((event.startAt || event.date || event.setupAt).slice(0, 10));
  const response = await fetch("/api/cuadros-equipo/disponibilidad", { method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: equipmentBindSharedInventory(event, {allowPending:true}), ...range,
      routeEstimates: equipmentSharedWorkspace.client?.getState()?.routeEstimates || [] }) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "No se pudo revisar la disponibilidad. Intente nuevamente.");
  return payload;
}

function equipmentPurchaseLinkDescriptionKey(value) {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function equipmentEventWithReceivedPurchases(event) {
  let changed = false;
  const sections = (event.sections || []).map(section => ({ ...section, items: (section.items || []).map(raw => {
    const item = { ...(!Array.isArray(raw) && raw || {}), ...normalizeEquipmentItem(raw) };
    if (!item.id || item.procurementPreference === "purchase" || (item.procurementChoice !== "purchase" && !item.warehouseInventoryId)) return raw;
    const matches = equipmentWarehouseInventoryState.records.filter(record => (record.item.equipmentPurchaseLinks || []).some(link =>
      link.eventId === event.id && link.itemId === item.id && equipmentPurchaseLinkDescriptionKey(link.description) === equipmentPurchaseLinkDescriptionKey(item.description)
      && Number(link.receivedQuantity) > 0 && link.requestId));
    if (matches.length !== 1) return raw;
    const record = matches[0];
    const linked = { ...item, procurementPreference: "purchase", warehouseInventoryId: record.id, inventoryCategory: record.item.category,
      itemType: record.item.itemType || (record.consumable ? "consumible" : "equipo") };
    delete linked.procurementChoice;
    changed = true;
    return linked;
  }) }));
  return changed ? { ...event, snapshotLocked: true, sections, documentSections: cloneEquipmentSnapshotSections(sections) } : null;
}

function awaitEquipmentSharedPurchaseLinks() {
  const shared = equipmentSharedWorkspace;
  if (!shared.enabled || !shared.client || !shared.state?.loaded || shared.dirty || shared.saving || shared.purchaseSyncPromise || equipmentPlanEventIds?.size === 0) return shared.purchaseSyncPromise;
  shared.purchaseSyncPromise = Promise.resolve().then(async () => {
    let changed = false;
    for (const event of [...shared.state.events]) {
      if (shared.dirty || shared.saving) break;
      const updated = equipmentEventWithReceivedPurchases(event);
      if (!updated) continue;
      await shared.client.save(updated);
      changed = true;
    }
    if (changed) {
      await shared.client.refresh();
      equipmentSharedStatus("Compra recibida y vinculada al inventario real de Contabilidad. Se recalcularon los faltantes.");
    }
  }).catch(error => equipmentSharedStatus(`La compra está registrada en bodega. Falta actualizar su evento: ${error.message}`, true))
    .finally(() => { shared.purchaseSyncPromise = null; });
  return shared.purchaseSyncPromise;
}

async function persistEquipmentSharedEvent(event, options = {}) {
  if (equipmentSharedWorkspace.saving) throw new Error("Hay un guardado en curso. Espere un momento.");
  equipmentSharedWorkspace.saving = true;
  try {
    equipmentPlanEventIds?.add(event.id);
    const saved = await equipmentSharedWorkspace.client.save(equipmentBindSharedInventory({ ...event, snapshotLocked: true }));
    equipmentPlannerDirtyIds.delete(saved.id);
    equipmentSharedWorkspace.dirty = false;
    const localDrafts = equipmentState.events.filter(item => item.id !== saved.id && (!item.updatedAt || equipmentPlannerDirtyIds.has(item.id)));
    const range = window.EquipmentWorkspace.weekFor((saved.startAt || saved.date || saved.setupAt).slice(0, 10));
    if (!window.EquipmentWorkspace.intersects(saved, equipmentSharedWorkspace.client.getState().range)) equipmentSharedWorkspace.client.setRange(range);
    equipmentState.events = equipmentEventsInCurrentPlan(equipmentSharedWorkspace.client.visibleEvents()).map(item => localDrafts.find(local => local.id === item.id) || item);
    localDrafts.forEach(item => { if (!equipmentState.events.some(existing => existing.id === item.id)) equipmentState.events.push(item); });
    equipmentState.selectedEventId = saved.id;
    restoreEquipmentEventSnapshot(saved);
    populateEquipmentEventFields(saved);
    equipmentState.activeWindow = "review";
    if (options.clearAfterSave) resetEquipmentWindowDraft();
    invalidateEquipmentRentalPreview();
    await equipmentSharedWorkspace.client.refresh().catch(error => equipmentSharedStatus(error.message, true));
    renderEquipmentModule();
    renderEquipmentSharedPlan();
    const status = equipmentQuery("#equipmentSaveStatus");
    if (status) status.textContent = "Evento guardado y reservado. Disponible en Revisión de Equipo y Resumen de Equipo.";
    return saved;
  } finally { equipmentSharedWorkspace.saving = false; }
}

async function saveEquipmentSharedWindow(options = {}) {
  const current = selectedEquipmentEvent();
  const event = { ...(current || {}), ...currentEquipmentEventDraft(), ...captureEquipmentEventSnapshot(),
    id: current?.id || createEquipmentWarehouseDispatchId(),
    warehouseDispatchId: current?.warehouseDispatchId || equipmentState.draftWarehouseDispatchId };
  await persistEquipmentSharedEvent(event, options);
  return true;
}

function equipmentPersonalizedServiceGroups() {
  const groups = [{ id: "personalizados", label: "Personalizados" }];
  equipmentServiceGroups.forEach(group => {
    const id = equipmentCatalogGroupId(group);
    if (id && !groups.some(existing => existing.id === id)) groups.push({ id, label: group.label || id });
  });
  return groups;
}

async function saveEquipmentPersonalizedService(template) {
  const response = await fetch("/api/cuadros-equipo/servicios-personalizados", { method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ baseCatalogVersion: equipmentCatalogBaseVersion, template }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "No se pudo guardar el nuevo tipo de servicio. El cuadro se conserva.");
  const id = data.serviceId || template.id;
  const patch = data.services ? data : { baseCatalogVersion: equipmentCatalogBaseVersion,
    services: data.service ? { [id]: data.service } : {}, groups: data.groups,
    serviceRevisions: data.serviceRevisions || (data.serviceRevision ? { [id]: data.serviceRevision } : {}) };
  applyEquipmentCatalogOverrides(patch);
  populateNativeEquipmentServiceSelect();
  return { ...data, serviceId: id };
}

async function savePersonalizedEquipmentEvent(event) {
  const sections = cloneEquipmentSnapshotSections(event.sections || []);
  if (!sections.some(section => section.items.length)) throw new Error("Agregue al menos una línea de equipo.");
  let savedTemplate = null;
  if (event.serviceTemplate) savedTemplate = await saveEquipmentPersonalizedService(event.serviceTemplate);
  const { serviceTemplate, ...eventData } = event;
  try {
    const saved = await persistEquipmentSharedEvent({ ...eventData, id: event.id || createEquipmentWarehouseDispatchId(),
      ...(savedTemplate ? { reusableServiceId: savedTemplate.serviceId } : {}),
      warehouseDispatchId: event.warehouseDispatchId || `salida-${event.id || createEquipmentWarehouseDispatchId()}`,
      serviceIds: [], serviceId: "", serviceName: event.type || event.name || "Cuadro personalizado",
      documentSections: sections, documentServiceName: event.type || event.name || "Cuadro personalizado", sections,
      manualMainItems: [], manualMainSections: [], manualExtras: [], selectedExtraIds: [],
      itemOverrides: [], sectionAddedItems: [], removedItemIds: [] });
    if (savedTemplate) {
      const status = equipmentQuery("#equipmentSaveStatus");
      if (status) status.textContent = "Nuevo tipo de servicio guardado permanentemente y evento cargado. Puede volver a elegirlo en Tipo de Servicio.";
    }
    return saved;
  } catch (error) {
    if (savedTemplate) throw new Error(`El tipo de servicio ya quedó guardado. No se pudo cargar el evento: ${error.message}. Reintente Cargar; no se duplicará el servicio.`);
    throw error;
  }
}

function importEquipmentServicesForOnce(payload) {
  if (payload?.verification?.complete !== true || !Array.isArray(payload.services) || !payload.services.length) {
    throw new Error("No se pudieron verificar todos los cuadros del archivo. Vuelva a revisar la importación.");
  }
  if (typeof window.liveEquipmentPlanner?.importEvents !== "function") {
    throw new Error("No está disponible la conexión con los borradores. Vuelva a abrir Requerimiento de Equipo.");
  }
  const clone = value => JSON.parse(JSON.stringify(value));
  const source = clone(payload.source || {});
  const sourceCells = clone(payload.sourceCells || []);
  const documentLines = clone(payload.documentLines || []);
  const events = payload.services.map((service, serviceIndex) => {
    const prefix = `service-once-${serviceIndex + 1}`;
    const originalSections = [...(service.mainSections || []), ...(service.extras || [])];
    const sections = originalSections.map((section, sectionIndex) => {
      const id = `${prefix}-section-${sectionIndex + 1}`;
      const rows = clone(section.rows || []).map(row => ({ ...row,
        ...(row.type === "item" && Number.isInteger(row.itemIndex) ? { sourceItemIndex: row.itemIndex } : {}) }));
      const items = (section.items || []).map((raw, itemIndex) => {
        const item = normalizeEquipmentItem(raw);
        const row = rows.find(entry => entry.type === "item" && (entry.sourceItemIndex ?? entry.itemIndex) === itemIndex);
        return { ...item, id: `${id}-item-${itemIndex + 1}`, sourceItemIndex: itemIndex,
          ...(Array.isArray(row?.notes) && !Array.isArray(item.notes) ? { notes: clone(row.notes) } : {}),
          ...(Array.isArray(row?.cells) && !Array.isArray(item.sourceCells) ? { sourceCells: clone(row.cells) } : {}) };
      });
      return { ...clone(section), id, documentSection: true, rows, items,
        importSource: { ...clone(section.importSource || {}), authoritative: true, oneTime: true } };
    });
    const notes = Array.isArray(service.notes) ? clone(service.notes) : service.notes === undefined || service.notes === null || service.notes === "" ? [] : [clone(service.notes)];
    const noteDescriptions = notes.map(note => typeof note === "object" && note !== null ? String(note.text ?? note.description ?? JSON.stringify(note)) : String(note));
    if (notes.length) sections.push({ id: `${prefix}-notes`, title: "Observaciones del cuadro", items: [], notes: noteDescriptions,
      rows: noteDescriptions.map(description => ({ type: "note", description })),
      documentSection: true, importSource: { authoritative: true, oneTime: true } });
    if (!sections.some(section => section.items.length)) throw new Error(`Cuadro ${serviceIndex + 1}: agregue al menos una línea de equipo. La cantidad 0 es válida.`);
    const refs = new Set([...(service.sourceRefs || []), ...sections.flatMap(section => (section.rows || []).flatMap(row => row.sourceRefs || (row.cells || []).map(cell => cell.ref)))].filter(Boolean));
    const ownCells = sourceCells.filter(cell => refs.has(cell.ref));
    const serviceCells = ownCells.length ? ownCells : clone(service.sourceCells || sections.flatMap(section => (section.rows || []).flatMap(row => row.cells || [])));
    const name = String(service.name || `Cuadro ${serviceIndex + 1}`).trim();
    return { name, type: name, place: "", date: "", setupAt: "", startAt: "", endAt: "", teardownAt: "", equipmentInAt: "",
      status: "draft", pendingLogistics: true, snapshotLocked: true, serviceIds: [], serviceId: "", serviceName: name,
      documentServiceName: name, sections, documentSections: cloneEquipmentSnapshotSections(sections), sourceCells: clone(serviceCells),
      sourceImport: { ...source, sheet: String(service.sourceSheet || "Archivo"), block: serviceIndex + 1,
        sourceBlockKey: prefix, sourceServiceName: String(service.sourceName || service.name || ""), usage: "once",
        sourceCells: clone(serviceCells), fileSourceCells: sourceCells, documentLines,
        ...(notes.length ? { sourceServiceNotes: notes } : {}),
        verification: clone(payload.verification) } };
  });
  const result = window.liveEquipmentPlanner.importEvents(events);
  switchEquipmentWindow("summary");
  return result;
}

async function cancelEquipmentSharedEvent(eventId) {
  const event = equipmentState.events.find(item => item.id === eventId);
  if (!event || equipmentSharedWorkspace.saving) return false;
  if (!event.updatedAt) { equipmentPlannerDirtyIds.delete(eventId); removeEquipmentEventById(eventId, { localOnly: true }); return true; }
  if (equipmentSharedWorkspace.dirty && equipmentState.selectedEventId && eventId !== equipmentState.selectedEventId) {
    equipmentSharedStatus("Confirme o conserve el borrador activo antes de cancelar un evento reservado.", true);
    return false;
  }
  if (!window.confirm("¿Cancelar este evento y liberar sus reservas? El historial del inventario se conservará.")) return false;
  try {
    await equipmentSharedWorkspace.client.cancel(event);
    equipmentSharedWorkspace.dirty = false;
    removeEquipmentEventById(eventId, { localOnly: true });
    await equipmentSharedWorkspace.client.refresh();
    equipmentSharedStatus("Evento cancelado. Sus reservas fueron liberadas.");
    return true;
  } catch (error) { equipmentSharedStatus(error.message, true); return false; }
}

async function initEquipmentSharedWorkspace() {
  if (!window.EquipmentWorkspace || !window.EquipmentEventPersonalizer || !window.EquipmentExtrasLibrary || !equipmentQuery("#equipmentPersonalizeEventButton")) return;
  equipmentSharedWorkspace.enabled = true;
  equipmentSharedWorkspace.client = window.EquipmentWorkspace.create({ onState: applyEquipmentSharedState });
  equipmentSharedWorkspace.personalizer = window.EquipmentEventPersonalizer.init({
    openerId: "equipmentPersonalizeEventButton", inventory: equipmentSharedInventoryRecords,
    serviceGroups: equipmentPersonalizedServiceGroups,
    beforeOpen: equipmentSharedBeforeOpen, onPreview: previewEquipmentSharedEvent, onCommit: savePersonalizedEquipmentEvent,
    onDraft: event => window.liveEquipmentPlanner.importEvents([event]),
    onImportFile: (file, context) => {
      if (context?.isCurrent && !context.isCurrent()) return null;
      const importer = equipmentSharedWorkspace.batchImport;
      if (!importer?.openFile) throw new Error("No se pudo abrir la lectura del archivo. Vuelva a abrir Requerimiento de Equipo.");
      return importer.openFile(file);
    },
    onSummary: () => switchEquipmentWindow("summary"),
    onError: error => equipmentSharedStatus(error.message, true)
  });
  equipmentSharedWorkspace.extras = window.EquipmentExtrasLibrary.init({
    openerId: "equipmentExtrasLibraryButton", inventory: () => equipmentWarehouseInventoryState.records,
    inventoryReady: () => equipmentWarehouseInventoryState.loaded,
    onAdd: async item => {
      if (!currentEquipmentService()) throw new Error("Seleccione un servicio o cargue su cuadro personalizado antes de agregar extras.");
      equipmentState.manualExtras.push({ ...item, id: `extra-biblioteca-${Date.now()}-${equipmentExtraCounter++}`, editable: true, manual: true });
      equipmentSharedWorkspace.dirty = true;
      syncActiveEquipmentEvent();
      renderEquipmentModule();
      equipmentSharedStatus("Extra agregado al cuadro. Guarde la ventana para reservar su cantidad.");
    }
  });
  const markDirty = event => {
    const target = event.target;
    if (target?.closest?.("#requerimientoEquipoPage") && !target.closest("dialog,#equipmentCatalogEditor")
        && !target.id?.startsWith("equipmentAgenda") && target.id !== "equipmentSummarySearch"
        && !target.matches?.("[data-equipment-rental-field],.equipment-observation-input")
        && !target.closest?.("#equipmentSharedRecommendations")) {
      equipmentSharedWorkspace.dirty = true;
      equipmentSharedStatus("Cambios sin guardar. Confirme la ventana para actualizar sus reservas.");
    }
  };
  document.addEventListener("input", markDirty);
  document.addEventListener("change", markDirty);
  const updateRange = async () => {
    if (equipmentSharedWorkspace.dirty && equipmentState.selectedEventId) { equipmentSharedStatus("Guarde los cambios de la ventana antes de cambiar de período.", true); return; }
    try {
      equipmentSharedWorkspace.client.setRange({ from: equipmentQuery("#equipmentAgendaFrom").value, to: equipmentQuery("#equipmentAgendaTo").value });
      equipmentPlanEventIds = null;
      await equipmentSharedWorkspace.client.refresh();
    } catch (error) { equipmentSharedStatus(error.message, true); }
  };
  equipmentQuery("#equipmentAgendaFrom")?.addEventListener("change", updateRange);
  equipmentQuery("#equipmentAgendaTo")?.addEventListener("change", updateRange);
  equipmentQuery("#equipmentRefreshAgendaButton")?.addEventListener("click", () => equipmentSharedBeforeOpen().catch(error => equipmentSharedStatus(error.message, true)));
  equipmentQuery("#equipmentAgendaAllButton")?.addEventListener("click", () => showAllEquipmentSharedEvents().catch(error => equipmentSharedStatus(error.message, true)));
  equipmentQuery("#equipmentShowPendingOnly")?.addEventListener("change", () => renderEquipmentModule());
  equipmentQuery("#equipmentRegisterPurchaseButton")?.addEventListener("click", () => {
    const items = equipmentProcurementReportRows("purchase").map(row => ({ ...row, quantity: row.missing, warehouseInventoryId: row.inventorySourceItem?.warehouseInventoryId || row.warehouseInventoryId, inventoryCategory: row.categoryTitle || "Compras", procurementChoice: "purchase" }));
    if (!items.length) { equipmentSharedStatus("No hay compras pendientes en este período."); return; }
    sendEquipmentPurchaseRequest(items);
  });
  await waitForEquipmentAuthenticatedApp();
  if (!equipmentHasModuleAccess()) return;
  await equipmentSharedWorkspace.client.refresh().catch(error => equipmentSharedStatus(error.message, true));
  equipmentSharedWorkspace.refreshTimer = window.setInterval(() => {
    const page = equipmentQuery("#requerimientoEquipoPage");
    if (page?.classList.contains("is-active") && !equipmentSharedWorkspace.saving) equipmentSharedWorkspace.client.refresh().catch(error => equipmentSharedStatus(error.message, true));
  }, 10000);
}

function initEquipmentPlannerBridge() {
  if (!window.EquipmentPlanner) return;
  const clone = value => JSON.parse(JSON.stringify(value));
  function plannerEvents() {
    const selected = selectedEquipmentEvent();
    const snapshots = equipmentState.events.map(event => event.id === selected?.id
      ? { ...event, ...currentEquipmentEventDraft(), ...captureEquipmentEventSnapshot(), id:event.id } : event);
    if (!snapshots.length && currentEquipmentService()) snapshots.push({ ...currentEquipmentEventDraft(), ...captureEquipmentEventSnapshot(), id:"planner-current-draft" });
    return clone(snapshots.filter(event => (event.sections || []).some(section => (section.items || []).length))).map(event => ({ ...event, sections:event.sections.map(section=>({...section,items:section.items.map(item=>{
      if (!Array.isArray(item) && item.procurementChoice === "save" && !equipmentPendingProcurementChoice(item)) {const next={...item};delete next.procurementChoice;return next;}return item;
    })})) }));
  }
  function importEvents(rawEvents, options = {}) {
    if (equipmentSharedWorkspace.saving) throw new Error("Espere a que termine el guardado actual.");
    if (!Array.isArray(rawEvents) || !rawEvents.length) throw new Error("No hay eventos para cargar.");
    const pool = [...equipmentState.events];
    const changes = [];
    const decisions = Array.isArray(options.decisions) ? options.decisions : [];
    const events = rawEvents.map((raw, index) => {
      const rawSections = raw.sections || raw.documentSections || [];
      if (!Array.isArray(rawSections)) throw new Error("Las secciones del evento no son válidas.");
      rawSections.forEach(section => (section.items || []).forEach(rawItem => {
        const quantity = Array.isArray(rawItem) ? rawItem[0] : rawItem.quantity;
        const description = Array.isArray(rawItem) ? rawItem[1] : rawItem.description;
        if (!["string","number"].includes(typeof quantity) || String(quantity).trim() === "" || !Number.isFinite(Number(quantity)) || Number(quantity)<0 || !String(description || "").trim()) throw new Error("Hay una cantidad o descripción pendiente. Corrija el archivo antes de cargarlo; no se omitió ninguna línea.");
      }));
      const sections = cloneEquipmentSnapshotSections(rawSections);
      if (!sections.some(section => section.items.length)) throw new Error("Cada evento debe contener al menos una línea de equipo.");
      sections.forEach(section => section.items.forEach(item => {
        if (item.quantity === null || item.quantity === undefined || String(item.quantity).trim() === "" || !Number.isFinite(Number(item.quantity)) || Number(item.quantity)<0 || !String(item.description || "").trim()) throw new Error("Hay una cantidad o descripción pendiente. Corrija el archivo antes de cargarlo; no se omitió ninguna línea.");
      }));
      const identity = window.EquipmentImportIdentity;
      const source = raw.sourceImport;
      const match = identity?.match ? identity.match(raw, pool) : (() => {
        const exact = source?.sha256 && pool.find(event => event.status !== "cancelled" && event.sourceImport?.sha256 === source.sha256 && event.sourceImport?.sheet === source.sheet && event.sourceImport?.block === source.block);
        return {kind:exact?"exact":"none",matches:exact?[exact]:[]};
      })();
      if (match.kind === "exact") return match.matches[0];
      const decision = decisions.find(entry => entry.index === index);
      let replaced = null;
      let independentFromEventId = "";
      if (match.kind !== "none") {
        if (!decision || !["reuse", "replace", "separate"].includes(decision.action)) throw new Error("Este cuadro coincide con un evento cargado. Elija conservarlo, reemplazarlo o crear uno independiente antes de continuar.");
        const existing = match.matches.find(event => event.id === decision.existingEventId);
        if (!existing) throw new Error("El evento elegido cambió. Revise nuevamente las coincidencias antes de importar.");
        if (decision.action === "reuse") return existing;
        if (decision.action === "replace") replaced = existing;
        if (decision.action === "separate") independentFromEventId = existing.id;
      }
      const event = { ...clone(raw), id:replaced?.id || createEquipmentWarehouseDispatchId(), warehouseDispatchId:replaced?.warehouseDispatchId || createEquipmentWarehouseDispatchId(), status:"draft",
        snapshotLocked:true, sections, documentSections:cloneEquipmentSnapshotSections(sections),
        serviceIds:[],serviceId:"",serviceName:raw.type || raw.name || "Evento personalizado",documentServiceName:raw.type || raw.name || "Evento personalizado",
        selectedExtraIds:[],manualMainItems:[],manualMainSections:[],manualExtras:[],itemOverrides:[],sectionAddedItems:[],removedItemIds:[] };
      if (independentFromEventId) event.sourceImport = { ...event.sourceImport,
        independentEventDecision: { action: "separate", existingEventId: independentFromEventId } };
      delete event.updatedAt; delete event.createdAt;
      if (replaced?.updatedAt) event.updatedAt=replaced.updatedAt;
      if (replaced?.createdAt) event.createdAt=replaced.createdAt;
      changes.push({event,replaced});
      if (replaced) pool[pool.indexOf(replaced)] = event; else pool.push(event);
      return event;
    });
    if (equipmentState.selectedEventId) { if(equipmentSharedWorkspace.dirty)equipmentPlannerDirtyIds.add(equipmentState.selectedEventId); syncActiveEquipmentEvent(); }
    let addedCount = 0;
    let replacedCount = 0;
    changes.forEach(({event,replaced}) => {
      if(replaced){equipmentState.events[equipmentState.events.findIndex(existing=>existing.id===replaced.id)]=event;replacedCount++;}
      else {equipmentState.events.push(event);addedCount++;}
      equipmentPlannerDirtyIds.add(event.id);
    });
    includeEquipmentPlanEvents(events);
    const dates = events.flatMap(event => [event.setupAt, event.startAt, event.endAt, event.equipmentInAt, event.date])
      .map(value => String(value || "").slice(0, 10)).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)).sort();
    if (dates.length) {
      const range = { from: dates[0], to: dates.at(-1) };
      for (const [id, value] of [["#equipmentAgendaFrom", range.from], ["#equipmentAgendaTo", range.to]]) { const input = equipmentQuery(id); if (input) input.value = value; }
      equipmentSharedWorkspace.client?.setRange?.(range);
    }
    invalidateEquipmentRentalPreview(); equipmentState.summaryTransferEnabled=false;equipmentState.summaryTransferAutomatic=false;
    loadEquipmentEvent(events[0].id,"summary");equipmentSharedWorkspace.dirty=true;
    const uniqueEvents=[...new Map(events.map(event=>[event.id,event])).values()];
    const status=equipmentQuery("#equipmentSaveStatus");if(status)status.textContent=`${addedCount} eventos nuevos · ${replacedCount} reemplazados · ${uniqueEvents.length-addedCount-replacedCount} ya estaban cargados. Los cuadros se conservan sin duplicar filas; no se registraron reservas.`;
    return {count:uniqueEvents.length, addedCount, replacedCount, reusedCount:uniqueEvents.length-addedCount-replacedCount, events:clone(uniqueEvents)};
  }
  const bridge = {
    events:plannerEvents,
    inventory:()=>equipmentWarehouseInventoryState.records,
    range:()=>({from:equipmentQuery("#equipmentAgendaFrom")?.value || "",to:equipmentQuery("#equipmentAgendaTo")?.value || ""}),
    transferOptions:()=>({routeEstimates:clone(equipmentSharedWorkspace.state?.routeEstimates || [])}),
    isSaving:()=>equipmentSharedWorkspace.saving,
    onPlanChange:()=>{
      const table=equipmentQuery("#equipmentInventoryTable");
      if(table){table.innerHTML=tableForEquipmentInventory(equipmentFilterSummaryRows(equipmentRowsSummary()),true);bindEquipmentInventoryInputs();}
      renderEquipmentSummaryTransferNotice();
      renderEquipmentSummaryDateNotice();
    },
    updateEventDetails:patches=>{
      if(equipmentSharedWorkspace.saving)throw new Error("Espere a que termine el guardado actual.");
      if(!Array.isArray(patches))throw new Error("Los horarios del plan no son válidos.");
      const currentDrafts=new Map(plannerEvents().map(event=>[event.id,event]));
      if(new Set(patches.map(patch=>patch?.id)).size!==patches.length)throw new Error("Hay eventos repetidos en los cambios del plan.");
      const checked=patches.map(patch=>{
        const event=equipmentState.events.find(entry=>entry.id===patch.id);
        if(!event)throw new Error("Un evento del plan ya no está cargado. Vuelva a generar el listado.");
        const fields={place:String(patch.place||'').trim(),setupApplies:patch.setupApplies!==false};
        const clearLocation=Object.hasOwn(patch,'mapUrl')&&String(patch.mapUrl||'').trim()!==String(event.mapUrl||'').trim();
        if(Object.hasOwn(patch,'mapUrl')){
          const location=window.EquipmentLocation;
          if(typeof location?.normalizeEventLocation!=='function')throw new Error('No se pudo revisar la ubicación de Maps. Actualice la página y reintente.');
          const normalized=location.normalizeEventLocation({...(clearLocation?{}:{location:event.location,coordinates:event.coordinates}),mapUrl:patch.mapUrl});
          fields.mapUrl=normalized.mapUrl;
          if(normalized.location)fields.location=normalized.location;
        }
        if(patch.date){if(!/^\d{4}-\d{2}-\d{2}$/.test(patch.date))throw new Error("La fecha del evento no es válida.");fields.date=patch.date;}
        for(const field of ['setupAt','startAt','endAt','teardownAt','equipmentInAt']){
          if(field==='teardownAt'&&!Object.hasOwn(patch,field))continue;
          const value=String(patch[field]||'');
          if(value&&!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value))throw new Error("Hay un horario no válido. Revise el evento antes de aplicar.");
          fields[field]=value;
        }
        if(Object.hasOwn(patch,'sections')||Object.hasOwn(patch,'planEquipmentChanges')){
          const helper=window.EquipmentDraftSubstitutions;
          if(typeof helper?.validatePatch!=='function')throw new Error('No se pudo revisar la sustitución. Actualice la página antes de aplicar.');
          Object.assign(fields,helper.validatePatch(currentDrafts.get(event.id)||event,patch,equipmentWarehouseInventoryState.records));
        }
        if(Object.hasOwn(patch,'equipmentDeliveryPlan')){
          const helper=window.EquipmentDraftTransfers;
          if(typeof helper?.validateDeliveryPlan!=='function')throw new Error('No se pudo revisar la entrega por etapas. Actualice la página.');
          fields.equipmentDeliveryPlan=helper.validateDeliveryPlan({...currentDrafts.get(event.id),...fields},patch.equipmentDeliveryPlan,equipmentWarehouseInventoryState.records);
        }
        return {event,fields,clearLocation};
      });
      if(equipmentState.selectedEventId)syncActiveEquipmentEvent();
      checked.forEach(({event,fields,clearLocation})=>{if(clearLocation){delete event.location;delete event.coordinates;}Object.assign(event,fields);equipmentPlannerDirtyIds.add(event.id);});
      const selected=selectedEquipmentEvent();if(selected){restoreEquipmentEventSnapshot(selected);populateEquipmentEventFields(selected);}
      equipmentSharedWorkspace.dirty=true;
      const dates=equipmentState.events.flatMap(event=>[event.setupAt,event.startAt,event.endAt,event.equipmentInAt,event.date]).map(value=>String(value||'').slice(0,10)).filter(value=>/^\d{4}-\d{2}-\d{2}$/.test(value)).sort();
      if(dates.length){const range={from:dates[0],to:dates.at(-1)};for(const [id,value]of [["#equipmentAgendaFrom",range.from],["#equipmentAgendaTo",range.to]]){const input=equipmentQuery(id);if(input)input.value=value;}equipmentSharedWorkspace.client?.setRange?.(range);}
      invalidateEquipmentRentalPreview();renderEquipmentModule();
    },
    importEvents,
    afterImport: async (mode, context = {}) => {
      switchEquipmentWindow("summary");
      if (mode === "transfer") {
        const outcome=await openEquipmentDraftTransferSelector();
        if(outcome?.ok===false)throw new Error(outcome.message);
        return outcome;
      }
      if (mode === "rent" || mode === "purchase" || mode === "transfer") {
        const importedEvents = context.result?.events || context.events || null;
        const current = new Map(plannerEvents().map(event => [event.id, event]));
        const events = importedEvents ? importedEvents.map(event => current.get(event.id)).filter(event => event && event.status !== "cancelled") : null;
        if (events && !events.length) throw new Error("Los eventos de este archivo ya no están cargados. Abra el resumen o vuelva a cargar el archivo para generar sus reportes.");
        const outcome = await equipmentPlannerInstance.download(mode, undefined, events);
        if (outcome?.ok === false) throw new Error(outcome.message);
        return outcome;
      }
    },
    openEvent:id=>{ if(loadEquipmentEvent(id))equipmentQuery("#equipmentEventPlace")?.scrollIntoView?.({behavior:"smooth",block:"center"}); },
    confirmEvent:()=>saveCurrentEquipmentWindowWithExtraChoices(),
    reviewClassification:itemId=>{ if(equipmentState.selectedEventId){if(equipmentSharedWorkspace.dirty)equipmentPlannerDirtyIds.add(equipmentState.selectedEventId);syncActiveEquipmentEvent();}window.location.hash="contabilidad-equipo";document.dispatchEvent(new CustomEvent("live:review-inventory-classification",{detail:{itemId}})); },
    chooseProcurement:(sources,choice)=>{
      if(!["rent","purchase"].includes(choice))throw new Error("Seleccione renta o compra.");
      if(equipmentState.selectedEventId)syncActiveEquipmentEvent();
      const patches=sources.map(source=>{
        const event=equipmentState.events.find(event=>event.id===source.eventId);
        const raw=event?.sections?.[source.sectionIndex]?.items?.[source.itemIndex],item=raw?{...(Array.isArray(raw)?{}:raw),...normalizeEquipmentItem(raw)}:null;
        if(!event||!item||equipmentInventoryCanonicalKey(item.description)!==equipmentInventoryCanonicalKey(source.description))throw new Error("El cuadro cambió. Revise la línea nuevamente.");
        return {event,item,source};
      });
      patches.forEach(({event,item,source})=>{
        delete item.warehouseInventoryId;delete item.inventoryIdentityConfirmed;delete item.inventoryIngressReceipts;
        item.procurementChoice=choice;event.sections[source.sectionIndex].items[source.itemIndex]=item;
        event.snapshotLocked=true;event.documentSections=cloneEquipmentSnapshotSections(event.sections);equipmentPlannerDirtyIds.add(event.id);
      });
      const selected=selectedEquipmentEvent();if(selected){restoreEquipmentEventSnapshot(selected);populateEquipmentEventFields(selected);equipmentSharedWorkspace.dirty=equipmentPlannerDirtyIds.has(selected.id);}
      invalidateEquipmentRentalPreview();renderEquipmentModule();
    },
    bindIdentity:(sources,itemId)=>{
      if(equipmentState.selectedEventId)syncActiveEquipmentEvent();
      const stock=equipmentWarehouseInventoryState.recordsById.get(String(itemId));if(!stock)throw new Error("El equipo ya no está disponible en el inventario actual.");
      const patches=sources.map(source=>{
        const event=equipmentState.events.find(event=>event.id===source.eventId);
        const rawItem=event?.sections?.[source.sectionIndex]?.items?.[source.itemIndex];
        const item=rawItem ? { ...(Array.isArray(rawItem)?{}:rawItem), ...normalizeEquipmentItem(rawItem) } : null;
        if(!event || !item || equipmentInventoryCanonicalKey(item.description)!==equipmentInventoryCanonicalKey(source.description))throw new Error("El cuadro cambió. Revise nuevamente la línea antes de vincularla.");
        return {event,item,source};
      });
      patches.forEach(({event,item,source})=>{
        event.sections[source.sectionIndex].items[source.itemIndex]=item;
        item.warehouseInventoryId=stock.id;item.inventoryCategory=stock.item.category;item.itemType=stock.item.itemType || (stock.consumable?"consumible":"equipo");
        item.inventoryIdentityConfirmed={itemId:stock.id,description:item.description,confirmedAt:new Date().toISOString()};
        delete item.procurementChoice;event.snapshotLocked=true;event.documentSections=cloneEquipmentSnapshotSections(event.sections);equipmentPlannerDirtyIds.add(event.id);
      });
      const selected=selectedEquipmentEvent();if(selected){restoreEquipmentEventSnapshot(selected);populateEquipmentEventFields(selected);equipmentSharedWorkspace.dirty=equipmentPlannerDirtyIds.has(selected.id);}
      invalidateEquipmentRentalPreview();renderEquipmentModule();
    }
  };
  window.liveEquipmentPlanner=bridge;
  equipmentPlannerInstance=window.EquipmentPlanner.create(bridge).init();
  equipmentSharedWorkspace.batchImport = window.EquipmentBatchEvents?.init({bridge,
    onImported: () => { equipmentSharedWorkspace.personalizer?.close(); switchEquipmentWindow("summary"); },
    onError: error => equipmentSharedStatus(error.message, true)});
}


function initEquipmentModule() {
  const serviceSelect = equipmentQuery("#equipmentServiceSelect");
  if (!serviceSelect) return;
  populateNativeEquipmentServiceSelect();
  serviceSelect.addEventListener("change", () => selectEquipmentService());
  equipmentQuery("#equipmentEventSetupApplies")?.addEventListener("change", () => {
    const input = equipmentQuery("#equipmentEventSetupAt");
    const applies = equipmentQuery("#equipmentEventSetupApplies").value !== "no";
    if (input) {
      input.disabled = !applies;
      input.closest?.("label")?.toggleAttribute?.("hidden", !applies);
      if (!applies) input.value = "";
    }
    equipmentSharedWorkspace.dirty = true;
    syncEquipmentEventDateBounds();
    renderEquipmentModule();
  });
  document.querySelectorAll("[data-dj-audio-type]").forEach((button) => {
    button.addEventListener("click", () => {
      equipmentState.djAudioType = button.dataset.djAudioType || "qsc";
      renderEquipmentModule();
    });
  });
  [
    "#equipmentEventPlace",
    "#equipmentEventName",
    "#equipmentEventSetupAt",
    "#equipmentEventDate",
    "#equipmentEventInAt",
    "#equipmentEventType",
    "#equipmentEventStartAt",
    "#equipmentEventEndAt",
    "#equipmentEventResponsible",
    "#equipmentNotes"
  ].forEach((selector) => {
    equipmentQuery(selector)?.addEventListener("input", renderEquipmentModule);
  });
  ["#equipmentEventSetupAt", "#equipmentEventDate", "#equipmentEventInAt", "#equipmentEventStartAt", "#equipmentEventEndAt"].forEach((selector) => {
    equipmentQuery(selector)?.addEventListener("input", () => {
      syncEquipmentEventDateBounds();
      markEquipmentTimelineValidation({ valid: true, invalidFields: [] });
      equipmentQuery("#equipmentSaveStatus")?.classList.remove("is-error");
    });
  });
  equipmentQuery("#equipmentAddEventButton")?.addEventListener("click", addEquipmentEvent);
  equipmentQuery("#equipmentNewWindowButton")?.addEventListener("click", startNewEquipmentWindowDraft);
  equipmentQuery("#equipmentSaveWindowButton")?.addEventListener("click", saveCurrentEquipmentWindowWithExtraChoices);
  equipmentQuery("#equipmentAddMainItemButton")?.addEventListener("click", addManualMainEquipmentItem);
  bindEquipmentExtraNamePickers();
  equipmentQuery("#equipmentPrepareBulkExtrasButton")?.addEventListener("click", prepareEquipmentBulkExtras);
  equipmentQuery("#equipmentAddBulkExtrasButton")?.addEventListener("click", addEquipmentBulkExtras);
  equipmentQuery("#equipmentManualMainDescription")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.defaultPrevented) {
      event.preventDefault();
      addManualMainEquipmentItem();
    }
  });
  equipmentQuery("#equipmentAddSubtitleButton")?.addEventListener("click", addManualEquipmentSubtitle);
  equipmentQuery("#equipmentManualSubtitle")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addManualEquipmentSubtitle();
    }
  });
  equipmentQuery("#equipmentAddExtraButton")?.addEventListener("click", addManualEquipmentExtra);
  equipmentQuery("#equipmentExtraDescription")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.defaultPrevented) {
      event.preventDefault();
      addManualEquipmentExtra();
    }
  });
  equipmentQuery("#equipmentSavePdfButton")?.addEventListener("click", () => { if(window.confirm("Esta acción confirma el evento y registra la salida o consumo en Contabilidad. Para revisar sin movimientos use las descargas provisionales. ¿Enviar el equipo a bodega?")) saveEquipmentPdf("full"); });
  equipmentQuery("#equipmentGenerateRentReportButton")?.addEventListener("click", event => openEquipmentPlanningReport("rent", event.currentTarget));
  equipmentQuery("#equipmentSummaryPurchaseReportButton")?.addEventListener("click", event => openEquipmentPlanningReport("purchase", event.currentTarget));
  equipmentQuery("#equipmentDownloadPurchasePdfButton")?.addEventListener("click", () => saveEquipmentPdf("purchase"));
  equipmentQuery("#equipmentDownloadRentPdfButton")?.addEventListener("click", () => saveEquipmentPdf("rent"));
  equipmentQuery("#equipmentSaveTransferPdfButton")?.addEventListener("click", () => saveEquipmentPdf("transfer"));
  equipmentQuery("#equipmentCreateServiceTemplateButton")?.addEventListener("click", openEquipmentCatalogCreator);
  equipmentQuery("#equipmentEditServiceTemplateButton")?.addEventListener("click", openEquipmentCatalogEditor);
  equipmentQuery("#equipmentCatalogEditorCloseButton")?.addEventListener("click", closeEquipmentCatalogEditor);
  equipmentQuery("#equipmentCatalogCancelButton")?.addEventListener("click", closeEquipmentCatalogEditor);
  equipmentQuery("#equipmentCatalogAddCategoryButton")?.addEventListener("click", addEquipmentCatalogCategory);
  equipmentQuery("#equipmentCatalogSaveButton")?.addEventListener("click", saveEquipmentCatalogEditor);
  equipmentQuery("#equipmentCatalogEditor")?.addEventListener("click", (event) => {
    if (event.target.id === "equipmentCatalogEditor") closeEquipmentCatalogEditor();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && equipmentCatalogEditorState.open) closeEquipmentCatalogEditor();
  });
  equipmentQuery("#equipmentSummaryTransferButton")?.addEventListener("click", openEquipmentDraftTransferSelector);
  equipmentQuery("#equipmentSummarySearch")?.addEventListener("input", (event) => {
    equipmentState.summarySearchTerm = event.target.value || "";
    renderEquipmentModule();
  });
  equipmentQuery("#equipmentOpenEditableButton")?.addEventListener("click", () => equipmentQuery("#equipmentEditableFileInput")?.click());
  equipmentQuery("#equipmentEditableFileInput")?.addEventListener("change", openEquipmentEditableFile);
  equipmentQuery("#equipmentReviewWindowButton")?.addEventListener("click", () => switchEquipmentWindow("review"));
  equipmentQuery("#equipmentSummaryWindowButton")?.addEventListener("click", () => switchEquipmentWindow("summary"));
  equipmentQuery("#equipmentTransferWindowButton")?.addEventListener("click", () => requestEquipmentTransferDecision("preview"));
  equipmentQuery("#equipmentClearAllButton")?.addEventListener("click", clearEquipmentWorkingArea);
  equipmentQuery("#equipmentPlannerResetButton")?.addEventListener("click", clearEquipmentWorkingArea);
  equipmentQuery("#equipmentLogisticsCloseButton")?.addEventListener("click", closeEquipmentLogisticsDecision);
  equipmentQuery("#equipmentLogisticsCancelButton")?.addEventListener("click", closeEquipmentLogisticsDecision);
  equipmentQuery("#equipmentLogisticsRentButton")?.addEventListener("click", () => runEquipmentLogisticsDecision("rent"));
  equipmentQuery("#equipmentLogisticsTransferButton")?.addEventListener("click", () => runEquipmentLogisticsDecision("transfer"));
  equipmentQuery("#equipmentLogisticsDialog")?.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeEquipmentLogisticsDecision();
  });
  document.querySelectorAll("[data-equipment-unknown-choice]").forEach((button) => {
    button.addEventListener("click", () => resolveEquipmentUnknownDecision(button.dataset.equipmentUnknownChoice));
  });
  equipmentQuery("#equipmentUnknownItemCloseButton")?.addEventListener("click", () => resolveEquipmentUnknownDecision());
  equipmentQuery("#equipmentUnknownItemCancelButton")?.addEventListener("click", () => resolveEquipmentUnknownDecision());
  equipmentQuery("#equipmentUnknownItemDialog")?.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveEquipmentUnknownDecision();
  });
  equipmentQuery("#equipmentDjAudioCloseButton")?.addEventListener("click", () => resolveEquipmentDjAudioDecision());
  equipmentQuery("#equipmentDjAudioCancelButton")?.addEventListener("click", () => resolveEquipmentDjAudioDecision());
  equipmentQuery("#equipmentDjAudioDialog")?.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveEquipmentDjAudioDecision();
  });
  equipmentQuery("#equipmentDjAudioDialog")?.addEventListener("close", (event) => {
    // A batch selection may already have opened the next DJ dialog when the
    // previous close event is delivered.
    if (!event.currentTarget.open) resolveEquipmentDjAudioDecision();
  });
  initEquipmentCatalogSync();
  window.EquipmentServiceImport?.init({
    groups: () => equipmentServiceGroups.map((group) => ({ id: equipmentCatalogGroupId(group), label: group.label })),
    existingServices: () => equipmentServices,
    baseVersion: () => equipmentCatalogBaseVersion,
    beforeOpen: () => loadEquipmentCatalogOverrides(true),
    onUseOnce: payload => importEquipmentServicesForOnce(payload),
    onSaved: (payload) => {
      applyEquipmentCatalogOverrides(payload);
      populateNativeEquipmentServiceSelect();
      renderEquipmentModule();
    }
  });
  initEquipmentPlannerBridge();
  renderEquipmentModule();
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(renderEquipmentModule);
  } else {
    window.setTimeout(renderEquipmentModule, 0);
  }
  initEquipmentWarehouseInventorySync();
  initEquipmentSharedWorkspace();
}

document.addEventListener("live:warehouse-inventory-updated", (event) => {
  if (applyEquipmentWarehouseInventoryPayload(event.detail)) renderEquipmentModule();
});
document.addEventListener("live:warehouse-server-updated", (event) => {
  if (applyEquipmentWarehouseInventoryPayload(event.detail)) renderEquipmentModule();
});
if (window.LIVE_WAREHOUSE_AVAILABILITY) {
  applyEquipmentWarehouseInventoryPayload(window.LIVE_WAREHOUSE_AVAILABILITY);
}
document.addEventListener("DOMContentLoaded", initEquipmentModule);
