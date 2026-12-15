const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn, spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { parseInventoryFile } = require("./warehouse-import.cjs");
const { parseServiceFile, verifyServiceImport } = require("./equipment-service-import.cjs");
const equipmentServiceImportPlan = require("./equipment-service-import-plan.cjs");
const { exportServiceWorkbook } = require("./equipment-service-export.cjs");
const { applyStockIngress, prepareWarehouseSave, nextWarehouseTimestamp } = require("./warehouse-ledger.cjs");
const { createEquipmentEventStore, calculateEquipmentAvailability, normalizeEvent, effectiveEquipmentProcurementChoice, resolveEquipmentPurchasedLine } = require("./equipment-event-store.cjs");
const EquipmentIdentity = require("./equipment-identity.js");
const EquipmentHandoffs = require("./equipment-handoffs.js");
const { createEquipmentReportModel, createEquipmentTransferReportModel, createEquipmentPlanningReportModel, createEquipmentMasterWorkbook, renderEquipmentReportHtml, renderEquipmentPlanningReportHtml } = require("./equipment-reporting.cjs");
const { createEquipmentPlanResponse } = require("./equipment-plan-response.cjs");
const { parseEventFile } = require("./equipment-event-import.cjs");
const LiveAccess = require("./live-access.js");
const { createLiveUserStore, isDeveloperIdentity } = require("./live-users.cjs");
const { projectWarehousePayload, mergeWarehousePrivateFields } = require("./live-warehouse-access.cjs");
const { createEquipmentDesktopExport, canExportEquipmentApplication } = require("./desktop-export.cjs");

const rootDir = __dirname;
const port = Number.parseInt(process.env.PORT || "8787", 10);
const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const macBundleAppPath = `${path.sep}Cotizador Live Productions.app${path.sep}Contents${path.sep}Resources${path.sep}app`;
const renderDataDir = "/data";

function resolveDataDir() {
  if (process.env.COTIZADOR_DATA_DIR) return path.resolve(process.env.COTIZADOR_DATA_DIR);
  if (process.platform === "darwin" && rootDir.includes(macBundleAppPath)) {
    return path.join(os.homedir(), "Documents", "Cotizador Live Productions");
  }
  if (process.env.NODE_ENV === "production" && fs.existsSync(renderDataDir)) return renderDataDir;
  return rootDir;
}

const dataDir = resolveDataDir();
const equipmentEventStore = createEquipmentEventStore({ directory: dataDir });
const pdfDir = path.join(dataDir, "cotizaciones-generadas");
const defaultEquipmentPdfDir =
  process.env.NODE_ENV === "production"
    ? path.join(dataDir, "Cuadros de Equipo")
    : path.join(os.homedir(), "Documents", "Cuadros de Equipo");
const equipmentPdfDir = process.env.EQUIPMENT_PDF_DIR
  ? path.resolve(process.env.EQUIPMENT_PDF_DIR)
  : defaultEquipmentPdfDir;
const backupDir = path.join(dataDir, "respaldo-cotizaciones");
const dbPath = path.join(dataDir, "cotizaciones.sqlite");
const warehouseInventoryPath = path.join(dataDir, "inventario-bodega.json");
const warehouseInventoryBackupPath = path.join(dataDir, "inventario-bodega-anterior.json");
const warehouseInventoryPrivateInitialPath = path.join(dataDir, "inventario-bodega-inicial.json");
const warehouseInventoryBundledInitialPath = path.join(rootDir, "inventory-initial-state.json");
const warehouseInventoryOverrideInitialPath = process.env.WAREHOUSE_INITIAL_STATE_PATH
  ? path.resolve(process.env.WAREHOUSE_INITIAL_STATE_PATH)
  : "";
const equipmentCatalogOverridesPath = path.join(dataDir, "catalogo-requerimiento-equipo.json");
const equipmentCatalogOverridesBackupPath = path.join(dataDir, "catalogo-requerimiento-equipo-anterior.json");
const equipmentServiceSourcesDir = path.join(dataDir, "fuentes-requerimiento-equipo");
const maxBodyBytes = 100 * 1024 * 1024;
// Conteo inicial oficial: continúa desde el último correlativo de la cuenta
// original (11383) para evitar cruces de numeración entre sistemas.
const quoteSequenceStart = 11384n;
const warehouseAssetVersion = "20261207-service-import-actions-08";
const maxWarehouseImportBytes = 15 * 1024 * 1024;
let activeWarehouseImports = 0;
const equipmentServiceImportPreviews = new Map();
const maxServicePreviewBytes = 64 * 1024 * 1024;
const whatsappConfig = {
  apiVersion: process.env.WHATSAPP_API_VERSION || "v23.0",
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
  accessToken: process.env.WHATSAPP_ACCESS_TOKEN || ""
};
let saveQueue = Promise.resolve();
let cachedBrowserPath;
let pdfEnginePromise;

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".pdf": "application/pdf",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8"
};

fs.mkdirSync(pdfDir, { recursive: true });
fs.mkdirSync(equipmentPdfDir, { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });

function normalizeWarehouseInventoryPayload(payload) {
  const state = payload?.state || payload;
  if (!state || !Array.isArray(state.items) || state.items.length === 0) {
    throw new Error("El inventario debe incluir al menos un equipo.");
  }
  if (state.items.length > 10000) {
    throw new Error("El inventario excede el límite permitido.");
  }
  return {
    state,
    savedAt: payload?.savedAt || new Date().toISOString()
  };
}

function readWarehouseInventoryFile(filePath) {
  const payload = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const normalized = normalizeWarehouseInventoryPayload(payload);
  // Older files have no revision. Their modification time is stable across
  // reads, so checking a revision never rewrites or refreshes the stock.
  if (typeof payload?.savedAt !== "string" || !payload.savedAt.trim()) {
    normalized.savedAt = fs.statSync(filePath).mtime.toISOString();
  }
  return normalized;
}

function warehouseInventoryInitialPaths() {
  return [
    warehouseInventoryPrivateInitialPath,
    warehouseInventoryOverrideInitialPath,
    warehouseInventoryBundledInitialPath
  ].filter((filePath, index, paths) => filePath && paths.indexOf(filePath) === index);
}

function readWarehouseInventoryInitial() {
  for (const candidate of warehouseInventoryInitialPaths()) {
    try {
      fs.statSync(candidate);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    // An existing source is authoritative. A broken source must not activate
    // an older initial file further down the list.
    return readWarehouseInventoryFile(candidate);
  }
  throw new Error("No existe un inventario inicial disponible.");
}

function readWarehouseInventory() {
  try {
    return readWarehouseInventoryFile(warehouseInventoryPath);
  } catch (error) {
    throw new Error("El inventario activo no se puede leer. Se detuvo la operación sin cargar otra fuente.", { cause: error });
  }
}

function warehouseInventoryDatasetId(payload) {
  return String(payload?.state?.datasetId || payload?.datasetId || "").trim();
}

function warehouseInventoryMigrationBackupPath(datasetId) {
  const fingerprint = crypto.createHash("sha256").update(datasetId).digest("hex").slice(0, 12);
  return path.join(dataDir, `inventario-bodega-antes-${fingerprint}.json`);
}

function replaceWarehouseInventorySync(normalized) {
  const temporaryPath = `${warehouseInventoryPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, JSON.stringify(normalized, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, warehouseInventoryPath);
}

function ensureWarehouseInventoryStorage() {
  try {
    fs.statSync(warehouseInventoryPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    replaceWarehouseInventorySync(readWarehouseInventoryInitial());
    return;
  }
  // A valid active inventory is never migrated merely because the bundled
  // source has another dataset ID. Corruption also stops startup unchanged.
  readWarehouseInventory();
}

async function writeWarehouseInventoryFile(filePath, normalized) {
  const temporaryPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(temporaryPath, JSON.stringify(normalized, null, 2), { mode: 0o600 });
  await fsp.rename(temporaryPath, filePath);
}

function warehouseAuditActor(request) {
  if (!request) return { id: "server", username: "Servidor", name: "Servidor" };
  const user = authenticatedPrincipal(request);
  return { id: user?.id || "", userId: user?.id || "", username: user?.username || "",
    name: user?.displayName || user?.username || "", displayName: user?.displayName || user?.username || "",
    permissions: user?.permissions || [], isDeveloper: isDeveloperIdentity(user), auditExempt: isDeveloperIdentity(user) };
}

async function writeWarehouseInventory(normalized, context = {}) {
  const current = readWarehouseInventory();
  const audited = prepareWarehouseSave(current, normalized.state, { ...context,
    developerAuditExempt: isDeveloperIdentity(context.actor) && context.actor.auditExempt === true });
  Object.assign(normalized, audited);
  if (fs.existsSync(warehouseInventoryPath)) {
    await fsp.copyFile(warehouseInventoryPath, warehouseInventoryBackupPath);
  }
  await writeWarehouseInventoryFile(warehouseInventoryPath, normalized);
}

async function persistWarehouseInventory(normalized, setAsInitial = false, context = {}) {
  if (setAsInitial && fs.existsSync(warehouseInventoryPath)) {
    const datasetId = warehouseInventoryDatasetId(normalized);
    if (datasetId) {
      const migrationBackupPath = warehouseInventoryMigrationBackupPath(datasetId);
      if (!fs.existsSync(migrationBackupPath)) {
        await fsp.copyFile(warehouseInventoryPath, migrationBackupPath);
      }
    }
  }
  await writeWarehouseInventory(normalized, context);
  if (setAsInitial) await writeWarehouseInventoryFile(warehouseInventoryPrivateInitialPath, normalized);
}

async function saveWarehouseInventory(payload, response, request) {
  if ((payload?.importMode !== undefined || payload?.setAsInitial === true)
      && !LiveAccess.can(authenticatedPrincipal(request), "warehouse.inventory")) {
    errorResponse(response, 403, "Su usuario no tiene permiso para importar o reemplazar el inventario.");
    return;
  }
  if (typeof payload?.expectedSavedAt !== "string" || !payload.expectedSavedAt.trim()) {
    errorResponse(response, 428, "Consulte el inventario actual antes de guardar. Falta la versión que está revisando.");
    return;
  }
  const current = readWarehouseInventory();
  if (payload.expectedSavedAt !== current.savedAt) {
    errorResponse(response, 409, "El inventario cambió en otra pestaña o equipo. Conserve sus cambios y vuelva a comparar con el inventario actual antes de guardar.");
    return;
  }
  const importMode = payload?.importMode;
  if (importMode !== undefined && (!["merge", "replace", "restore"].includes(importMode) || payload?.confirmedImport !== true)) {
    errorResponse(response, 400, "Confirme expresamente la importación y elija cómo actualizar el inventario.");
    return;
  }
  let normalized;
  try {
    normalized = normalizeWarehouseInventoryPayload({
      state: ["merge", "replace"].includes(importMode)
        ? { ...payload?.state, movements: JSON.parse(JSON.stringify(current.state.movements || [])),
          equipmentHandoffs: JSON.parse(JSON.stringify(current.state.equipmentHandoffs || [])) }
        : mergeWarehousePrivateFields(current.state, payload?.state, authenticatedPrincipal(request)),
      savedAt: new Date().toISOString()
    });
  } catch (error) {
    errorResponse(response, 400, error.message);
    return;
  }

  if (importMode && normalized.state.importedSource) {
    normalized.state.importedSource.authorization = { mode: importMode, confirmed: true,
      actor: warehouseAuditActor(request), confirmedAt: normalized.savedAt };
  }

  const setAsInitial = payload?.setAsInitial === true;
  await persistWarehouseInventory(normalized, setAsInitial, {
    actor: warehouseAuditActor(request), source: setAsInitial ? "importacion-inventario" : "contabilidad-equipo",
    enforceMovementOwnership: Boolean(request)
  });
  jsonResponse(response, 200, projectWarehousePayload({ ...normalized, initialSaved: setAsInitial }, authenticatedPrincipal(request)));
}

async function restoreWarehouseInventory(response, request) {
  const initial = readWarehouseInventoryInitial();
  const restored = { state: initial.state, savedAt: new Date().toISOString() };
  await writeWarehouseInventory(restored, { actor: warehouseAuditActor(request), source: "restauracion-inventario" });
  jsonResponse(response, 200, projectWarehousePayload(restored, authenticatedPrincipal(request)));
}

async function ingressEquipmentStock(payload, request, response) {
  try {
    const current = readWarehouseInventory();
    const actor = warehouseAuditActor(request);
    const timestamp = nextWarehouseTimestamp(current.savedAt);
    const result = applyStockIngress(current, payload, { actor, timestamp });
    if (result.duplicate) {
      jsonResponse(response, 200, projectWarehousePayload({ ...current, receipt: result.receipt }, authenticatedPrincipal(request)));
      return;
    }
    const saved = { state: result.state, savedAt: timestamp };
    await writeWarehouseInventory(saved, {
      actor, source: "requerimiento-equipo", requestId: result.storedReceipt.requestId,
      event: result.storedReceipt.event, stockReceipt: result.storedReceipt, ingressChanges: result.changes
    });
    jsonResponse(response, 200, projectWarehousePayload({ ...saved, receipt: result.receipt }, authenticatedPrincipal(request)));
  } catch (error) {
    errorResponse(response, error.statusCode || 400, error.message || "No se pudo registrar el ingreso del equipo.");
  }
}

ensureWarehouseInventoryStorage();

function emptyEquipmentCatalogOverrides(baseCatalogVersion = "") {
  return { version: 3, baseCatalogVersion, savedAt: "", services: {}, groups: {}, imports: {},
    removedServiceIds: [], retiredServices: {} };
}

function normalizeEquipmentBaseCatalogVersion(value) {
  const version = String(value || "").trim();
  if (!version || !/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(version)) {
    throw new Error("La versión del catálogo base no es válida.");
  }
  return version;
}

function normalizeEquipmentCatalogItems(items, label = "categoría", preserveLiteral = false, allowLargePersonalized = false) {
  if (!Array.isArray(items)) throw new Error(`Los equipos de ${label} no tienen un formato válido.`);
  if (!allowLargePersonalized && items.length > 2000) throw new Error(`La categoría ${label} excede el límite de equipos.`);
  return items.map((item, index) => {
    const quantity = Number(Array.isArray(item) ? item[0] : item?.quantity);
    const rawDescription = String(Array.isArray(item) ? item[1] : item?.description ?? "");
    const description = preserveLiteral ? rawDescription : rawDescription.trim();
    if (!Number.isFinite(quantity) || quantity < 0 || (!allowLargePersonalized && quantity > 100000)) {
      throw new Error(`La cantidad del equipo ${index + 1} en ${label} no es válida.`);
    }
    if (!description.trim() || (!allowLargePersonalized && description.length > 500)) {
      throw new Error(`El nombre del equipo ${index + 1} en ${label} no es válido.`);
    }
    if (!Array.isArray(item) && item && typeof item === "object" && Object.keys(item).some(key => !["quantity", "description"].includes(key))) {
      return { ...JSON.parse(JSON.stringify(item)), quantity, description };
    }
    return [quantity, description];
  });
}

function normalizeEquipmentCatalogSections(sections, preserveLiteral = false, allowLargePersonalized = false) {
  if (!Array.isArray(sections) || !sections.length) {
    throw new Error("El cuadro debe incluir al menos una categoría.");
  }
  if (!allowLargePersonalized && sections.length > 300) throw new Error("El cuadro excede el límite de categorías.");
  return sections.map((section, index) => {
    const preserveSectionLiteral = preserveLiteral || section?.importSource?.authoritative;
    const rawTitle = String(section?.title || "");
    const title = preserveSectionLiteral ? rawTitle : rawTitle.trim();
    if (!title.trim() || (!allowLargePersonalized && title.length > 200)) throw new Error(`El nombre de la categoría ${index + 1} no es válido.`);
    const normalized = {
      title,
      items: normalizeEquipmentCatalogItems(section?.items, title, preserveSectionLiteral, allowLargePersonalized),
      ...(Array.isArray(section.notes) ? { notes: JSON.parse(JSON.stringify(section.notes)) } : {}),
      ...(Array.isArray(section.rows) ? { rows: section.rows } : {}),
      ...(Array.isArray(section.sourceCells) ? { sourceCells: JSON.parse(JSON.stringify(section.sourceCells)) } : {}),
      ...(section.importSource && typeof section.importSource === "object" && !Array.isArray(section.importSource)
        ? { importSource: { ...section.importSource } } : {})
    };
    const id = String(section?.id || "").trim();
    if (id) normalized.id = id.slice(0, 160);
    if (section?.audioVariant) normalized.audioVariant = true;
    return normalized;
  });
}

function normalizeEquipmentCatalogAudioOptions(audioOptions, preserveLiteral = false) {
  if (!audioOptions || typeof audioOptions !== "object" || Array.isArray(audioOptions)) return {};
  const entries = Object.entries(audioOptions);
  if (entries.length > 20) throw new Error("El servicio excede el límite de opciones de audio.");
  return Object.fromEntries(entries.map(([key, option]) => {
    const safeKey = String(key || "").trim();
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/i.test(safeKey)) throw new Error("Una opción de audio tiene un identificador inválido.");
    const label = String(option?.label || safeKey).trim().slice(0, 160);
    return [safeKey, {
      label,
      items: normalizeEquipmentCatalogItems(option?.items, label, preserveLiteral)
    }];
  }));
}

function normalizeEquipmentCatalogOverride(payload) {
  const baseCatalogVersion = normalizeEquipmentBaseCatalogVersion(payload?.baseCatalogVersion);
  const serviceId = String(payload?.serviceId || "").trim();
  if (!/^[a-z0-9][a-z0-9-]{0,159}$/i.test(serviceId)) {
    throw new Error("El tipo de servicio no es válido.");
  }
  const preserveLiteral = payload?.importSource?.authoritative === true;
  const rawName = String(payload?.name || "");
  const name = preserveLiteral ? rawName : rawName.trim();
  if (!name.trim() || name.length > 240) throw new Error("El nombre del tipo de servicio no es válido.");
  const custom = payload?.custom === true;
  const groupId = String(payload?.groupId || "").trim();
  if (custom && !/^[a-z0-9][a-z0-9-]{0,159}$/i.test(groupId)) {
    throw new Error("Seleccione una categoría válida para publicar el servicio.");
  }
  return {
    baseCatalogVersion,
    serviceId,
    createOnly: payload?.createOnly === true,
    service: {
      name,
      mainSections: normalizeEquipmentCatalogSections(payload?.mainSections, preserveLiteral, payload?.importSource?.personalized === true),
      audioOptions: normalizeEquipmentCatalogAudioOptions(payload?.audioOptions, preserveLiteral),
      ...(payload?.importSource && typeof payload.importSource === "object" && !Array.isArray(payload.importSource)
        ? { importSource: { ...payload.importSource } } : {}),
      ...(custom ? { custom: true, groupId } : {}),
      updatedAt: new Date().toISOString()
    }
  };
}

function readEquipmentCatalogOverridesFile(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return {
    version: 3,
    baseCatalogVersion: String(parsed?.baseCatalogVersion || ""),
    savedAt: String(parsed?.savedAt || ""),
    services: parsed?.services && typeof parsed.services === "object" && !Array.isArray(parsed.services)
      ? parsed.services
      : {},
    groups: parsed?.groups && typeof parsed.groups === "object" && !Array.isArray(parsed.groups) ? parsed.groups : {},
    imports: parsed?.imports && typeof parsed.imports === "object" && !Array.isArray(parsed.imports) ? parsed.imports : {},
    removedServiceIds: Array.isArray(parsed?.removedServiceIds) ? parsed.removedServiceIds.filter((id) => typeof id === "string") : [],
    retiredServices: parsed?.retiredServices && typeof parsed.retiredServices === "object" && !Array.isArray(parsed.retiredServices)
      ? parsed.retiredServices : {}
  };
}

function readEquipmentCatalogOverrides() {
  if (!fs.existsSync(equipmentCatalogOverridesPath)) return emptyEquipmentCatalogOverrides();
  try {
    return readEquipmentCatalogOverridesFile(equipmentCatalogOverridesPath);
  } catch {
    throw new Error("El catálogo actual no se puede leer. Revise el archivo del servidor antes de guardar servicios.");
  }
}

function readEquipmentCatalogOverridesForVersion(baseCatalogVersion) {
  const requestedVersion = String(baseCatalogVersion || "").trim();
  const stored = readEquipmentCatalogOverrides();
  const current = !requestedVersion || stored.baseCatalogVersion === requestedVersion ? stored : emptyEquipmentCatalogOverrides(requestedVersion);
  const base = currentEquipmentBaseCatalog();
  const baseServices = !requestedVersion || base.version === requestedVersion ? base.services || {} : {};
  const ids = new Set([...Object.keys(baseServices), ...Object.keys(current.services), ...(current.removedServiceIds || []), ...Object.keys(current.retiredServices || {})]);
  const serviceRevisions = Object.fromEntries([...ids].map((id) => {
    const service = Object.hasOwn(current.services, id) ? current.services[id] : Object.hasOwn(baseServices, id) ? baseServices[id] : null;
    const retired = current.removedServiceIds.includes(id);
    const revision = crypto.createHash("sha256").update(JSON.stringify({ baseCatalogVersion: requestedVersion || current.baseCatalogVersion || base.version,
      id, retired, service, retirement: current.retiredServices[id] || null })).digest("hex");
    return [id, revision];
  }));
  return { ...current, serviceRevisions };
}

async function writeEquipmentCatalogOverrides(data) {
  const temporaryPath = `${equipmentCatalogOverridesPath}.tmp-${process.pid}-${Date.now()}`;
  if (fs.existsSync(equipmentCatalogOverridesPath)) {
    await fsp.copyFile(equipmentCatalogOverridesPath, equipmentCatalogOverridesBackupPath);
  }
  await fsp.writeFile(temporaryPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fsp.rename(temporaryPath, equipmentCatalogOverridesPath);
}

async function saveEquipmentCatalogOverride(payload, response) {
  let normalized;
  let stored;
  let previous;
  try {
    const baseCatalogVersion = normalizeEquipmentBaseCatalogVersion(payload?.baseCatalogVersion);
    if (currentEquipmentBaseCatalog().version !== baseCatalogVersion) {
      errorResponse(response, 409, "El catálogo base cambió. Actualice los tipos de servicio antes de guardar este cuadro.");
      return;
    }
    stored = readEquipmentCatalogOverridesForVersion(baseCatalogVersion);
    previous = stored.services[String(payload?.serviceId || "").trim()];
    normalized = normalizeEquipmentCatalogOverride(previous?.importSource
      ? { ...payload, importSource: previous.importSource } : payload);
  } catch (error) {
    errorResponse(response, 400, error.message);
    return;
  }
  const expectedRevision = stored.serviceRevisions[normalized.serviceId];
  if (normalized.createOnly && expectedRevision) {
    errorResponse(response, 409, "Ya existe un servicio con ese nombre. Cambie el nombre y vuelva a publicarlo.");
    return;
  }
  if (!normalized.createOnly && expectedRevision && !String(payload?.expectedServiceRevision || "").trim()) {
    errorResponse(response, 428, "Consulte el servicio actual antes de guardar. Falta la versión del cuadro que está editando.");
    return;
  }
  if (payload?.expectedServiceRevision !== undefined && payload.expectedServiceRevision !== (expectedRevision || "")) {
    errorResponse(response, 409, "Este servicio cambió en otra pestaña o equipo. Conserve sus cambios y vuelva a revisar la versión actual antes de guardar.");
    return;
  }
  const savedAt = new Date().toISOString();
  const { serviceRevisions: previousRevisions, ...storedCatalog } = stored;
  const next = {
    ...storedCatalog,
    version: 3,
    baseCatalogVersion: normalized.baseCatalogVersion,
    savedAt,
    services: {
      ...stored.services,
      [normalized.serviceId]: normalized.service
    },
    removedServiceIds: stored.removedServiceIds.filter((id) => id !== normalized.serviceId),
    retiredServices: Object.fromEntries(Object.entries(stored.retiredServices).filter(([id]) => id !== normalized.serviceId))
  };
  await writeEquipmentCatalogOverrides(next);
  const refreshed = readEquipmentCatalogOverridesForVersion(normalized.baseCatalogVersion);
  jsonResponse(response, 200, {
    serviceId: normalized.serviceId,
    service: normalized.service,
    savedAt,
    serviceRevision: refreshed.serviceRevisions[normalized.serviceId],
    serviceRevisions: refreshed.serviceRevisions
  });
}

async function savePersonalizedEquipmentService(payload, response) {
  try {
    const template = payload?.template;
    if (!template || typeof template !== "object" || Array.isArray(template)) throw new Error("Revise el nuevo tipo de servicio antes de guardarlo.");
    const id = String(template.id || "").trim();
    if (!/^[a-z0-9][a-z0-9-]{0,159}$/i.test(id)) throw new Error("El identificador del nuevo servicio no es válido.");
    const name = String(template.name ?? "");
    if (!name.trim() || name.length > 240) throw new Error("Escriba el nombre del nuevo tipo de servicio, de hasta 240 caracteres.");
    const groupId = String(template.groupId || "").trim();
    if (!/^[a-z0-9][a-z0-9-]{0,159}$/i.test(groupId)) throw new Error("Seleccione una categoría válida para el nuevo servicio.");
    const base = currentEquipmentBaseCatalog();
    const baseCatalogVersion = normalizeEquipmentBaseCatalogVersion(payload.baseCatalogVersion || base.version);
    if (base.version !== baseCatalogVersion) {
      errorResponse(response, 409, "El catálogo cambió. Actualice las categorías antes de guardar el nuevo servicio."); return;
    }
    const stored = readEquipmentCatalogOverrides();
    const hasStoredCatalogData = Object.keys(stored.services).length || Object.keys(stored.groups).length || Object.keys(stored.imports).length || stored.removedServiceIds.length;
    if (stored.baseCatalogVersion !== baseCatalogVersion && (stored.baseCatalogVersion || hasStoredCatalogData)) {
      errorResponse(response, 409, "El catálogo guardado corresponde a otra versión. Revíselo antes de agregar servicios."); return;
    }
    if (!Array.isArray(template.mainSections) || !template.mainSections.length) throw new Error("El nuevo servicio debe conservar al menos una categoría.");
    const sourceSections = JSON.parse(JSON.stringify(template.mainSections));
    const source = template.source === undefined ? null : JSON.parse(JSON.stringify(template.source));
    const notes = template.notes === undefined ? "" : JSON.parse(JSON.stringify(template.notes));
    const recipe = { id, name, groupId, mainSections: sourceSections, source, notes };
    const stable = value => Array.isArray(value) ? "[" + value.map(stable).join(",") + "]" : value && typeof value === "object"
      ? "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stable(value[key])).join(",") + "}" : JSON.stringify(value);
    const fingerprint = crypto.createHash("sha256").update(stable(recipe)).digest("hex");
    const groupMap = new Map((Array.isArray(base.groups) ? base.groups : []).map(group => [equipmentImportSlug(group.id || group.label), group]));
    Object.entries(stored.groups).forEach(([key, group]) => groupMap.set(key, group));
    const existing = Object.hasOwn(stored.services, id) ? stored.services[id] : null;
    const respond = (created) => {
      const catalog = readEquipmentCatalogOverridesForVersion(baseCatalogVersion);
      jsonResponse(response, 200, { ...catalog, serviceId: id, service: catalog.services[id],
        serviceRevision: catalog.serviceRevisions[id], created, duplicate: !created });
    };
    if (existing) {
      if (existing.importSource?.personalized === true && existing.importSource.templateId === id && existing.importSource.templateFingerprint === fingerprint) {
        respond(false); return;
      }
      errorResponse(response, 409, "Ese identificador ya pertenece a otro servicio o a un cuadro diferente. No se modificó el catálogo."); return;
    }
    if (groupId !== "personalizados" && !groupMap.has(groupId)) throw new Error("La categoría seleccionada ya no existe. Actualice la lista antes de guardar.");
    if (Object.hasOwn(base.services || {}, id) || stored.removedServiceIds.includes(id) || Object.hasOwn(stored.retiredServices, id)) {
      errorResponse(response, 409, "Ese identificador ya existe o fue retirado. Cree un nuevo cuadro para guardar otro servicio."); return;
    }
    const nameKey = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    const retired = new Set(stored.removedServiceIds);
    const collision = Object.entries({ ...(base.services || {}), ...stored.services }).find(([serviceId, service]) => !retired.has(serviceId) && nameKey(service.name) === nameKey(name));
    if (collision) {
      errorResponse(response, 409, "Ya existe un tipo de servicio con ese nombre. Elija otro nombre para crear uno nuevo sin reemplazar el existente."); return;
    }
    const importSource = { authoritative: true, personalized: true, sourceKind: "clipboard", templateId: id, templateFingerprint: fingerprint,
      source, templateNotes: notes, sourceSections };
    const mainSections = sourceSections.map((section, sectionIndex) => {
      if (!section || typeof section !== "object" || Array.isArray(section) || typeof section.title !== "string" || !section.title.trim() || !Array.isArray(section.items)) {
        throw new Error(`Revise la categoría ${sectionIndex + 1} y sus líneas de equipo.`);
      }
      const items = section.items.map((item, itemIndex) => {
        const rawQuantity = Array.isArray(item) ? item[0] : item?.quantity;
        const rawDescription = Array.isArray(item) ? item[1] : item?.description;
        if (!["number", "string"].includes(typeof rawQuantity) || (typeof rawQuantity === "string" && !rawQuantity.trim()) || !Number.isFinite(Number(rawQuantity)) || Number(rawQuantity) < 0
            || typeof rawDescription !== "string" || !rawDescription.trim()) throw new Error(`Revise cantidad y descripción de la línea ${itemIndex + 1} en ${section.title}.`);
        return Array.isArray(item) ? [Number(rawQuantity), rawDescription]
          : { ...JSON.parse(JSON.stringify(item)), quantity: Number(rawQuantity), description: rawDescription };
      });
      return { ...section, items, importSource: { ...importSource, source: undefined, sourceSections: undefined, templateNotes: undefined } };
    });
    if (!mainSections.some(section => section.items.length)) throw new Error("Agregue al menos una línea de equipo; las cantidades cero también son válidas.");
    const savedAt = new Date().toISOString();
    const service = { name, mainSections, audioOptions: {}, custom: true, groupId, updatedAt: savedAt, notes, importSource };
    const group = groupMap.get(groupId) || { id: "personalizados", label: "Personalizados", serviceIds: [] };
    const next = { ...stored, version: 3, baseCatalogVersion, savedAt,
      services: { ...stored.services, [id]: service },
      groups: { ...stored.groups, [groupId]: { ...group, id: groupId, serviceIds: [...new Set([...(group.serviceIds || []), id])] } }
    };
    await writeEquipmentCatalogOverrides(next);
    respond(true);
  } catch (error) { errorResponse(response, error.statusCode || 400, error.message || "No se pudo guardar el nuevo tipo de servicio."); }
}

function equipmentImportSlug(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 140);
}

function currentEquipmentBaseCatalog() {
  const source = fs.readFileSync(path.join(rootDir, "equipment-catalog.js"), "utf8");
  return JSON.parse(source.replace(/^\s*window\.requerimientoEquipoCatalog\s*=\s*/, "").replace(/;\s*$/, ""));
}

function currentEquipmentImportCatalog(version) {
  if (!fs.existsSync(equipmentCatalogOverridesPath)) return emptyEquipmentCatalogOverrides(version);
  // A newly supplied file is compared with the current catalog, never a backup.
  const current = readEquipmentCatalogOverridesFile(equipmentCatalogOverridesPath);
  return current.baseCatalogVersion === version ? current : emptyEquipmentCatalogOverrides(version);
}

function currentEquipmentExportCatalog() {
  const base = currentEquipmentBaseCatalog();
  const current = currentEquipmentImportCatalog(base.version);
  const removed = new Set(current.removedServiceIds || []);
  const services = Object.fromEntries(Object.entries({ ...(base.services || {}), ...(current.services || {}) })
    .filter(([id]) => !removed.has(id)));
  const groups = new Map((base.groups || []).map(group => [group.id || equipmentImportSlug(group.label), { ...group }]));
  for (const [id, group] of Object.entries(current.groups || {})) groups.set(id, { ...group, id });
  return { version: base.version, services, groups: [...groups.values()] };
}

async function downloadEquipmentServiceWorkbook(url, response) {
  try {
    const requested = url.searchParams.getAll("serviceId");
    const buffer = await exportServiceWorkbook(currentEquipmentExportCatalog(),
      requested.length ? { serviceIds: requested } : {});
    response.writeHead(200, {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="Tipos de servicio - editable.xlsx"',
      "Content-Length": buffer.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(buffer);
  } catch (error) {
    errorResponse(response, error.statusCode || 400, error.message || "No se pudo exportar el Excel de servicios.");
  }
}

function equipmentImportBookKey(fileName) {
  return String(fileName || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function equipmentImportBookServices(catalog, bookKey) {
  return Object.fromEntries(Object.entries(catalog.services || {})
    .filter(([, service]) => service?.importSource?.bookKey === bookKey));
}

function equipmentServiceImportCurrentCatalog(base, current) {
  const groups = new Map((base.groups || []).map(group => {
    const id = equipmentImportSlug(group.id || group.label);
    return [id, { ...group, id }];
  }));
  for (const [id, group] of Object.entries(current.groups || {})) groups.set(id, { ...group, id });
  const groupIds = new Map();
  for (const group of base.groups || []) for (const id of group.serviceIds || []) groupIds.set(id, equipmentImportSlug(group.id || group.label));
  for (const [groupId, group] of Object.entries(current.groups || {})) for (const id of group.serviceIds || []) groupIds.set(id, groupId);
  const removed = new Set(current.removedServiceIds || []);
  const services = Object.fromEntries(Object.entries({ ...(base.services || {}), ...(current.services || {}) })
    .filter(([id]) => !removed.has(id)).map(([id, service]) => [id, { ...service, groupId: service.groupId || groupIds.get(id) || "",
      ...(service.importSource ? { importSource: { ...service.importSource,
        sourceHash: service.importSource.sourceHash || current.imports?.[service.importSource.importId]?.sha256 || "" } } : {}) }]));
  return { version: base.version, services, groups: [...groups.values()],
    removedServiceIds: [...removed], retiredServices: current.retiredServices || {} };
}

function equipmentServiceImportPublicPlan(plan) {
  return { mode: plan.mode, fingerprint: plan.fingerprint, summary: plan.summary, rows: plan.rows,
    blockers: plan.blockers, recommendation: plan.recommendation, currentCatalogRevision: plan.catalogRevision,
    removedTargets: plan.removedTargets || [] };
}

function equipmentServiceImportReviewedPlan(entry, payload) {
  const base = currentEquipmentBaseCatalog();
  if (payload?.baseCatalogVersion !== base.version || entry.baseVersion !== base.version) {
    throw Object.assign(new Error("El catálogo cambió mientras revisaba. Actualice la página y vuelva a importar el archivo."), { statusCode: 409 });
  }
  const current = currentEquipmentImportCatalog(base.version);
  const catalog = equipmentServiceImportCurrentCatalog(base, current);
  if (equipmentServiceImportPlan.revision(catalog) !== entry.catalogRevision) {
    throw Object.assign(new Error("El catálogo cambió en otra pestaña o computadora. Vuelva a importar el archivo para revisar el plan actual; no se guardó ningún cambio."), { statusCode: 409 });
  }
  const verification = verifyServiceImport(entry.preview);
  if (!verification?.complete || entry.preview.verification?.complete !== true) {
    throw Object.assign(new Error("No se puede guardar: hay celdas o cantidades pendientes de interpretar. Revise las observaciones y corrija el archivo."), { statusCode: 422 });
  }
  const plan = equipmentServiceImportPlan.build({ mode: payload.mode === undefined ? "add_new" : payload.mode,
    decisions: payload.services, services: entry.preview.services, catalog,
    bookKey: equipmentImportBookKey(entry.preview.source.fileName), sourceHash: entry.preview.source.sha256 });
  return { base, current, catalog, verification, plan };
}

async function previewEquipmentServiceImportPlan(payload, request, response) {
  pruneEquipmentImportPreviews();
  const entry = equipmentServiceImportPreviews.get(String(payload?.importToken || ""));
  if (!entry || entry.owner !== equipmentImportOwner(request) || entry.completed) {
    errorResponse(response, 410, "La revisión del archivo venció o ya se guardó. Vuelva a importarlo para comparar la fuente actual."); return;
  }
  try {
    const { plan } = equipmentServiceImportReviewedPlan(entry, payload);
    jsonResponse(response, 200, equipmentServiceImportPublicPlan(plan));
  } catch (error) { errorResponse(response, error.statusCode || 400, error.message || "No se pudo preparar el plan de servicios."); }
}

function equipmentImportOwner(request) {
  return crypto.createHash("sha256").update(parseCookies(request).cotizador_session || "").digest("hex");
}

function pruneEquipmentImportPreviews() {
  for (const [token, preview] of equipmentServiceImportPreviews) {
    if (preview.expiresAt < Date.now()) equipmentServiceImportPreviews.delete(token);
  }
}

async function previewEquipmentServiceFile(request, response) {
  if (activeWarehouseImports >= 2) {
    errorResponse(response, 429, "Ya se están leyendo otros archivos. Intente de nuevo en unos segundos.");
    return;
  }
  activeWarehouseImports += 1;
  try {
    let fileName, selectedSheets;
    try {
      fileName = decodeURIComponent(String(request.headers["x-file-name"] || ""));
      if (request.headers["x-service-sheets"]) selectedSheets = JSON.parse(decodeURIComponent(String(request.headers["x-service-sheets"])));
    }
    catch { throw new Error("El nombre del archivo no es válido."); }
    if (!/\.(xlsx|pdf)$/i.test(fileName) || fileName.length > 250) throw new Error("Seleccione un archivo Excel .xlsx o PDF.");
    if (Number(request.headers["content-length"] || 0) > maxWarehouseImportBytes) {
      errorResponse(response, 413, "El archivo supera el límite de 15 MB.");
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxWarehouseImportBytes) {
        errorResponse(response, 413, "El archivo supera el límite de 15 MB.");
        return;
      }
      chunks.push(chunk);
    }
    if (!size) throw new Error("El archivo está vacío.");
    const buffer = Buffer.concat(chunks);
    const preview = await parseServiceFile(buffer, {
      fileName, mimeType: String(request.headers["content-type"] || "").split(";")[0], selectedSheets,
      preserveCellNotes: true, excludeInventorySheets: false, enableOcr: true
    });
    const base = currentEquipmentBaseCatalog();
    const current = currentEquipmentImportCatalog(base.version);
    const replaced = equipmentImportBookServices(current, equipmentImportBookKey(fileName));
    const groupIds = new Map();
    for (const group of base.groups || []) {
      const id = equipmentImportSlug(group.id || group.label);
      for (const serviceId of group.serviceIds || []) groupIds.set(serviceId, id);
    }
    for (const [id, group] of Object.entries(current.groups || {})) {
      for (const serviceId of group.serviceIds || []) groupIds.set(serviceId, id);
    }
    const existingTargets = [];
    const existingTargetFingerprints = {};
    const removedIds = new Set(current.removedServiceIds);
    for (const [id, service] of Object.entries({ ...(base.services || {}), ...(current.services || {}) })) {
      if (removedIds.has(id)) continue;
      const groupId = service.groupId || groupIds.get(id) || "";
      existingTargets.push({ id, name: String(service.name || ""), groupId });
      existingTargetFingerprints[id] = JSON.stringify({ groupId, service });
    }
    const catalog = equipmentServiceImportCurrentCatalog(base, current);
    const currentCatalogRevision = equipmentServiceImportPlan.revision(catalog);
    const comparison = equipmentServiceImportPlan.diagnostic(preview.services, catalog);
    pruneEquipmentImportPreviews();
    const bytes = size + Buffer.byteLength(JSON.stringify(preview))
      + Buffer.byteLength(JSON.stringify(existingTargets)) + Buffer.byteLength(JSON.stringify(existingTargetFingerprints))
      + Buffer.byteLength(JSON.stringify(current.retiredServices));
    const used = [...equipmentServiceImportPreviews.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    if (response.destroyed) return;
    const pending = [...equipmentServiceImportPreviews.values()].filter((entry) => !entry.completed).length;
    if (used + bytes > maxServicePreviewBytes || pending >= 8) {
      errorResponse(response, 429, "Hay varios archivos en revisión. Termine una importación e intente de nuevo.");
      return;
    }
    const importToken = crypto.randomBytes(32).toString("base64url");
    equipmentServiceImportPreviews.set(importToken, {
      preview, buffer, bytes, owner: equipmentImportOwner(request),
      importId: crypto.randomUUID(), expiresAt: Date.now() + 20 * 60 * 1000,
      baseVersion: base.version, replacementFingerprint: JSON.stringify(replaced),
      catalogRevision: currentCatalogRevision,
      existingTargets, existingTargetFingerprints, retiredServices: JSON.parse(JSON.stringify(current.retiredServices))
    });
    jsonResponse(response, 200, {
      ...preview, importToken, existingTargets, currentCatalogRevision, comparison,
      replaces: { count: Object.keys(replaced).length, serviceNames: Object.values(replaced).map((service) => service.name) }
    });
  } catch (error) {
    errorResponse(response, 400, error.message || "No se pudo leer el archivo de servicios.");
  } finally { activeWarehouseImports -= 1; }
}

async function previewEquipmentEventFile(request, response) {
  if (activeWarehouseImports >= 2) {
    errorResponse(response, 429, "Ya se están leyendo otros archivos. Intente de nuevo en unos segundos.");
    return;
  }
  activeWarehouseImports += 1;
  try {
    const contentType = String(request.headers["content-type"] || "");
    const multipart = /^multipart\/form-data(?:\s*;|\s*$)/i.test(contentType);
    // Bound the entire form before parsing it, including fields and headers.
    // Raw uploads keep the original exact file limit for older clients.
    const maxUploadBytes = maxWarehouseImportBytes + (multipart ? 64 * 1024 : 0);
    let fileName, selectedSheets, mimeType = contentType.split(";")[0];
    try {
      if (!multipart) fileName = decodeURIComponent(String(request.headers["x-file-name"] || ""));
      selectedSheets = request.headers["x-event-sheets"] ? JSON.parse(decodeURIComponent(request.headers["x-event-sheets"])) : undefined;
    } catch { throw Object.assign(new Error("El nombre del archivo o las hojas seleccionadas no son válidos."), { statusCode: 400 }); }
    if (!multipart && (!/\.(xlsx|pdf)$/i.test(fileName) || fileName.length > 250)) throw Object.assign(new Error("Seleccione un archivo Excel .xlsx o PDF con texto."), { statusCode: 400 });
    if (Number(request.headers["content-length"] || 0) > maxUploadBytes) {
      errorResponse(response, 413, "El archivo supera el límite de 15 MB."); return;
    }
    const chunks = []; let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxUploadBytes) { errorResponse(response, 413, "El archivo supera el límite de 15 MB."); return; }
      chunks.push(chunk);
    }
    if (!size) throw Object.assign(new Error("El archivo está vacío."), { statusCode: 400 });
    let bytes = Buffer.concat(chunks);
    if (multipart) {
      let fields;
      try { fields = [...(await new Response(bytes, { headers: { "Content-Type": contentType } }).formData()).entries()]; }
      catch { throw Object.assign(new Error("No se recibió el archivo completo. Vuelva a seleccionarlo para reintentar."), { statusCode: 400 }); }
      const files = fields.filter(([, value]) => typeof value !== "string");
      const selections = fields.filter(([name]) => name === "selectedSheets");
      if (files.length !== 1 || files[0][0] !== "file" || typeof files[0][1]?.arrayBuffer !== "function"
          || fields.filter(([name]) => name === "file").length !== 1
          || selections.length > 1 || selections.some(([, value]) => typeof value !== "string")
          || fields.some(([name]) => !["file", "selectedSheets"].includes(name))) {
        throw Object.assign(new Error("Seleccione un solo archivo Excel o PDF para importar."), { statusCode: 400 });
      }
      const file = files[0][1];
      fileName = file.name; mimeType = file.type;
      if (typeof fileName !== "string" || !/\.(xlsx|pdf)$/i.test(fileName) || fileName.length > 250) throw Object.assign(new Error("Seleccione un archivo Excel .xlsx o PDF con texto."), { statusCode: 400 });
      if (file.size > maxWarehouseImportBytes) { errorResponse(response, 413, "El archivo supera el límite de 15 MB."); return; }
      if (!file.size) throw Object.assign(new Error("El archivo está vacío."), { statusCode: 400 });
      if (selections.length) {
        try { selectedSheets = JSON.parse(selections[0][1]); }
        catch { throw Object.assign(new Error("Las hojas seleccionadas no son válidas."), { statusCode: 400 }); }
      }
      bytes = Buffer.from(await file.arrayBuffer());
    }
    const preview = await parseEventFile(bytes, { fileName, mimeType, selectedSheets });
    jsonResponse(response, 200, { ...preview, preview: true, productionMutations: 0 });
  } catch (error) {
    errorResponse(response, error.statusCode || 400, error.message || "No se pudo leer el archivo de eventos.");
  } finally { activeWarehouseImports -= 1; }
}

async function downloadProvisionalEquipmentReport(payload, response) {
  const mode = String(payload?.mode || "master");
  if (!["master", "summary", "rent", "purchase", "transfer", "completion", "plan"].includes(mode)) {
    errorResponse(response, 400, "Seleccione resumen, trasiego, equipo pendiente, renta, compra o Excel máster."); return;
  }
  const format = payload?.format === undefined ? (mode === "master" ? "xlsx" : "pdf") : payload.format;
  if (mode === "plan" && format !== "json" || format === "json" && mode !== "plan") {
    errorResponse(response, 400, "La revisión del plan usa el formato JSON."); return;
  }
  if (!["html", "pdf", "xlsx", "json"].includes(format)
      || format === "html" && !["transfer", "completion", "rent", "purchase"].includes(mode)
      || format === "xlsx" && mode !== "master" || format === "pdf" && mode === "master") {
    errorResponse(response, 400, "Seleccione un formato válido para este reporte: vista imprimible, PDF o Excel máster."); return;
  }
  if (payload?.reportSnapshotId !== undefined && (!["transfer", "completion"].includes(mode) || !["html", "pdf"].includes(format)
      || typeof payload.reportSnapshotId !== "string" || !payload.reportSnapshotId.trim() || payload.reportSnapshotId.length > 240)) {
    errorResponse(response, 400, "La versión del plan del reporte no es válida."); return;
  }
  // The browser submits current drafts only. Quantities, classifications and
  // stock movements ALWAYS come from the active server warehouse snapshot.
  const inventory = readWarehouseInventory();
  // Persisted transfer decisions are read from the current agenda, never from
  // the posted draft. The shared engine validates them and selected draft IDs
  // again against these events and this inventory without saving either one.
  const current = equipmentEventStore.readEvents();
  const reportOptions = { transfers: current.transfers || [], storedEvents: current.events || [] };
  const model = format === "html" ? createEquipmentPlanningReportModel(payload, inventory, reportOptions)
    : ["transfer", "completion"].includes(mode) ? createEquipmentTransferReportModel(payload, inventory, reportOptions) : createEquipmentReportModel(payload, inventory, reportOptions);
  if (payload?.reportSnapshotId !== undefined && payload.reportSnapshotId !== model.draftLogistics.snapshotId) {
    errorResponse(response, 409, "El inventario o el plan cambió. Vuelva a calcular el trasiego antes de descargar."); return;
  }
  if (mode === "plan") {
    jsonResponse(response, 200, { ...createEquipmentPlanResponse(model.draftLogistics), reportMeta: {
      counts: model.counts, pending: model.pending, inventorySavedAt: model.inventorySavedAt
    }, revision: current.revision, inventorySavedAt: model.inventorySavedAt, productionMutations: 0 });
    return;
  }
  const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Guatemala", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(model.createdAt));
  const period = [model.from, model.to].filter(Boolean).join("_a_") || localDate;
  const labels = { master: "Resumen-master", summary: "Resumen-equipo", rent: "Resumen-renta", purchase: "Resumen-compra", transfer: "Resumen-trasiego", completion: "Equipo-pendiente-trasiego" };
  if (format === "html") {
    // Rendering a view never joins the Chromium/save queue. It is a snapshot
    // for the user's browser to display and print, with no persistent writes.
    const buffer = Buffer.from(renderEquipmentPlanningReportHtml(model, mode), "utf8");
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Content-Length": buffer.length,
      "Content-Disposition": `inline; filename="${labels[mode]}-PROVISIONAL-${period}.html"`,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      "X-Equipment-Report-Status": "provisional", "X-Equipment-Report-Format": "html",
      "X-Equipment-Report-Events": String(model.counts.events), "X-Equipment-Report-Rows": String(model.counts.equipmentRows),
      "X-Equipment-Report-Source-Cells": String(model.counts.sourceCells), "X-Equipment-Report-Pending": String(model.pending.length)
    });
    response.end(buffer);
    return;
  }
  const fileName = `${labels[mode]}-PROVISIONAL-${period}.${mode === "master" ? "xlsx" : "pdf"}`;
  let buffer;
  if (mode === "master") buffer = Buffer.from(await (await createEquipmentMasterWorkbook(model)).xlsx.writeBuffer());
  else {
    // Ephemeral printing has no event-store save, warehouse dispatch, receipt,
    // sidecar JSON or permanent generated-report path.
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "equipo-reporte-provisional-"));
    try {
      const target = path.join(tempDir, "reporte.pdf");
      await generatePdf(renderEquipmentReportHtml(model, mode), target, {
        documentSelector: ".equipment-pdf-document", pageSelector: ".equipment-pdf-document",
        missingMessage: "No se encontró el contenido del reporte provisional.", htmlFileName: "reporte-provisional.html",
        paperWidth: 11, paperHeight: 8.5
      });
      buffer = await fsp.readFile(target);
    } finally { await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {}); }
  }
  response.writeHead(200, {
    "Content-Type": mode === "master" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf",
    "Content-Disposition": `attachment; filename="${fileName}"`, "Content-Length": buffer.length,
    "Cache-Control": "no-store", "X-Equipment-Report-Status": "provisional",
    "X-Equipment-Report-Events": String(model.counts.events), "X-Equipment-Report-Rows": String(model.counts.equipmentRows),
    "X-Equipment-Report-Pending": String(model.pending.length)
  });
  response.end(buffer);
}

function validateEquipmentOcrReview(event) {
  const seen = new Set(), cells = [], stack = [event];
  let hasOcrPages = false;
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (Object.hasOwn(value, "ocrConfidence")) cells.push(value);
    if (Array.isArray(value.ocrPages) && value.ocrPages.length) hasOcrPages = true;
    for (const child of Object.values(value)) if (child && typeof child === "object") stack.push(child);
  }
  if (cells.some(cell => typeof cell.ocrConfidence !== "number" || !Number.isFinite(cell.ocrConfidence) || cell.ocrConfidence < 90 || cell.ocrConfidence > 100)) {
    throw Object.assign(new Error("El OCR contiene celdas poco legibles o una confianza no verificable. Use el Excel original o corrija el escaneo antes de confirmar. Aceptar advertencias o marcar la revisión no habilita estas celdas. No se registró ninguna reserva ni salida."), { statusCode: 422 });
  }
  if ((cells.length || hasOcrPages) && event?.sourceImport?.ocrReview?.reviewed !== true) {
    throw Object.assign(new Error("Compare las cantidades y descripciones reconocidas con el PDF original y registre su revisión OCR antes de confirmar. No se registró ninguna reserva ni salida."), { statusCode: 422 });
  }
}

function validateEquipmentEventConfirmation(id, payload, inventory) {
  const event = normalizeEvent(id, payload?.event);
  validateEquipmentOcrReview(event);
  const state = inventory?.state || inventory || {};
  const activeItems = (state.items || []).filter(item => item && !item.archived);
  const inventoryResolver = EquipmentIdentity.createResolver(activeItems);
  for (const section of event.sections) for (const raw of section.items) {
    const line = Array.isArray(raw) ? { quantity: raw[0], description: raw[1] } : raw;
    if (Number(line.quantity) === 0) continue;
    const purchased = resolveEquipmentPurchasedLine(event, line, inventory);
    const identity = purchased !== line
      ? { item: activeItems.find(item => String(item.id) === String(purchased.warehouseInventoryId)) }
      : inventoryResolver.resolve(line);
    const choice = effectiveEquipmentProcurementChoice(purchased, inventory, identity);
    if (["rent", "purchase"].includes(choice)) continue;
    if (choice === "save") throw Object.assign(new Error(`Registre el ingreso real de «${line.description}» en Contabilidad, o elija rentar o comprar antes de confirmar la reserva. Puede descargar el provisional sin guardar.`), { statusCode: 422 });
    if (!identity.item || line.inventoryMatchUnresolved === true) throw Object.assign(new Error(`Identifique el equipo «${line.description}», o elija rentar o comprar antes de confirmar. Puede descargar el provisional sin guardar. No se registró ninguna reserva.`), { statusCode: 422 });
    if (EquipmentIdentity.classification(identity.item).pending) throw Object.assign(new Error(`Revise y confirme la clasificación de «${identity.item.name}» en Contabilidad de Equipo antes de reservar. Puede descargar el provisional sin guardar. No se registró ninguna reserva.`), { statusCode: 422 });
  }
  return event;
}

async function saveImportedEquipmentServices(payload, request, response) {
  pruneEquipmentImportPreviews();
  const entry = equipmentServiceImportPreviews.get(String(payload?.importToken || ""));
  if (!entry || entry.owner !== equipmentImportOwner(request)) {
    errorResponse(response, 410, "La revisión del archivo venció. Vuelva a importarlo para comparar la fuente actual."); return;
  }
  const mode = payload?.mode === undefined ? "add_new" : payload.mode;
  const decisions = payload?.services;
  const decisionFingerprint = equipmentServiceImportPlan.stable({ mode, baseCatalogVersion: payload?.baseCatalogVersion,
    services: Array.isArray(decisions) ? [...decisions].sort((a, b) => a?.index - b?.index) : decisions });
  if (entry.completed) {
    if (decisionFingerprint !== entry.decisionFingerprint) errorResponse(response, 409, "Este archivo ya se guardó con otra selección. Vuelva a importarlo para cambiarla.");
    else jsonResponse(response, 200, entry.completed);
    return;
  }
  try {
    const { base, current, catalog, verification, plan } = equipmentServiceImportReviewedPlan(entry, payload);
    if (plan.blockers.length) {
      errorResponse(response, 422, plan.blockers.join(" ")); return;
    }
    if (payload.mode !== undefined && !String(payload.planFingerprint || "").trim()) {
      errorResponse(response, 428, "Revise y confirme el plan antes de guardar cambios. Falta la versión del plan."); return;
    }
    if (payload.planFingerprint !== undefined && payload.planFingerprint !== plan.fingerprint) {
      errorResponse(response, 409, "El plan cambió desde la confirmación. Vuelva a revisarlo antes de guardar; no se aplicó ningún cambio."); return;
    }
    if (plan.operations.every(operation => operation.kind === "keep") && !plan.removedIds.length) {
      const result = { groups: current.groups, services: {}, removedServiceIds: current.removedServiceIds,
        addedCount: 0, updatedCount: 0, unchangedCount: plan.summary.unchanged, removedCount: 0,
        planSummary: plan.summary, mode: plan.mode, importId: entry.importId, savedAt: current.savedAt, sourceFileUrl: "" };
      entry.completed = result; entry.decisionFingerprint = decisionFingerprint;
      entry.buffer = null; entry.preview = null; entry.bytes = Buffer.byteLength(JSON.stringify(result));
      jsonResponse(response, 200, result); return;
    }
    const next = JSON.parse(JSON.stringify(current)), imported = {}, removedIds = new Set(next.removedServiceIds || []);
    const importedAt = new Date().toISOString(), bookKey = equipmentImportBookKey(entry.preview.source.fileName);
    const effectiveServices = { ...catalog.services };
    for (const id of plan.removedIds) {
      const previous = catalog.services[id];
      delete next.services[id]; delete effectiveServices[id]; removedIds.add(id);
      next.retiredServices[id] = { name: String(previous.name || ""), groupId: previous.groupId || "",
        bookKey: previous.importSource?.bookKey || "", retiredAt: importedAt, retiredByImport: entry.importId };
    }
    for (const operation of plan.operations) {
      if (operation.kind === "keep") continue;
      const index = operation.index, sourceService = entry.preview.services[index], serviceId = operation.targetId;
      const importSource = { authoritative: true, importId: entry.importId, bookKey,
        fileName: entry.preview.source.fileName, sourceName: sourceService.name,
        sourceHash: entry.preview.source.sha256,
        ...(sourceService.sourceSheet ? { sourceSheet: sourceService.sourceSheet } : {}),
        ...(Number.isInteger(sourceService.sourceTableIndex) ? { sourceTableIndex: sourceService.sourceTableIndex } : {}),
        sourceRefs: sourceService.sourceRefs || [], sourceFileUrl: "/api/cuadros-equipo/fuentes/" + entry.importId };
      const validatedSections = normalizeEquipmentCatalogSections(sourceService.mainSections.map(section => ({
        ...section, importSource: { ...(section.importSource || {}), ...importSource }
      })), true);
      const mainSections = validatedSections.map((section, sectionIndex) => ({ ...section,
        id: entry.importId + "-s" + index + "-" + sectionIndex,
        notes: sourceService.mainSections[sectionIndex].notes || [], rows: sourceService.mainSections[sectionIndex].rows || [] }));
      if (!mainSections.some(section => section.items.length)) throw new Error("Cada servicio debe incluir al menos una línea de equipo con cantidad válida.");
      const service = { name: operation.name, mainSections, audioOptions: {}, custom: true,
        ...(sourceService.notes !== undefined ? { notes: JSON.parse(JSON.stringify(sourceService.notes)) } : {}),
        groupId: operation.groupId, updatedAt: importedAt, importSource };
      imported[serviceId] = service; next.services[serviceId] = service; effectiveServices[serviceId] = service;
      removedIds.delete(serviceId); delete next.retiredServices[serviceId];
    }
    // Include surviving base services when rebuilding memberships. A selective
    // import must not remove an unrelated base service from its visible group.
    for (const group of plan.groups) next.groups[group.id] = { ...group,
      serviceIds: Object.entries(effectiveServices).filter(([, service]) => service.groupId === group.id).map(([id]) => id) };
    next.removedServiceIds = [...removedIds];
    const format = entry.preview.source.format === "pdf" ? "pdf" : "xlsx";
    const sha256 = crypto.createHash("sha256").update(entry.buffer).digest("hex");
    next.imports[entry.importId] = { id: entry.importId, fileName: entry.preview.source.fileName, format, sha256,
      importedAt, serviceIds: plan.operations.map(operation => operation.targetId), verification,
      mode: plan.mode, planFingerprint: plan.fingerprint, summary: plan.summary,
      decisions: plan.operations.map(({ index, kind, targetId }) => ({ index, kind, targetId })) };
    next.savedAt = importedAt; next.version = 3;
    await fsp.mkdir(equipmentServiceSourcesDir, { recursive: true });
    for (const [fileName, contents] of [[entry.importId + "." + format, entry.buffer],
      [entry.importId + ".json", JSON.stringify({ ...entry.preview, verification, sha256, importedAt,
        appliedPlan: equipmentServiceImportPublicPlan(plan) }, null, 2)]]) {
      const target = path.join(equipmentServiceSourcesDir, fileName), temporary = target + ".tmp-" + process.pid;
      await fsp.writeFile(temporary, contents, { mode: 0o600 }); await fsp.rename(temporary, target);
    }
    await writeEquipmentCatalogOverrides(next);
    // This is a delta, deliberately without baseCatalogVersion: the existing
    // browser merger preserves every unrelated current service on selective import.
    const result = { groups: next.groups, services: imported, removedServiceIds: next.removedServiceIds,
      addedCount: plan.summary.added, updatedCount: plan.summary.updated, unchangedCount: plan.summary.unchanged,
      removedCount: plan.summary.removed, planSummary: plan.summary, mode: plan.mode,
      importId: entry.importId, savedAt: importedAt, sourceFileUrl: "/api/cuadros-equipo/fuentes/" + entry.importId };
    entry.completed = result; entry.decisionFingerprint = decisionFingerprint;
    entry.buffer = null; entry.preview = null; entry.bytes = Buffer.byteLength(JSON.stringify(result));
    jsonResponse(response, 200, result);
  } catch (error) { errorResponse(response, error.statusCode || 400, error.message || "No se pudo guardar el servicio importado."); }
}

function downloadEquipmentServiceSource(importId, response) {
  if (!/^[a-f0-9-]{36}$/i.test(importId)) {
    errorResponse(response, 404, "No se encontró el archivo de origen.");
    return;
  }
  const source = readEquipmentCatalogOverrides().imports[importId];
  if (!source || !["xlsx", "pdf"].includes(source.format)) {
    errorResponse(response, 404, "No se encontró el archivo de origen.");
    return;
  }
  const target = path.join(equipmentServiceSourcesDir, importId + "." + source.format);
  if (!fs.existsSync(target)) {
    errorResponse(response, 404, "No se encontró el archivo de origen.");
    return;
  }
  response.writeHead(200, {
    "Content-Type": source.format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(source.fileName),
    "Cache-Control": "no-store"
  });
  fs.createReadStream(target).pipe(response);
}

const authConfigPath = path.join(dataDir, "cotizador-auth.json");
const passwordHashIterations = 210000;

function hashPassword(password, salt, iterations = passwordHashIterations) {
  return crypto.pbkdf2Sync(String(password || ""), salt, iterations, 32, "sha256").toString("hex");
}

function newPasswordHash(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    algorithm: "pbkdf2-sha256",
    iterations: passwordHashIterations,
    salt,
    hash: hashPassword(password, salt)
  };
}

function writeAuthConfig(config) {
  fs.writeFileSync(authConfigPath, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function loadAuthConfig() {
  const envPassword = process.env.COTIZADOR_ADMIN_PASSWORD;
  const envHash = process.env.COTIZADOR_ADMIN_PASSWORD_HASH;
  const envSalt = process.env.COTIZADOR_ADMIN_PASSWORD_SALT;
  const envIterations = Number.parseInt(process.env.COTIZADOR_ADMIN_PASSWORD_ITERATIONS || "", 10);
  const envConfig = {
    username: process.env.COTIZADOR_ADMIN_USER || "LiveAdmon",
    password: envPassword
      ? newPasswordHash(envPassword)
      : envHash && envSalt
        ? {
            algorithm: "pbkdf2-sha256",
            iterations: Number.isFinite(envIterations) && envIterations > 0 ? envIterations : passwordHashIterations,
            salt: envSalt,
            hash: envHash
          }
        : newPasswordHash(crypto.randomBytes(32).toString("hex")),
    sessionSecret: process.env.COTIZADOR_SESSION_SECRET || crypto.randomBytes(32).toString("hex")
  };

  try {
    const stored = JSON.parse(fs.readFileSync(authConfigPath, "utf8"));
    const resolved = {
      username: String(stored.username || envConfig.username),
      password: stored.password?.hash ? stored.password : envConfig.password,
      sessionSecret: String(stored.sessionSecret || envConfig.sessionSecret)
    };
    return resolved;
  } catch {
    writeAuthConfig(envConfig);
    return envConfig;
  }
}

const authConfig = loadAuthConfig();
const liveUsers = createLiveUserStore({ directory: dataDir, legacyAdmin: authConfig });

const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS quotes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quote_number TEXT NOT NULL,
    quote_code TEXT,
    quote_date TEXT,
    event_date TEXT,
    client_name TEXT,
    client_phone TEXT,
    event_place TEXT,
    package_name TEXT,
    service_name TEXT,
    total REAL,
    file_name TEXT NOT NULL,
    pdf_path TEXT NOT NULL,
    quote_data TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS requirement_collaborators (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_key TEXT UNIQUE,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS requirement_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_key TEXT UNIQUE,
    collaborator_id INTEGER NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pendiente',
    assigned_by TEXT,
    due_at TEXT,
    done_token TEXT NOT NULL UNIQUE,
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (collaborator_id) REFERENCES requirement_collaborators(id)
  );

  CREATE TABLE IF NOT EXISTS requirement_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER,
    collaborator_id INTEGER,
    action TEXT NOT NULL,
    collaborator_name TEXT,
    collaborator_phone TEXT,
    description TEXT,
    status TEXT,
    assigned_by TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_quotes_quote_number ON quotes (quote_number);
  CREATE INDEX IF NOT EXISTS idx_quotes_client_name ON quotes (client_name);
  CREATE INDEX IF NOT EXISTS idx_quotes_quote_date ON quotes (quote_date);
  CREATE INDEX IF NOT EXISTS idx_quotes_event_date ON quotes (event_date);
  CREATE INDEX IF NOT EXISTS idx_requirement_tasks_collaborator ON requirement_tasks (collaborator_id);
  CREATE INDEX IF NOT EXISTS idx_requirement_tasks_status ON requirement_tasks (status);
  CREATE INDEX IF NOT EXISTS idx_requirement_history_created ON requirement_history (created_at);
`);

function addColumnIfMissing(tableName, columnName, columnSql) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (columns.some((column) => column.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnSql}`);
}

addColumnIfMissing("requirement_tasks", "completed_by", "completed_by TEXT");
addColumnIfMissing("requirement_tasks", "completed_at", "completed_at TEXT");
addColumnIfMissing("requirement_tasks", "assigned_by", "assigned_by TEXT");
addColumnIfMissing("requirement_tasks", "due_at", "due_at TEXT");
addColumnIfMissing("requirement_history", "completed_by", "completed_by TEXT");
addColumnIfMissing("requirement_history", "assigned_by", "assigned_by TEXT");

db.exec(`
  DROP TRIGGER IF EXISTS lock_requirement_collaborators_archive;

  CREATE TRIGGER IF NOT EXISTS lock_requirement_collaborators_delete
  BEFORE DELETE ON requirement_collaborators
  BEGIN
    SELECT RAISE(ABORT, 'Historial protegido: no se pueden borrar colaboradores.');
  END;

  CREATE TRIGGER IF NOT EXISTS lock_requirement_tasks_delete
  BEFORE DELETE ON requirement_tasks
  BEGIN
    SELECT RAISE(ABORT, 'Historial protegido: no se pueden borrar tareas.');
  END;

  CREATE TRIGGER IF NOT EXISTS lock_requirement_history_delete
  BEFORE DELETE ON requirement_history
  BEGIN
    SELECT RAISE(ABORT, 'Historial protegido: no se puede borrar el historial.');
  END;

  CREATE TRIGGER IF NOT EXISTS lock_requirement_history_update
  BEFORE UPDATE ON requirement_history
  BEGIN
    SELECT RAISE(ABORT, 'Historial protegido: no se puede modificar el historial.');
  END;
`);

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function writeDatabaseBackup(backupPath) {
  const tempPath = path.join(
    backupDir,
    `.tmp-${path.basename(backupPath)}-${process.pid}-${Date.now()}`
  );
  try {
    db.exec(`VACUUM INTO ${sqlLiteral(tempPath)}`);
    fs.renameSync(tempPath, backupPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw error;
  }
}

function createDailyDatabaseBackup() {
  try {
    const quoteTotal = db.prepare("SELECT COUNT(*) AS total FROM quotes").get().total;
    const requirementTotal = db.prepare("SELECT COUNT(*) AS total FROM requirement_tasks").get().total;
    const total = quoteTotal + requirementTotal;
    if (!total) return;

    const today = new Date().toISOString().slice(0, 10);
    const backupPath = path.join(backupDir, `cotizaciones-${today}.sqlite`);
    if (!fs.existsSync(backupPath)) writeDatabaseBackup(backupPath);
    writeDatabaseBackup(path.join(backupDir, "cotizaciones-ultima.sqlite"));
  } catch (error) {
    console.warn(`No se pudo crear respaldo de cotizaciones: ${error.message}`);
  }
}

createDailyDatabaseBackup();

function jsonResponse(response, statusCode, data) {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

function errorResponse(response, statusCode, message) {
  jsonResponse(response, statusCode, { error: message });
}

function base64UrlEncode(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

function timingSafeTextEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ""), "utf8");
  const rightBuffer = Buffer.from(String(right || ""), "utf8");
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCookies(request) {
  return String(request.headers.cookie || "")
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean)
    .reduce((cookies, item) => {
      const separator = item.indexOf("=");
      if (separator === -1) return cookies;
      cookies[decodeURIComponent(item.slice(0, separator))] = decodeURIComponent(item.slice(separator + 1));
      return cookies;
    }, {});
}

function signSession(payload) {
  const body = base64UrlEncode(JSON.stringify(payload));
  const signature = crypto
    .createHmac("sha256", authConfig.sessionSecret)
    .update(body)
    .digest("base64url");
  return `${body}.${signature}`;
}

function verifySessionToken(token) {
  const [body, signature] = String(token || "").split(".");
  if (!body || !signature) return null;
  const expected = crypto
    .createHmac("sha256", authConfig.sessionSecret)
    .update(body)
    .digest("base64url");
  if (!timingSafeTextEqual(signature, expected)) return null;

  try {
    const payload = JSON.parse(base64UrlDecode(body));
    if (!payload.exp || payload.exp < Date.now()) return null;
    if (!liveUsers.resolveSession(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

function authenticatedUser(request) {
  return authenticatedPrincipal(request)?.username || "";
}

function authenticatedPrincipal(request) {
  liveUsers.reload();
  const cookies = parseCookies(request);
  const session = verifySessionToken(cookies.cotizador_session);
  return session ? liveUsers.resolveSession(session) : null;
}

function liveSessionResponse(user) {
  return user ? { authenticated: true, user: user.username, username: user.username,
    userId: user.id, id: user.id, displayName: user.displayName, permissions: user.permissions,
    role: user.role, sessionVersion: user.sessionVersion, isDeveloper: isDeveloperIdentity(user),
    auditExempt: isDeveloperIdentity(user) }
    : { authenticated: false, user: "", permissions: [] };
}

function sessionCookie(request, token) {
  const secure =
    request.headers["x-forwarded-proto"] === "https" ||
    request.socket.encrypted ||
    process.env.NODE_ENV === "production";
  return [
    `cotizador_session=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=604800",
    secure ? "Secure" : ""
  ]
    .filter(Boolean)
    .join("; ");
}

function expiredSessionCookie() {
  return "cotizador_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0";
}

function verifyCredentials(username, password) {
  return Boolean(liveUsers.authenticate(username, password));
}

function requireAuth(request, response) {
  const user = authenticatedPrincipal(request);
  if (!user) {
    errorResponse(response, 401, "Inicie sesión para continuar.");
    return false;
  }
  if (!LiveAccess.canRoute(user, request.method, new URL(request.url, "http://local.invalid").pathname)) {
    errorResponse(response, 403, "Su usuario no tiene permiso para realizar esta acción.");
    return false;
  }
  return true;
}

function cleanFileName(value) {
  const baseName = path.basename(String(value || "cotizacion.pdf"));
  const cleanName = baseName
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const withName = cleanName || "cotizacion.pdf";
  return withName.toLocaleLowerCase("es-GT").endsWith(".pdf") ? withName : `${withName}.pdf`;
}

function publicEquipmentPdfPath(fileName) {
  return `/cuadros-equipo/${encodeURIComponent(fileName)}`;
}

function equipmentEditableJsonFileName(fileName) {
  const parsed = path.parse(cleanFileName(fileName || "cuadro-equipo.pdf"));
  return `${parsed.name}.requerimiento-equipo.json`;
}

function publicEquipmentFilePath(fileName) {
  return `/cuadros-equipo/${encodeURIComponent(fileName)}`;
}

function uniquePdfTarget(fileName) {
  const parsed = path.parse(cleanFileName(fileName));
  let candidate = `${parsed.name}${parsed.ext}`;
  let target = path.join(pdfDir, candidate);
  let counter = 2;

  while (fs.existsSync(target)) {
    candidate = `${parsed.name}-${counter}${parsed.ext}`;
    target = path.join(pdfDir, candidate);
    counter += 1;
  }

  return { fileName: candidate, target };
}

function uniqueEquipmentPdfTarget(fileName) {
  const parsed = path.parse(cleanFileName(fileName || "cuadro-equipo.pdf"));
  let candidate = `${parsed.name}${parsed.ext}`;
  let target = path.join(equipmentPdfDir, candidate);
  let counter = 2;

  while (fs.existsSync(target)) {
    candidate = `${parsed.name}-${counter}${parsed.ext}`;
    target = path.join(equipmentPdfDir, candidate);
    counter += 1;
  }

  return { fileName: candidate, target };
}

function pdfUrl(fileName) {
  return `/cotizaciones-generadas/${encodeURIComponent(fileName)}`;
}

function publicOrigin(request) {
  const hostHeader = request.headers["x-forwarded-host"] || request.headers.host || "";
  const protoHeader = request.headers["x-forwarded-proto"] || "";
  const proto = protoHeader ? String(protoHeader).split(",")[0].trim() : request.socket.encrypted ? "https" : "http";
  const hostName = String(hostHeader).split(",")[0].trim();
  return hostName ? `${proto}://${hostName}` : "";
}

function absolutePdfUrl(request, fileName) {
  const origin = publicOrigin(request);
  return origin ? new URL(pdfUrl(fileName), origin).href : pdfUrl(fileName);
}

function existingPdfPath(row) {
  const storedPath = path.resolve(String(row?.pdf_path || ""));
  if (storedPath.startsWith(pdfDir)) return storedPath;
  return path.join(pdfDir, row.file_name);
}

function updatePdfTarget(row) {
  return {
    fileName: row.file_name,
    target: existingPdfPath(row)
  };
}

function browserCandidates() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);

  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  }

  if (process.platform === "win32") {
    const programFiles = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
      .filter(Boolean);
    programFiles.forEach((basePath) => {
      candidates.push(
        path.join(basePath, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(basePath, "Microsoft", "Edge", "Application", "msedge.exe")
      );
    });
  }

  candidates.push("google-chrome", "chrome", "chromium", "chromium-browser", "msedge");
  return candidates;
}

function findBrowserExecutable() {
  if (cachedBrowserPath !== undefined) return cachedBrowserPath;

  for (const candidate of browserCandidates()) {
    if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
      cachedBrowserPath = candidate;
      return cachedBrowserPath;
    }
    if (!path.isAbsolute(candidate)) {
      const result = spawnSync(candidate, ["--version"], { stdio: "ignore" });
      if (result.status === 0) {
        cachedBrowserPath = candidate;
        return cachedBrowserPath;
      }
    }
  }

  cachedBrowserPath = "";
  return cachedBrowserPath;
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForDevToolsPort(profileDir, child) {
  const activePortFile = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + 10000;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error("Chrome se cerró antes de preparar el motor de PDF.");
    }

    try {
      const [portLine] = (await fsp.readFile(activePortFile, "utf8")).trim().split(/\r?\n/);
      const debugPort = Number.parseInt(portLine, 10);
      if (Number.isFinite(debugPort) && debugPort > 0) return debugPort;
    } catch {
      // Chrome creates DevToolsActivePort after its profile is ready.
    }

    await wait(50);
  }

  throw new Error("Chrome tardó demasiado en preparar el motor de PDF.");
}

class CdpConnection {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("No se pudo conectar con el motor de PDF.")),
        8000
      );
      this.socket.addEventListener(
        "open",
        () => {
          clearTimeout(timeout);
          resolve();
        },
        { once: true }
      );
      this.socket.addEventListener(
        "error",
        () => {
          clearTimeout(timeout);
          reject(new Error("No se pudo conectar con el motor de PDF."));
        },
        { once: true }
      );
    });

    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(
        typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8")
      );
      if (!message.id || !this.pending.has(message.id)) return;

      const { resolve, reject, timeout } = this.pending.get(message.id);
      clearTimeout(timeout);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || "Chrome no pudo generar el PDF."));
      else resolve(message.result || {});
    });

    this.socket.addEventListener("close", () => {
      this.rejectPending(new Error("El motor de PDF se cerró inesperadamente."));
    });
  }

  rejectPending(error) {
    for (const { reject, timeout } of this.pending.values()) {
      clearTimeout(timeout);
      reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, sessionId) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("El motor de PDF no está disponible."));
    }

    const id = this.nextId;
    this.nextId += 1;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Chrome tardó demasiado al ejecutar ${method}.`));
      }, 20000);
      this.pending.set(id, { resolve, reject, timeout });
      this.socket.send(JSON.stringify(message));
    });
  }

  close() {
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) this.socket.close();
    this.rejectPending(new Error("El motor de PDF fue cerrado."));
  }
}

class ReusablePdfEngine {
  constructor(browserPath, profileDir, child, connection, targetId, sessionId, frameId) {
    this.browserPath = browserPath;
    this.profileDir = profileDir;
    this.child = child;
    this.connection = connection;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.frameId = frameId;
    this.closed = false;
  }

  static async create(browserPath) {
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cotizador-live-browser-"));
    const args = [
      "--headless=new",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-allow-origins=*",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank"
    ];
    const child = spawn(browserPath, args, { stdio: ["ignore", "ignore", "ignore"] });

    try {
      const debugPort = await waitForDevToolsPort(profileDir, child);
      const versionResponse = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (!versionResponse.ok) throw new Error("Chrome no publicó su interfaz de impresión.");
      const version = await versionResponse.json();
      const connection = new CdpConnection(version.webSocketDebuggerUrl);
      await connection.connect();
      const { targetId } = await connection.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await connection.send("Target.attachToTarget", {
        targetId,
        flatten: true
      });
      await connection.send("Page.enable", {}, sessionId);
      await connection.send("Runtime.enable", {}, sessionId);
      const { frameTree } = await connection.send("Page.getFrameTree", {}, sessionId);
      const engine = new ReusablePdfEngine(
        browserPath,
        profileDir,
        child,
        connection,
        targetId,
        sessionId,
        frameTree.frame.id
      );
      child.once("exit", () => {
        engine.closed = true;
      });
      return engine;
    } catch (error) {
      child.kill();
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async print(html, pdfPath, options = {}) {
    if (this.closed) throw new Error("El motor de PDF ya no está disponible.");
    const documentSelector = options.documentSelector || "#quoteDocument";
    const pageSelector = options.pageSelector || ".quote-document";
    const missingMessage =
      options.missingMessage || "No se encontró la cotización dentro del HTML enviado al PDF.";
    const sizeMessage =
      options.sizeMessage || "La cotización no tiene tamaño visible para imprimir.";
    const emptyMessage =
      options.emptyMessage || "La cotización no tiene contenido visible para guardar.";

    await this.connection.send(
      "Page.setDocumentContent",
      { frameId: this.frameId, html },
      this.sessionId
    );
    await this.connection.send(
      "Runtime.evaluate",
      {
        expression: `new Promise((resolve) => {
          const images = [...document.images];
          const imageReady = images.map((image) => image.complete
            ? Promise.resolve()
            : new Promise((done) => {
                image.addEventListener("load", done, { once: true });
                image.addEventListener("error", done, { once: true });
              }));
          Promise.all([document.fonts ? document.fonts.ready : Promise.resolve(), ...imageReady])
            .then(() => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        })`,
        awaitPromise: true,
        returnByValue: true
      },
      this.sessionId
    );
    const renderCheck = await this.connection.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const documentNode = document.querySelector(${JSON.stringify(documentSelector)});
          const quotePage = document.querySelector(${JSON.stringify(pageSelector)});
          const rect = quotePage ? quotePage.getBoundingClientRect() : null;
          const text = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
          const images = [...document.images].length;
          if (!documentNode || !quotePage) {
            return { ok: false, message: ${JSON.stringify(missingMessage)} };
          }
          if (!rect || rect.width < 100 || rect.height < 100) {
            return { ok: false, message: ${JSON.stringify(sizeMessage)} };
          }
          if (text.length < 20 && images === 0) {
            return { ok: false, message: ${JSON.stringify(emptyMessage)} };
          }
          return { ok: true, textLength: text.length, width: rect.width, height: rect.height, images };
        })()`,
        returnByValue: true
      },
      this.sessionId
    );
    const check = renderCheck.result?.value || {};
    if (!check.ok) throw new Error(check.message || "No se pudo preparar el contenido del PDF.");
    const { data } = await this.connection.send(
      "Page.printToPDF",
      {
        displayHeaderFooter: false,
        printBackground: true,
        preferCSSPageSize: true,
        paperWidth: options.paperWidth || 8.5,
        paperHeight: options.paperHeight || 13,
        marginTop: 0.18,
        marginBottom: 0.18,
        marginLeft: 0.18,
        marginRight: 0.18
      },
      this.sessionId
    );
    if (!data) throw new Error("Chrome generó un PDF vacío.");
    await fsp.writeFile(pdfPath, Buffer.from(data, "base64"));
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.connection.send("Browser.close").catch(() => {});
    this.connection.close();
    if (this.child.exitCode === null) this.child.kill();
    await fsp.rm(this.profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function getPdfEngine(browserPath) {
  if (!pdfEnginePromise) {
    pdfEnginePromise = ReusablePdfEngine.create(browserPath).catch((error) => {
      pdfEnginePromise = null;
      throw error;
    });
  }
  const engine = await pdfEnginePromise;
  if (engine.closed) {
    pdfEnginePromise = null;
    return getPdfEngine(browserPath);
  }
  return engine;
}

async function resetPdfEngine() {
  if (!pdfEnginePromise) return;
  const enginePromise = pdfEnginePromise;
  pdfEnginePromise = null;
  const engine = await enginePromise.catch(() => null);
  if (engine) await engine.close();
}

function runBrowserPrint(browserPath, htmlPath, pdfPath, profileDir) {
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--no-pdf-header-footer",
    "--print-to-pdf-no-header",
    `--user-data-dir=${profileDir}`,
    `--print-to-pdf=${pdfPath}`,
    pathToFileURL(htmlPath).href
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(browserPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    const pdfExists = () => {
      try {
        return fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 0;
      } catch {
        return false;
      }
    };
    const timeout = setTimeout(() => {
      if (pdfExists()) {
        child.kill("SIGTERM");
        finish();
        return;
      }

      child.kill("SIGKILL");
      finish(new Error("Chrome tardó demasiado en generar el PDF."));
    }, 20000);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", finish);
    child.on("close", (code) => {
      if (code === 0 || pdfExists()) finish();
      else finish(new Error(stderr.trim() || `Chrome terminó con código ${code}.`));
    });
  });
}

async function generatePdf(html, pdfPath, options = {}) {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error("No se encontró Google Chrome, Microsoft Edge o Chromium para generar el PDF.");
  }

  try {
    const engine = await getPdfEngine(browserPath);
    await engine.print(html, pdfPath, options);
    const stat = await fsp.stat(pdfPath);
    if (!stat.size) throw new Error("El PDF se generó vacío.");
    return;
  } catch (error) {
    await resetPdfEngine();
    if (
      /cotizaci[oó]n|cuadro de equipo|contenido|visible|imprimir/i.test(error.message || "")
    ) {
      throw error;
    }
  }

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cotizador-live-"));
  const htmlPath = path.join(tempDir, options.htmlFileName || "cotizacion.html");
  const profileDir = path.join(tempDir, "chrome-profile");

  try {
    await fsp.writeFile(htmlPath, html, "utf8");
    await fsp.mkdir(profileDir, { recursive: true });
    await runBrowserPrint(browserPath, htmlPath, pdfPath, profileDir);
    const stat = await fsp.stat(pdfPath);
    if (!stat.size) throw new Error("El PDF se generó vacío.");
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await resetPdfEngine();
    process.exit(0);
  });
}

function rowToRecord(row) {
  return {
    id: row.id,
    quoteNumber: row.quote_number,
    quoteCode: row.quote_code,
    quoteDate: row.quote_date,
    eventDate: row.event_date,
    clientName: row.client_name,
    clientPhone: row.client_phone,
    eventPlace: row.event_place,
    packageName: row.package_name,
    serviceName: row.service_name,
    total: row.total,
    fileName: row.file_name,
    pdfUrl: pdfUrl(row.file_name),
    createdAt: row.created_at
  };
}

function listQuotes(search, options = {}) {
  const text = String(search || "").trim();
  const all = options.all === true;
  const full = options.full === true;
  const limit = 80;
  const mapRecord = (row) => {
    const record = rowToRecord(row);
    if (full) {
      try { record.quoteData = JSON.parse(row.quote_data); } catch { record.quoteData = null; }
    }
    return record;
  };

  if (!text) {
    const rows = all
      ? db.prepare(`
          SELECT * FROM quotes
          ORDER BY length(quote_number) DESC, quote_number DESC, id DESC
        `).all()
      : db.prepare(`
          SELECT * FROM quotes
          ORDER BY length(quote_number) DESC, quote_number DESC, id DESC
          LIMIT ?
        `).all(limit);
    return rows.map(mapRecord);
  }

  const contains = `%${text}%`;
  const startsWith = `${text}%`;
  const sql = `
      SELECT * FROM quotes
      WHERE quote_number LIKE ?
         OR quote_code LIKE ?
         OR client_name LIKE ?
         OR client_phone LIKE ?
         OR quote_date LIKE ?
         OR event_date LIKE ?
         OR event_place LIKE ?
         OR file_name LIKE ?
      ORDER BY length(quote_number) DESC, quote_number DESC, id DESC
    `;
  const params = [startsWith, contains, contains, contains, contains, contains, contains, contains];
  const rows = all
    ? db.prepare(sql).all(...params)
    : db.prepare(`${sql} LIMIT ?`).all(...params, limit);
  return rows.map(mapRecord);
}

function getQuote(id) {
  const row = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);
  if (!row) return null;
  return {
    record: rowToRecord(row),
    quoteData: JSON.parse(row.quote_data)
  };
}

function normalizeWhatsappPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 8) return `502${digits}`;
  if (digits.startsWith("00")) return digits.slice(2);
  return digits;
}

function nowIso() {
  return new Date().toISOString();
}

function cleanRequirementText(value, fallback = "") {
  return String(value || fallback).replace(/\s+/g, " ").trim();
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeRequirementStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  return status === "realizado" || status === "hecho" || status === "done" ? "realizado" : "pendiente";
}

function newRequirementToken() {
  return crypto.randomBytes(18).toString("base64url");
}

function requirementDoneUrl(request, token) {
  const origin = publicOrigin(request);
  const pathName = `/requerimientos/realizado/${encodeURIComponent(token)}`;
  return origin ? new URL(pathName, origin).href : pathName;
}

function requirementHistoryLabel(action) {
  if (action === "task_created") return "Tarea creada";
  if (action === "task_status") return "Estado actualizado";
  if (action === "task_sent") return "WhatsApp enviado";
  if (action === "task_done_whatsapp") return "Realizado desde WhatsApp";
  if (action === "collaborator_created") return "Colaborador creado";
  if (action === "collaborator_updated") return "Colaborador actualizado";
  if (action === "collaborator_deleted") return "Colaborador eliminado";
  if (action === "local_import") return "Historial importado";
  return "Actualización";
}

function collaboratorRecord(row) {
  return {
    id: String(row.id),
    name: row.name,
    phone: row.phone,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function taskRecord(row, request) {
  const status = normalizeRequirementStatus(row.status);
  return {
    id: String(row.id),
    collaboratorId: String(row.collaborator_id),
    description: row.description,
    text: row.description,
    status,
    doneUrl: requirementDoneUrl(request, row.done_token),
    assignedBy: row.assigned_by || "",
    dueAt: row.due_at || "",
    completedBy: row.completed_by || "",
    completedAt: row.completed_at || "",
    sentAt: row.sent_at || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function historyRecord(row) {
  return {
    id: String(row.id),
    taskId: row.task_id ? String(row.task_id) : "",
    collaboratorId: row.collaborator_id ? String(row.collaborator_id) : "",
    action: row.action,
    actionLabel: requirementHistoryLabel(row.action),
    collaboratorName: row.collaborator_name || "",
    collaboratorPhone: row.collaborator_phone || "",
    description: row.description || "",
    status: normalizeRequirementStatus(row.status),
    assignedBy: row.assigned_by || "",
    completedBy: row.completed_by || "",
    createdAt: row.created_at
  };
}

function recordRequirementHistory({
  taskId = null,
  collaboratorId = null,
  action,
  collaboratorName = "",
  collaboratorPhone = "",
  description = "",
  status = "pendiente",
  assignedBy = "",
  completedBy = "",
  createdAt = nowIso()
}) {
  db.prepare(`
    INSERT INTO requirement_history (
      task_id,
      collaborator_id,
      action,
      collaborator_name,
      collaborator_phone,
      description,
      status,
      assigned_by,
      completed_by,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    taskId,
    collaboratorId,
    action,
    collaboratorName,
    collaboratorPhone,
    description,
    normalizeRequirementStatus(status),
    cleanRequirementText(assignedBy),
    cleanRequirementText(completedBy),
    createdAt
  );
}

function listRequirements(request) {
  const collaborators = db
    .prepare(`
      SELECT *
      FROM requirement_collaborators
      WHERE archived = 0
      ORDER BY lower(name), id
    `)
    .all()
    .map((row) => ({ ...collaboratorRecord(row), tasks: [] }));

  const collaboratorMap = new Map(collaborators.map((collaborator) => [collaborator.id, collaborator]));
  db.prepare(`
    SELECT *
    FROM requirement_tasks
    ORDER BY updated_at DESC, id DESC
  `)
    .all()
    .forEach((row) => {
      const collaborator = collaboratorMap.get(String(row.collaborator_id));
      if (collaborator) collaborator.tasks.push(taskRecord(row, request));
    });

  const history = db
    .prepare(`
      SELECT *
      FROM requirement_history
      ORDER BY created_at DESC, id DESC
      LIMIT 500
    `)
    .all()
    .map(historyRecord);

  return { collaborators, history };
}

function hasSqliteTable(database, tableName) {
  return Boolean(
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );
}

function countSqliteRows(database, tableName, whereSql = "") {
  if (!hasSqliteTable(database, tableName)) return 0;
  return database.prepare(`SELECT COUNT(*) AS total FROM ${tableName} ${whereSql}`).get().total;
}

function summarizeRequirementsDatabase(database, filePath = "") {
  const summary = {
    fileName: filePath ? path.basename(filePath) : "actual",
    modifiedAt: "",
    collaboratorsTotal: 0,
    collaboratorsActive: 0,
    collaboratorsArchived: 0,
    tasksTotal: 0,
    tasksDone: 0,
    tasksPending: 0,
    historyTotal: 0,
    collaborators: []
  };

  if (filePath) {
    try {
      summary.modifiedAt = fs.statSync(filePath).mtime.toISOString();
    } catch {}
  }

  if (!hasSqliteTable(database, "requirement_collaborators")) return summary;

  summary.collaboratorsTotal = countSqliteRows(database, "requirement_collaborators");
  summary.collaboratorsActive = countSqliteRows(database, "requirement_collaborators", "WHERE archived = 0");
  summary.collaboratorsArchived = countSqliteRows(database, "requirement_collaborators", "WHERE archived = 1");
  summary.tasksTotal = countSqliteRows(database, "requirement_tasks");
  summary.tasksDone = countSqliteRows(database, "requirement_tasks", "WHERE status = 'realizado'");
  summary.tasksPending = countSqliteRows(database, "requirement_tasks", "WHERE status != 'realizado'");
  summary.historyTotal = countSqliteRows(database, "requirement_history");

  if (hasSqliteTable(database, "requirement_tasks")) {
    summary.collaborators = database
      .prepare(`
        SELECT
          c.id,
          c.name,
          c.phone,
          c.archived,
          COUNT(t.id) AS tasks,
          SUM(CASE WHEN t.status = 'realizado' THEN 1 ELSE 0 END) AS done
        FROM requirement_collaborators c
        LEFT JOIN requirement_tasks t ON t.collaborator_id = c.id
        GROUP BY c.id
        ORDER BY lower(c.name), c.id
        LIMIT 50
      `)
      .all()
      .map((row) => ({
        id: String(row.id),
        name: row.name || "",
        phone: row.phone || "",
        archived: Number(row.archived || 0),
        tasks: Number(row.tasks || 0),
        done: Number(row.done || 0)
      }));
  } else {
    summary.collaborators = database
      .prepare(`
        SELECT id, name, phone, archived
        FROM requirement_collaborators
        ORDER BY lower(name), id
        LIMIT 50
      `)
      .all()
      .map((row) => ({
        id: String(row.id),
        name: row.name || "",
        phone: row.phone || "",
        archived: Number(row.archived || 0),
        tasks: 0,
        done: 0
      }));
  }

  return summary;
}

function listRequirementRecoveryBackups(response) {
  const backups = fs
    .readdirSync(backupDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"))
    .map((entry) => path.join(backupDir, entry.name))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)
    .map((filePath) => {
      let backupDb;
      try {
        backupDb = new DatabaseSync(filePath, { readOnly: true });
        return summarizeRequirementsDatabase(backupDb, filePath);
      } catch (error) {
        return {
          fileName: path.basename(filePath),
          modifiedAt: "",
          error: error.message,
          collaboratorsTotal: 0,
          collaboratorsActive: 0,
          collaboratorsArchived: 0,
          tasksTotal: 0,
          tasksDone: 0,
          tasksPending: 0,
          historyTotal: 0,
          collaborators: []
        };
      } finally {
        try {
          backupDb?.close();
        } catch {}
      }
    });

  jsonResponse(response, 200, {
    dataDir,
    dbPath,
    backupDir,
    current: summarizeRequirementsDatabase(db, dbPath),
    backups
  });
}

function uniqueRestoreClientKey(tableName, preferredKey, fallbackKey) {
  let candidate = preferredKey || fallbackKey;
  if (!candidate) return null;
  let suffix = 1;
  while (db.prepare(`SELECT id FROM ${tableName} WHERE client_key = ?`).get(candidate)) {
    suffix += 1;
    candidate = `${fallbackKey || preferredKey}:${suffix}`;
  }
  return candidate;
}

function findRequirementCollaboratorForRestore(row) {
  if (row.client_key) {
    const byKey = db.prepare("SELECT * FROM requirement_collaborators WHERE client_key = ?").get(row.client_key);
    if (byKey) return byKey;
  }

  const normalizedPhone = normalizeWhatsappPhone(row.phone);
  return (
    db
      .prepare("SELECT * FROM requirement_collaborators")
      .all()
      .find((existing) => {
        const samePhone = normalizedPhone && normalizeWhatsappPhone(existing.phone) === normalizedPhone;
        const sameName =
          String(existing.name || "").toLocaleLowerCase("es-GT") ===
          String(row.name || "").toLocaleLowerCase("es-GT");
        return samePhone || sameName;
      }) || null
  );
}

function readRequirementBackupRows(sourceDb) {
  if (!hasSqliteTable(sourceDb, "requirement_collaborators")) {
    return { collaborators: [], tasks: [], history: [] };
  }

  return {
    collaborators: sourceDb.prepare("SELECT * FROM requirement_collaborators ORDER BY id").all(),
    tasks: hasSqliteTable(sourceDb, "requirement_tasks")
      ? sourceDb.prepare("SELECT * FROM requirement_tasks ORDER BY id").all()
      : [],
    history: hasSqliteTable(sourceDb, "requirement_history")
      ? sourceDb.prepare("SELECT * FROM requirement_history ORDER BY id").all()
      : []
  };
}

function restoreRequirementBackup(payload, request, response) {
  const requestedFileName = path.basename(String(payload.fileName || ""));
  if (!requestedFileName || !requestedFileName.endsWith(".sqlite")) {
    errorResponse(response, 400, "Indique el archivo de respaldo SQLite a restaurar.");
    return;
  }

  const sourcePath = path.join(backupDir, requestedFileName);
  if (!fs.existsSync(sourcePath)) {
    errorResponse(response, 404, "No se encontró ese respaldo en el servidor.");
    return;
  }

  let sourceDb;
  try {
    sourceDb = new DatabaseSync(sourcePath, { readOnly: true });
    const sourceRows = readRequirementBackupRows(sourceDb);
    if (!sourceRows.collaborators.length && !sourceRows.tasks.length) {
      errorResponse(response, 404, "Ese respaldo no contiene colaboradores o tareas de requerimientos.");
      return;
    }

    const now = nowIso();
    const collaboratorMap = new Map();
    const stats = {
      source: requestedFileName,
      collaboratorsRestored: 0,
      collaboratorsUpdated: 0,
      tasksRestored: 0,
      tasksUpdated: 0,
      historyRestored: 0
    };

    db.exec("BEGIN IMMEDIATE");
    try {
      sourceRows.collaborators.forEach((row) => {
        const name = cleanRequirementText(row.name);
        const phone = cleanRequirementText(row.phone);
        if (!name || !phone) return;

        const existing = findRequirementCollaboratorForRestore(row);
        if (existing) {
          db.prepare(`
            UPDATE requirement_collaborators
            SET name = ?, phone = ?, archived = 0, updated_at = ?
            WHERE id = ?
          `).run(name, phone, now, existing.id);
          collaboratorMap.set(Number(row.id), Number(existing.id));
          stats.collaboratorsUpdated += 1;
          return;
        }

        const fallbackKey = `restore-collaborator:${requestedFileName}:${row.id}`;
        const clientKey = uniqueRestoreClientKey("requirement_collaborators", row.client_key, fallbackKey);
        const result = db.prepare(`
          INSERT INTO requirement_collaborators (client_key, name, phone, archived, created_at, updated_at)
          VALUES (?, ?, ?, 0, ?, ?)
        `).run(clientKey, name, phone, row.created_at || now, now);
        collaboratorMap.set(Number(row.id), Number(result.lastInsertRowid));
        stats.collaboratorsRestored += 1;
      });

      sourceRows.tasks.forEach((row) => {
        const collaboratorId = collaboratorMap.get(Number(row.collaborator_id));
        const description = String(row.description || "").trim();
        if (!collaboratorId || !description) return;

        const taskClientKey = row.client_key || `restore-task:${requestedFileName}:${row.id}`;
        const existingTask =
          (row.client_key
            ? db.prepare("SELECT id FROM requirement_tasks WHERE client_key = ?").get(row.client_key)
            : null) ||
          db
            .prepare(`
              SELECT id
              FROM requirement_tasks
              WHERE collaborator_id = ? AND description = ? AND created_at = ?
            `)
            .get(collaboratorId, description, row.created_at || "");

        const status = normalizeRequirementStatus(row.status);
        const assignedBy = cleanRequirementText(row.assigned_by);
        const completedBy = cleanRequirementText(row.completed_by);
        const dueAt = cleanRequirementText(row.due_at);
        const completedAt = cleanRequirementText(row.completed_at);
        const sentAt = cleanRequirementText(row.sent_at);

        if (existingTask) {
          db.prepare(`
            UPDATE requirement_tasks
            SET status = ?, assigned_by = ?, due_at = ?, completed_by = ?, completed_at = ?, sent_at = ?, updated_at = ?
            WHERE id = ?
          `).run(status, assignedBy, dueAt, completedBy, completedAt, sentAt, now, existingTask.id);
          stats.tasksUpdated += 1;
          return;
        }

        const doneTokenExists =
          row.done_token && db.prepare("SELECT id FROM requirement_tasks WHERE done_token = ?").get(row.done_token);
        const doneToken = doneTokenExists ? newRequirementToken() : row.done_token || newRequirementToken();
        const clientKey = uniqueRestoreClientKey("requirement_tasks", taskClientKey, `restore-task:${requestedFileName}:${row.id}`);
        db.prepare(`
          INSERT INTO requirement_tasks (
            client_key,
            collaborator_id,
            description,
            status,
            assigned_by,
            due_at,
            done_token,
            sent_at,
            completed_by,
            completed_at,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          clientKey,
          collaboratorId,
          description,
          status,
          assignedBy,
          dueAt,
          doneToken,
          sentAt,
          completedBy,
          completedAt,
          row.created_at || now,
          row.updated_at || now
        );
        stats.tasksRestored += 1;
      });

      sourceRows.history.forEach((row) => {
        const collaboratorId = row.collaborator_id ? collaboratorMap.get(Number(row.collaborator_id)) : null;
        const exists = db
          .prepare(`
            SELECT id
            FROM requirement_history
            WHERE action = ? AND collaborator_name = ? AND description = ? AND created_at = ?
          `)
          .get(row.action || "", row.collaborator_name || "", row.description || "", row.created_at || "");
        if (exists) return;

        db.prepare(`
          INSERT INTO requirement_history (
            task_id,
            collaborator_id,
            action,
            collaborator_name,
            collaborator_phone,
            description,
            status,
            assigned_by,
            completed_by,
            created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          null,
          collaboratorId || null,
          row.action || "restore",
          row.collaborator_name || "",
          row.collaborator_phone || "",
          row.description || "",
          normalizeRequirementStatus(row.status),
          cleanRequirementText(row.assigned_by),
          cleanRequirementText(row.completed_by),
          row.created_at || now
        );
        stats.historyRestored += 1;
      });

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    createDailyDatabaseBackup();
    jsonResponse(response, 200, {
      ...stats,
      current: summarizeRequirementsDatabase(db, dbPath),
      requirements: listRequirements(request)
    });
  } finally {
    try {
      sourceDb?.close();
    } catch {}
  }
}

function getRequirementCollaborator(id) {
  return db
    .prepare("SELECT * FROM requirement_collaborators WHERE id = ? AND archived = 0")
    .get(id);
}

function findExistingRequirementCollaborator(name, phone) {
  const normalizedPhone = normalizeWhatsappPhone(phone);
  return db
    .prepare("SELECT * FROM requirement_collaborators WHERE archived = 0")
    .all()
    .find((row) => {
      const sameName = row.name.toLocaleLowerCase("es-GT") === name.toLocaleLowerCase("es-GT");
      const samePhone = normalizedPhone && normalizeWhatsappPhone(row.phone) === normalizedPhone;
      return sameName || samePhone;
    }) || null;
}

function getRequirementTask(id) {
  return db
    .prepare(`
      SELECT t.*, c.name AS collaborator_name, c.phone AS collaborator_phone
      FROM requirement_tasks t
      JOIN requirement_collaborators c ON c.id = t.collaborator_id
      WHERE t.id = ?
    `)
    .get(id);
}

function createRequirementCollaborator(payload, request, response) {
  const name = cleanRequirementText(payload.name);
  const phone = cleanRequirementText(payload.phone);
  if (!name || !phone) {
    errorResponse(response, 400, "Agregue nombre del colaborador y número de WhatsApp.");
    return;
  }

  const existing = findExistingRequirementCollaborator(name, phone);
  const now = nowIso();
  if (existing) {
    db.prepare(`
      UPDATE requirement_collaborators
      SET name = ?, phone = ?, updated_at = ?
      WHERE id = ?
    `).run(name, phone, now, existing.id);
    recordRequirementHistory({
      collaboratorId: existing.id,
      action: "collaborator_updated",
      collaboratorName: name,
      collaboratorPhone: phone,
      description: "Colaborador existente actualizado",
      status: "pendiente",
      createdAt: now
    });
    createDailyDatabaseBackup();
    jsonResponse(response, 200, listRequirements(request));
    return;
  }

  const result = db
    .prepare(`
      INSERT INTO requirement_collaborators (client_key, name, phone, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(payload.clientKey || null, name, phone, now, now);

  recordRequirementHistory({
    collaboratorId: Number(result.lastInsertRowid),
    action: "collaborator_created",
    collaboratorName: name,
    collaboratorPhone: phone,
    description: "Colaborador agregado",
    status: "pendiente",
    createdAt: now
  });

  createDailyDatabaseBackup();
  jsonResponse(response, 201, listRequirements(request));
}

function updateRequirementCollaborator(id, payload, request, response) {
  const existing = getRequirementCollaborator(id);
  if (!existing) {
    errorResponse(response, 404, "No se encontró el colaborador.");
    return;
  }

  const name = cleanRequirementText(payload.name);
  const phone = cleanRequirementText(payload.phone);
  if (!name || !phone) {
    errorResponse(response, 400, "Agregue nombre del colaborador y número de WhatsApp.");
    return;
  }

  const now = nowIso();
  db.prepare(`
    UPDATE requirement_collaborators
    SET name = ?, phone = ?, updated_at = ?
    WHERE id = ?
  `).run(name, phone, now, id);

  recordRequirementHistory({
    collaboratorId: id,
    action: "collaborator_updated",
    collaboratorName: name,
    collaboratorPhone: phone,
    description: `Antes: ${existing.name} / ${existing.phone}`,
    status: "pendiente",
    createdAt: now
  });

  createDailyDatabaseBackup();
  jsonResponse(response, 200, listRequirements(request));
}

function archiveRequirementCollaborator(id, request, response) {
  const existing = getRequirementCollaborator(id);
  if (!existing) {
    errorResponse(response, 404, "No se encontró el colaborador.");
    return;
  }

  const now = nowIso();
  db.prepare(`
    UPDATE requirement_collaborators
    SET archived = 1, updated_at = ?
    WHERE id = ?
  `).run(now, id);

  recordRequirementHistory({
    collaboratorId: id,
    action: "collaborator_deleted",
    collaboratorName: existing.name,
    collaboratorPhone: existing.phone,
    description: "Colaborador eliminado de la vista activa. Sus tareas permanecen en la base de datos.",
    status: "pendiente",
    createdAt: now
  });

  createDailyDatabaseBackup();
  jsonResponse(response, 200, listRequirements(request));
}

function createRequirementTask(payload, request, response) {
  const collaboratorId = Number(payload.collaboratorId);
  const collaborator = getRequirementCollaborator(collaboratorId);
  if (!collaborator) {
    errorResponse(response, 404, "No se encontró el colaborador.");
    return;
  }

  const description = String(payload.description || payload.text || "").trim();
  if (!description) {
    errorResponse(response, 400, "Escriba el requerimiento antes de crear la tarea.");
    return;
  }

  const now = nowIso();
  const status = normalizeRequirementStatus(payload.status);
  const assignedBy = cleanRequirementText(payload.assignedBy);
  const dueAt = cleanRequirementText(payload.dueAt);
  const doneToken = newRequirementToken();
  const sentAt = payload.sent ? now : "";
  const result = db
    .prepare(`
      INSERT INTO requirement_tasks (
        client_key,
        collaborator_id,
        description,
        status,
        assigned_by,
        due_at,
        done_token,
        sent_at,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(payload.clientKey || null, collaboratorId, description, status, assignedBy, dueAt, doneToken, sentAt, now, now);

  const taskId = Number(result.lastInsertRowid);
  recordRequirementHistory({
    taskId,
    collaboratorId,
    action: "task_created",
    collaboratorName: collaborator.name,
    collaboratorPhone: collaborator.phone,
    description,
    status,
    assignedBy,
    createdAt: now
  });

  if (sentAt) {
    recordRequirementHistory({
      taskId,
      collaboratorId,
      action: "task_sent",
      collaboratorName: collaborator.name,
      collaboratorPhone: collaborator.phone,
      description,
      status,
      assignedBy,
      createdAt: now
    });
  }

  createDailyDatabaseBackup();
  const row = getRequirementTask(taskId);
  jsonResponse(response, 201, {
    task: taskRecord(row, request),
    requirements: listRequirements(request)
  });
}

function updateRequirementTaskStatus(id, payload, request, response) {
  const task = getRequirementTask(id);
  if (!task) {
    errorResponse(response, 404, "No se encontró la tarea.");
    return;
  }

  const status = normalizeRequirementStatus(payload.status);
  const now = nowIso();
  const completedBy =
    status === "realizado"
      ? cleanRequirementText(payload.completedBy || task.completed_by || "")
      : "";
  const completedAt = status === "realizado" ? task.completed_at || now : "";
  db.prepare(`
    UPDATE requirement_tasks
    SET status = ?, completed_by = ?, completed_at = ?, updated_at = ?
    WHERE id = ?
  `).run(status, completedBy, completedAt, now, id);

  recordRequirementHistory({
    taskId: id,
    collaboratorId: task.collaborator_id,
    action: "task_status",
    collaboratorName: task.collaborator_name,
    collaboratorPhone: task.collaborator_phone,
    description: task.description,
    status,
    assignedBy: task.assigned_by,
    completedBy,
    createdAt: now
  });

  createDailyDatabaseBackup();
  jsonResponse(response, 200, listRequirements(request));
}

function markRequirementTaskSent(id, request, response) {
  const task = getRequirementTask(id);
  if (!task) {
    errorResponse(response, 404, "No se encontró la tarea.");
    return;
  }

  const now = nowIso();
  db.prepare("UPDATE requirement_tasks SET sent_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
  recordRequirementHistory({
    taskId: id,
    collaboratorId: task.collaborator_id,
    action: "task_sent",
    collaboratorName: task.collaborator_name,
    collaboratorPhone: task.collaborator_phone,
    description: task.description,
    status: task.status,
    assignedBy: task.assigned_by,
    createdAt: now
  });

  createDailyDatabaseBackup();
  jsonResponse(response, 200, listRequirements(request));
}

function importRequirementState(payload, request, response) {
  const collaborators = Array.isArray(payload.collaborators) ? payload.collaborators : [];
  let importedTasks = 0;
  const now = nowIso();

  db.exec("BEGIN IMMEDIATE");
  try {
    collaborators.forEach((collaborator) => {
      const name = cleanRequirementText(collaborator.name);
      const phone = cleanRequirementText(collaborator.phone);
      if (!name || !phone) return;

      const clientKey = collaborator.id ? `local-collaborator:${collaborator.id}` : null;
      let row = clientKey
        ? db.prepare("SELECT * FROM requirement_collaborators WHERE client_key = ?").get(clientKey)
        : null;

      if (!row) {
        const result = db
          .prepare(`
            INSERT INTO requirement_collaborators (client_key, name, phone, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
          `)
          .run(clientKey, name, phone, collaborator.createdAt || now, collaborator.updatedAt || now);
        row = { id: Number(result.lastInsertRowid), name, phone };
        recordRequirementHistory({
          collaboratorId: row.id,
          action: "local_import",
          collaboratorName: name,
          collaboratorPhone: phone,
          description: "Colaborador importado desde historial local",
          status: "pendiente",
          createdAt: now
        });
      }

      (Array.isArray(collaborator.tasks) ? collaborator.tasks : []).forEach((task) => {
        const description = String(task.description || task.text || "").trim();
        if (!description) return;
        const taskClientKey = task.id ? `local-task:${task.id}` : null;
        if (taskClientKey) {
          const existingTask = db.prepare("SELECT id FROM requirement_tasks WHERE client_key = ?").get(taskClientKey);
          if (existingTask) return;
        }

        const taskStatus = normalizeRequirementStatus(task.status);
        const assignedBy = cleanRequirementText(task.assignedBy);
        const dueAt = cleanRequirementText(task.dueAt);
        const taskCreatedAt = task.createdAt || now;
        const taskUpdatedAt = task.updatedAt || taskCreatedAt;
        const result = db
          .prepare(`
            INSERT INTO requirement_tasks (
              client_key,
              collaborator_id,
              description,
              status,
              assigned_by,
              due_at,
              done_token,
              sent_at,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            taskClientKey,
            row.id,
            description,
            taskStatus,
            assignedBy,
            dueAt,
            newRequirementToken(),
            task.sentAt || "",
            taskCreatedAt,
            taskUpdatedAt
          );
        importedTasks += 1;
        recordRequirementHistory({
          taskId: Number(result.lastInsertRowid),
          collaboratorId: row.id,
          action: "local_import",
          collaboratorName: row.name,
          collaboratorPhone: row.phone,
          description,
          status: taskStatus,
          assignedBy,
          createdAt: now
        });
      });
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  createDailyDatabaseBackup();
  jsonResponse(response, 200, {
    importedTasks,
    ...listRequirements(request)
  });
}

function getRequirementTaskByToken(token) {
  return db
    .prepare(`
      SELECT t.*, c.name AS collaborator_name, c.phone AS collaborator_phone
      FROM requirement_tasks t
      JOIN requirement_collaborators c ON c.id = t.collaborator_id
      WHERE t.done_token = ?
    `)
    .get(token);
}

function renderRequirementNotFound(response) {
  response.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Tarea no encontrada</title></head><body><h1>Tarea no encontrada</h1><p>El enlace de realizado no existe o ya no está disponible.</p></body></html>`);
}

function renderRequirementDonePage(task, response, { error = "", statusCode = 200 } = {}) {
  if (!task) {
    renderRequirementNotFound(response);
    return;
  }

  const isDone = normalizeRequirementStatus(task.status) === "realizado";
  const heading = isDone ? "Tarea marcada como realizada" : "Confirmar tarea realizada";
  const lead = isDone
    ? "la tarea quedó actualizada en el historial compartido."
    : "revise la tarea y confirme manualmente cuando ya esté realizada.";

  response.writeHead(statusCode, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${isDone ? "Tarea realizada" : "Confirmar tarea"} - Live Productions</title>
    <style>
      body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f2f4f7;color:#171717;font-family:Arial,Helvetica,sans-serif}
      main{width:min(560px,calc(100% - 32px));padding:28px;background:#fff;border:1px solid #d8dce2;border-radius:8px;box-shadow:0 18px 55px rgba(23,23,23,.12)}
      p{line-height:1.45}.eyebrow{margin:0 0 8px;color:#63666d;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
      h1{margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-size:34px;line-height:1}
      button{width:100%;min-height:48px;margin-top:16px;color:#fff;background:#101112;border:0;border-radius:7px;font-size:14px;font-weight:800;letter-spacing:.04em;text-transform:uppercase}
      .task{margin:18px 0 0;padding:14px;background:#fbfcfd;border:1px solid #d8dce2;border-radius:7px}
      .error{margin-top:14px;color:#a32920;font-weight:800}
      .status{display:inline-block;margin-top:12px;padding:8px 11px;color:#17633a;background:#e0f2e7;border-radius:999px;font-size:12px;font-weight:800;text-transform:uppercase}
    </style>
  </head>
  <body>
    <main>
      <p class="eyebrow">Live Productions</p>
      <h1>${heading}</h1>
      <p><strong>${escapeHtml(task.collaborator_name)}</strong>, ${lead}</p>
      <p class="task">${escapeHtml(task.description)}</p>
      ${
        isDone
          ? `<span class="status">Realizado</span>`
          : `<form method="post">
              ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
              <button type="submit">Marcar como realizado</button>
            </form>`
      }
    </main>
  </body>
</html>`);
}

function showRequirementDoneForm(token, response) {
  renderRequirementDonePage(getRequirementTaskByToken(token), response);
}

function confirmRequirementByToken(token, payload, response) {
  const task = getRequirementTaskByToken(token);
  if (!task) {
    renderRequirementNotFound(response);
    return;
  }

  const now = nowIso();
  const completedAt = task.completed_at || now;
  db.prepare(`
    UPDATE requirement_tasks
    SET status = 'realizado', completed_by = ?, completed_at = ?, updated_at = ?
    WHERE id = ?
  `).run("", completedAt, now, task.id);
  recordRequirementHistory({
    taskId: task.id,
    collaboratorId: task.collaborator_id,
    action: "task_done_whatsapp",
    collaboratorName: task.collaborator_name,
    collaboratorPhone: task.collaborator_phone,
    description: task.description,
    status: "realizado",
    assignedBy: task.assigned_by,
    createdAt: now
  });
  createDailyDatabaseBackup();
  renderRequirementDonePage(
    {
      ...task,
      status: "realizado",
      completed_by: "",
      completed_at: completedAt,
      updated_at: now
    },
    response
  );
}

function whatsappIsConfigured() {
  return Boolean(whatsappConfig.phoneNumberId && whatsappConfig.accessToken);
}

async function readWhatsappResponse(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function sendWhatsappDocument({ to, pdfLink, fileName, caption }) {
  if (!whatsappIsConfigured()) {
    throw new Error(
      "WhatsApp PDF no esta configurado. Agregue WHATSAPP_ACCESS_TOKEN y WHATSAPP_PHONE_NUMBER_ID en Render."
    );
  }

  const endpoint = `https://graph.facebook.com/${whatsappConfig.apiVersion}/${whatsappConfig.phoneNumberId}/messages`;
  const payload = {
    messaging_product: "whatsapp",
    to,
    type: "document",
    document: {
      link: pdfLink,
      filename: fileName,
      caption
    }
  };

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${whatsappConfig.accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  const data = await readWhatsappResponse(response);

  if (!response.ok) {
    const message = data?.error?.message || data?.error?.error_user_msg || "WhatsApp no pudo enviar el PDF.";
    throw new Error(message);
  }

  return data;
}

function quoteBigInt(value) {
  const text = String(value || "").trim();
  if (!/^\d+$/.test(text)) return null;

  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function normalizeNextQuoteNumber(value) {
  const number = quoteBigInt(value);
  return number && number >= quoteSequenceStart ? number : quoteSequenceStart;
}

function highestStoredQuoteNextNumber() {
  const row = db
    .prepare(`
      SELECT quote_number
      FROM quotes
      WHERE quote_number <> ''
        AND quote_number NOT GLOB '*[^0-9]*'
      ORDER BY length(quote_number) DESC, quote_number DESC
      LIMIT 1
    `)
    .get();

  const lastNumber = quoteBigInt(row?.quote_number);
  if (!lastNumber) return quoteSequenceStart;
  const nextNumber = lastNumber + 1n;
  return nextNumber > quoteSequenceStart ? nextNumber : quoteSequenceStart;
}

function storedNextQuoteNumber() {
  const row = db.prepare("SELECT value FROM app_state WHERE key = ?").get("next_quote_number");
  if (!row?.value) return null;
  return normalizeNextQuoteNumber(row.value);
}

function saveNextQuoteNumber(value) {
  const nextNumber = normalizeNextQuoteNumber(value).toString();
  db.prepare(`
    INSERT INTO app_state (key, value)
    VALUES ('next_quote_number', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(nextNumber);
  return nextNumber;
}

function nextQuoteNumber() {
  const storedNext = storedNextQuoteNumber();
  const recordNext = highestStoredQuoteNextNumber();
  const nextNumber = storedNext && storedNext > recordNext ? storedNext : recordNext;

  if (!storedNext || nextNumber !== storedNext) {
    return saveNextQuoteNumber(nextNumber);
  }

  return nextNumber.toString();
}

function advanceQuoteSequenceFrom(startNumber, count = 1) {
  const baseNumber = quoteBigInt(startNumber);
  if (!baseNumber) return nextQuoteNumber();
  const proposedNext = baseNumber + BigInt(Math.max(1, Number(count) || 1));
  const currentNext = normalizeNextQuoteNumber(nextQuoteNumber());
  const nextNumber = proposedNext > currentNext ? proposedNext : currentNext;
  return saveNextQuoteNumber(nextNumber);
}

async function readRequestBody(request) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error("La cotización es demasiado grande para guardar.");
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(request) {
  return JSON.parse((await readRequestBody(request)) || "{}");
}

async function previewWarehouseFile(request, response) {
  if (activeWarehouseImports >= 2) {
    errorResponse(response, 429, "Ya se están leyendo otros archivos. Intente de nuevo en unos segundos.");
    return;
  }
  activeWarehouseImports += 1;
  try {
    let fileName;
    let worksheet;
    try {
      fileName = decodeURIComponent(String(request.headers["x-file-name"] || ""));
      worksheet = decodeURIComponent(String(request.headers["x-inventory-worksheet"] || ""));
    }
    catch { throw new Error("El nombre del archivo o la hoja no es válido."); }
    if (!/\.(xlsx|pdf)$/i.test(fileName) || fileName.length > 250) {
      throw new Error("Seleccione un archivo Excel .xlsx o un PDF con texto.");
    }
    if (Number(request.headers["content-length"] || 0) > maxWarehouseImportBytes) {
      errorResponse(response, 413, "El archivo supera el límite de 15 MB.");
      return;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxWarehouseImportBytes) {
        errorResponse(response, 413, "El archivo supera el límite de 15 MB.");
        return;
      }
      chunks.push(chunk);
    }
    if (!size) throw new Error("El archivo está vacío.");
    const preview = await parseInventoryFile(Buffer.concat(chunks), {
      fileName, mimeType: String(request.headers["content-type"] || "").split(";")[0], worksheet
    });
    jsonResponse(response, 200, preview);
  } catch (error) {
    errorResponse(response, 400, error.message || "No se pudo leer el inventario del archivo.");
  } finally {
    activeWarehouseImports -= 1;
  }
}

async function readFormBody(request) {
  const body = await readRequestBody(request);
  return Object.fromEntries(new URLSearchParams(body));
}

function enqueueSave(task) {
  const queuedTask = saveQueue.then(task, task);
  saveQueue = queuedTask.catch(() => {});
  return queuedTask;
}

function selectedServiceName(quoteData) {
  return quoteData.packageName && quoteData.packageId !== "ninguno"
    ? quoteData.packageName
    : (quoteData.selectedExtras || []).map((extra) => extra.description).join(", ");
}

function cleanManualQuoteNumber(value) {
  return String(value || "").replace(/\D/g, "").trim();
}

function findQuoteNumberConflict(quoteNumber, excludeId = 0) {
  return db
    .prepare("SELECT id FROM quotes WHERE quote_number = ? AND id <> ? LIMIT 1")
    .get(String(quoteNumber || ""), Number(excludeId) || 0);
}

function insertQuoteRecord(quoteData, fileName, target) {
  return db
    .prepare(`
      INSERT INTO quotes (
        quote_number,
        quote_code,
        quote_date,
        event_date,
        client_name,
        client_phone,
        event_place,
        package_name,
        service_name,
        total,
        file_name,
        pdf_path,
        quote_data
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      String(quoteData.quoteNumber || ""),
      quoteData.quoteCode || "",
      quoteData.quoteDate || "",
      quoteData.eventDate || "",
      quoteData.clientName || "",
      quoteData.clientPhone || "",
      quoteData.eventPlace || "",
      quoteData.packageName || "",
      selectedServiceName(quoteData),
      Number(quoteData.totals?.grandTotal || 0),
      fileName,
      target,
      JSON.stringify(quoteData)
    );
}

function updateQuoteRecord(id, quoteData, fileName, target) {
  return db
    .prepare(`
      UPDATE quotes
      SET quote_number = ?,
          quote_code = ?,
          quote_date = ?,
          event_date = ?,
          client_name = ?,
          client_phone = ?,
          event_place = ?,
          package_name = ?,
          service_name = ?,
          total = ?,
          file_name = ?,
          pdf_path = ?,
          quote_data = ?
      WHERE id = ?
    `)
    .run(
      String(quoteData.quoteNumber || ""),
      quoteData.quoteCode || "",
      quoteData.quoteDate || "",
      quoteData.eventDate || "",
      quoteData.clientName || "",
      quoteData.clientPhone || "",
      quoteData.eventPlace || "",
      quoteData.packageName || "",
      selectedServiceName(quoteData),
      Number(quoteData.totals?.grandTotal || 0),
      fileName,
      target,
      JSON.stringify(quoteData),
      id
    );
}

async function saveQuote(payload, response) {
  const html = String(payload.html || "");
  const quoteData = payload.quoteData || {};

  if (!html.includes("quote-document")) {
    errorResponse(response, 400, "No se recibió el HTML de la cotización.");
    return;
  }

  const quoteNumber = cleanManualQuoteNumber(quoteData.quoteNumber);
  if (!quoteNumber) {
    errorResponse(response, 400, "Ingrese manualmente el número de cotización antes de guardar.");
    return;
  }
  if (findQuoteNumberConflict(quoteNumber)) {
    errorResponse(response, 409, `Ya existe una cotización con el número ${quoteNumber}. Cárguela desde Historial para editarla.`);
    return;
  }
  quoteData.quoteNumber = quoteNumber;

  const { fileName, target } = uniquePdfTarget(payload.fileName || quoteData.fileName);
  quoteData.fileName = fileName;
  await generatePdf(html, target);
  let result;
  try {
    db.exec("BEGIN IMMEDIATE");
    result = insertQuoteRecord(quoteData, fileName, target);
    advanceQuoteSequenceFrom(quoteNumber, 1);
    db.exec("COMMIT");
    createDailyDatabaseBackup();
  } catch (error) {
    db.exec("ROLLBACK");
    await fsp.rm(target, { force: true }).catch(() => {});
    throw error;
  }

  jsonResponse(response, 201, {
    id: Number(result.lastInsertRowid),
    fileName,
    pdfUrl: pdfUrl(fileName),
    folder: pdfDir,
    nextNumber: nextQuoteNumber()
  });
}

async function updateQuote(id, payload, response) {
  const html = String(payload.html || "");
  const quoteData = payload.quoteData || {};
  const existing = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);

  if (!existing) {
    errorResponse(response, 404, "No se encontró la cotización para actualizar.");
    return;
  }

  if (!html.includes("quote-document")) {
    errorResponse(response, 400, "No se recibió el HTML de la cotización.");
    return;
  }

  const quoteNumber = cleanManualQuoteNumber(quoteData.quoteNumber);
  if (!quoteNumber) {
    errorResponse(response, 400, "Ingrese manualmente el número de cotización antes de guardar.");
    return;
  }
  if (findQuoteNumberConflict(quoteNumber, id)) {
    errorResponse(response, 409, `Ya existe otra cotización con el número ${quoteNumber}. Use un número diferente.`);
    return;
  }
  quoteData.quoteNumber = quoteNumber;

  const oldTarget = existingPdfPath(existing);
  const { fileName, target } =
    quoteNumber === String(existing.quote_number || "")
      ? updatePdfTarget(existing)
      : uniquePdfTarget(payload.fileName || quoteData.fileName);
  const tempTarget = path.join(pdfDir, `.tmp-${Date.now()}-${Math.random().toString(16).slice(2)}.pdf`);

  try {
    quoteData.fileName = fileName;
    await generatePdf(html, tempTarget);
    await fsp.rename(tempTarget, target);
    updateQuoteRecord(id, quoteData, fileName, target);
    if (oldTarget !== target) await fsp.rm(oldTarget, { force: true }).catch(() => {});
    createDailyDatabaseBackup();

    jsonResponse(response, 200, {
      id,
      fileName,
      pdfUrl: pdfUrl(fileName),
      folder: pdfDir,
      nextNumber: nextQuoteNumber()
    });
  } catch (error) {
    await fsp.rm(tempTarget, { force: true }).catch(() => {});
    throw error;
  }
}

async function deleteQuote(id, response) {
  const existing = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);
  if (!existing) {
    errorResponse(response, 404, "No se encontró la cotización para eliminar.");
    return;
  }

  try {
    db.exec("BEGIN IMMEDIATE");
    advanceQuoteSequenceFrom(existing.quote_number, 1);
    db.prepare("DELETE FROM quotes WHERE id = ?").run(id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  await fsp.rm(existingPdfPath(existing), { force: true }).catch(() => {});
  jsonResponse(response, 200, {
    id,
    fileName: existing.file_name,
    nextNumber: nextQuoteNumber()
  });
}

async function sendQuoteByWhatsapp(id, payload, request, response) {
  const existing = db.prepare("SELECT * FROM quotes WHERE id = ?").get(id);
  if (!existing) {
    errorResponse(response, 404, "No se encontró la cotización para enviar.");
    return;
  }

  const target = existingPdfPath(existing);
  if (!fs.existsSync(target)) {
    errorResponse(response, 404, "No se encontró el PDF guardado para esta cotización.");
    return;
  }

  const phone = normalizeWhatsappPhone(payload.phone || existing.client_phone);
  if (!phone) {
    errorResponse(response, 400, "Agregue el número telefónico del cliente para enviar el PDF por WhatsApp.");
    return;
  }

  const pdfLink = absolutePdfUrl(request, existing.file_name);
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(?::|\/)/i.test(pdfLink)) {
    errorResponse(
      response,
      400,
      "Para enviar el PDF como documento por WhatsApp use la página publicada en internet, no localhost."
    );
    return;
  }

  const captionParts = ["Cotización"];
  if (existing.quote_number) captionParts.push(existing.quote_number);
  const serviceName = existing.service_name || existing.package_name;
  if (serviceName) captionParts.push(serviceName);
  captionParts.push("Live Productions");

  const data = await sendWhatsappDocument({
    to: phone,
    pdfLink,
    fileName: existing.file_name,
    caption: captionParts.join(" - ")
  });

  jsonResponse(response, 200, {
    id,
    quoteNumber: existing.quote_number,
    fileName: existing.file_name,
    phone,
    pdfUrl: pdfUrl(existing.file_name),
    whatsappMessageId: data?.messages?.[0]?.id || "",
    status: "sent"
  });
}

async function saveQuoteBatch(payload, response) {
  const quotes = Array.isArray(payload.quotes) ? payload.quotes : [];
  if (quotes.length < 2) {
    errorResponse(response, 400, "Debe incluir al menos dos cotizaciones en el lote.");
    return;
  }

  const seenQuoteNumbers = new Set();

  for (const quote of quotes) {
    quote.quoteData = quote.quoteData || {};
    const html = String(quote.html || "");
    const quoteNumber = cleanManualQuoteNumber(quote.quoteData.quoteNumber);
    if (!html.includes("quote-document")) {
      errorResponse(response, 400, "Una de las cotizaciones no contiene HTML válido.");
      return;
    }
    if (!quoteNumber) {
      errorResponse(response, 400, "Cada cotización del lote debe tener un número escrito manualmente.");
      return;
    }
    if (seenQuoteNumbers.has(quoteNumber)) {
      errorResponse(response, 409, `El número ${quoteNumber} está repetido en el lote.`);
      return;
    }
    if (findQuoteNumberConflict(quoteNumber)) {
      errorResponse(response, 409, `Ya existe una cotización con el número ${quoteNumber}. Revise el lote antes de guardar.`);
      return;
    }
    seenQuoteNumbers.add(quoteNumber);
    quote.quoteData.quoteNumber = quoteNumber;
  }

  const generated = [];
  try {
    for (const quote of quotes) {
      const quoteData = quote.quoteData || {};
      const { fileName, target } = uniquePdfTarget(quote.fileName || quoteData.fileName);
      quoteData.fileName = fileName;
      generated.push({ quoteData, fileName, target });
      await generatePdf(String(quote.html), target);
    }

    const saved = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      generated.forEach(({ quoteData, fileName, target }) => {
        const result = insertQuoteRecord(quoteData, fileName, target);
        saved.push({
          id: Number(result.lastInsertRowid),
          quoteNumber: String(quoteData.quoteNumber || ""),
          fileName,
          pdfUrl: pdfUrl(fileName)
        });
      });
      generated.forEach(({ quoteData }) => {
        advanceQuoteSequenceFrom(quoteData.quoteNumber, 1);
      });
      db.exec("COMMIT");
      createDailyDatabaseBackup();
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    jsonResponse(response, 201, {
      quotes: saved,
      folder: pdfDir,
      nextNumber: nextQuoteNumber()
    });
  } catch (error) {
    await Promise.all(
      generated.map(({ target }) => fsp.rm(target, { force: true }).catch(() => {}))
    );
    throw error;
  }
}

function warehouseDispatchLookupKey(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("es-GT")
    .replace(/[“”"']/g, "")
    .replace(/\bno\.\s*/g, "no ")
    .replace(/[.,;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function warehouseDispatchHasConsumableMarker(value) {
  return /(?:^|\s)\/?\s*consumible$/i.test(String(value || "").trim());
}

function warehouseDispatchLookupKeys(value) {
  const key = warehouseDispatchLookupKey(value);
  const withoutConsumableMarker = key.replace(/\s*\/?\s*consumible$/i, "").trim();
  return [...new Set([key, withoutConsumableMarker].filter(Boolean))];
}

function warehouseDispatchItemIsConsumable(item) {
  return EquipmentIdentity.itemType(item) === "consumible";
}

function warehouseDispatchQuantity(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.round(number));
}

function warehouseDispatchProcurementChoice(value) {
  return ["save", "rent", "purchase"].includes(value) ? value : "";
}

function warehouseDispatchProcurementAction(choice) {
  return { save: "GUARDAR", rent: "RENTA", purchase: "COMPRA" }[choice] || "";
}

function warehouseAvailableForDispatch(state, itemId) {
  const item = (state.items || []).find((entry) => String(entry?.id || "") === String(itemId || ""));
  if (!item || item.archived) return 0;
  const buckets = { out: 0, consumed: 0, workshop: 0, rented: 0, lost: 0 };
  const changes = { salida: ["out", 1], ingreso_evento: ["out", -1], consumo: ["consumed", 1],
    taller: ["workshop", 1], danado: ["workshop", 1], devolucion_taller: ["workshop", -1], renta: ["rented", 1],
    devolucion_renta: ["rented", -1], perdido: ["lost", 1], recuperado: ["lost", -1] };
  (state.movements || []).forEach((movement) => {
    if (String(movement?.itemId || "") !== String(item.id || "")) return;
    const quantity = warehouseDispatchQuantity(movement?.quantity);
    const change = changes[movement?.type];
    if (change) buckets[change[0]] += change[1] * quantity;
  });
  const reserved = Object.values(buckets).reduce((sum, quantity) => sum + Math.max(0, quantity), 0);
  return Math.max(0, warehouseDispatchQuantity(item.quantity) - reserved);
}

function warehouseDispatchMovementId() {
  return `movement-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
}

function warehouseDispatchDateTime(dispatch, savedAt) {
  const outAt = String(dispatch?.equipmentOutAt || "").trim();
  if (outAt) return outAt;
  const eventDate = String(dispatch?.eventDate || "").trim();
  if (eventDate) return `${eventDate}T00:00`;
  return String(savedAt || new Date().toISOString()).slice(0, 16);
}

function validateWarehouseDispatchIdentities(dispatch, state) {
  const activeItems = (state.items || []).filter((item) => item && !item.archived);
  for (const line of Array.isArray(dispatch?.items) ? dispatch.items : []) {
    if (!warehouseDispatchQuantity(line?.quantity) || warehouseDispatchProcurementChoice(line?.procurementChoice)) continue;
    const identity = EquipmentIdentity.resolve(line, activeItems);
    if (["ambiguous", "stale_id", "identity_conflict"].includes(identity.status) || line?.inventoryMatchUnresolved === true) {
      throw Object.assign(new Error(`Identifique el equipo «${String(line?.description || "")}» antes de registrar la salida. No se modificó el inventario.`), { statusCode: 422 });
    }
    if (identity.item && EquipmentIdentity.classification(identity.item).pending) {
      throw Object.assign(new Error(`Revise la clasificación de «${identity.item.name}» en Contabilidad de Equipo antes de registrar la salida. No se modificó el inventario.`), { statusCode: 422 });
    }
  }
}

function warehouseDispatchHandoffShape(lines, state, movements = false) {
  const active = (state.items || []).filter(item => item && !item.archived), groups = new Map();
  for (const line of lines || []) {
    const quantity = warehouseDispatchQuantity(line.quantity);
    if (!quantity) continue;
    const choice = warehouseDispatchProcurementChoice(line.procurementChoice);
    const description = movements ? line.sourceRequestedName || line.itemName : line.description;
    const identity = choice ? null : EquipmentIdentity.resolve({ description,
      warehouseInventoryId: movements ? line.itemId || undefined : line.warehouseInventoryId }, active);
    const key = choice ? `external:${choice}:${warehouseDispatchLookupKey(description)}`
      : identity?.item ? `stock:${identity.item.id}` : `unmapped:${warehouseDispatchLookupKey(description)}`;
    groups.set(key, (groups.get(key) || 0) + quantity);
  }
  return groups;
}

function warehouseDispatchHandoffPlan(dispatch, warehouseInventory) {
  const state = warehouseInventory.state, documentId = String(dispatch.id || "").trim();
  const oldHandoffs = Array.isArray(state.equipmentHandoffs) ? state.equipmentHandoffs : [];
  const existingOutgoing = (state.movements || []).filter(movement => movement.sourceDocumentId === documentId
    && ["salida", "consumo", "compra"].includes(movement.type));
  const receipts = oldHandoffs.filter(handoff => handoff.toDocumentId === documentId);
  const sourceIds = new Set(existingOutgoing.map(movement => movement.id));
  const hasSentHandoff = oldHandoffs.some(handoff => (handoff.links || []).some(link => sourceIds.has(link.sourceMovementId)));
  const helper = typeof EquipmentHandoffs === "undefined" ? null : EquipmentHandoffs;
  if (oldHandoffs.length && !helper) throw Object.assign(new Error("No se pudo verificar el historial de trasiegos. No se modificó el inventario."), { statusCode: 503 });
  if (oldHandoffs.length) helper.getCustodyRecords(state);
  const stored = typeof equipmentEventStore !== "undefined" && typeof equipmentEventStore.readEvents === "function"
    ? equipmentEventStore.readEvents() : { events: [], transfers: [] };
  const events = Array.isArray(stored.events) ? stored.events : [];
  const incomingCandidates = (Array.isArray(stored.transfers) ? stored.transfers : []).filter(transfer => transfer.toEventId === dispatch.eventId);
  const otherEventDispatch = incomingCandidates.length && (state.movements || []).some(movement => movement.sourceEventId === dispatch.eventId
    && movement.sourceDocumentId && movement.sourceDocumentId !== documentId && ["salida", "consumo", "compra"].includes(movement.type)
    && warehouseDispatchQuantity(movement.quantity) > 0);
  if (otherEventDispatch || oldHandoffs.some(handoff => handoff.toEventId === dispatch.eventId && handoff.toDocumentId !== documentId)) {
    throw Object.assign(new Error("Este evento ya tiene una salida o recepción por trasiego en otro cuadro. Use el cuadro original para reimprimir o registrar su devolución."), { statusCode: 409 });
  }
  // A reprint must never rebalance units that already physically left bodega,
  // erase a source movement used by another holder, or invent a return.
  if (receipts.length || existingOutgoing.length && (hasSentHandoff || incomingCandidates.length)) {
    const original = warehouseDispatchHandoffShape(existingOutgoing, state, true);
    for (const receipt of receipts) original.set(`stock:${receipt.itemId}`, (original.get(`stock:${receipt.itemId}`) || 0) + receipt.quantity);
    const requested = warehouseDispatchHandoffShape(dispatch.items, state);
    const stable = map => JSON.stringify([...map].sort((a, b) => a[0].localeCompare(b[0])));
    if (stable(original) !== stable(requested)) throw Object.assign(new Error("Este cuadro ya tiene una salida física o equipo recibido por trasiego. Conserve sus cantidades para reimprimir; registre la devolución real o ajuste la operación antes de cambiarlo."), { statusCode: 409 });
    return { latched: true, existingOutgoing, receipts, added: [], credits: new Map() };
  }
  const empty = { latched: false, existingOutgoing, receipts: [], added: [], credits: new Map() };
  const destination = events.find(event => event.id === dispatch.eventId && event.status !== "cancelled");
  if (destination?.warehouseDispatchId && destination.warehouseDispatchId !== documentId
      && (incomingCandidates.length || oldHandoffs.some(handoff => handoff.toEventId === dispatch.eventId))) {
    throw Object.assign(new Error("El identificador de salida no corresponde al cuadro guardado de este evento. Actualice la agenda antes de registrar su trasiego."), { statusCode: 409 });
  }
  if (!helper || !destination || destination.warehouseDispatchId && destination.warehouseDispatchId !== documentId) return empty;
  const confirmed = (Array.isArray(stored.transfers) ? stored.transfers : []).filter(transfer => transfer.status === "confirmed");
  if (!confirmed.some(transfer => transfer.toEventId === dispatch.eventId)) return empty;
  const availability = calculateEquipmentAvailability(events, warehouseInventory, { transfers: confirmed });
  const valid = new Map((availability.transfers || []).map(transfer => [transfer.id, transfer]));
  const unsafeItems = new Set((availability.rows || []).filter(row => row.planning?.physicalConflict || Number(row.planning?.mandatoryShortage) > 0)
    .map(row => row.warehouseInventoryId));
  const activeItems = (state.items || []).filter(item => item && !item.archived);
  const requested = new Map();
  for (const line of dispatch.items || []) {
    if (warehouseDispatchProcurementChoice(line.procurementChoice)) continue;
    const item = EquipmentIdentity.resolve(line, activeItems).item;
    if (!item || EquipmentIdentity.itemType(item) === "consumible" || EquipmentIdentity.classification(item).pending) continue;
    requested.set(String(item.id), (requested.get(String(item.id)) || 0) + warehouseDispatchQuantity(line.quantity));
  }
  const work = { ...state, equipmentHandoffs: [...oldHandoffs] }, added = [], credits = new Map();
  for (const transfer of incomingCandidates.filter(transfer => valid.has(transfer.id)).sort((a, b) => String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id)))) {
    const from = events.find(event => event.id === transfer.fromEventId && event.status !== "cancelled");
    if (!from) continue;
    for (const line of transfer.items || []) {
      if (!Number.isSafeInteger(Number(line.quantity)) || Number(line.quantity) <= 0) continue;
      const itemId = String(line.warehouseInventoryId || ""), remaining = (requested.get(itemId) || 0) - (credits.get(itemId) || 0);
      if (remaining <= 0 || unsafeItems.has(itemId)) continue;
      const links = helper.allocateIncoming({ state: work, fromEventId: from.id, fromDocumentId: from.warehouseDispatchId || undefined,
        itemId, quantity: Math.min(remaining, warehouseDispatchQuantity(line.quantity)) });
      const quantity = links.reduce((sum, link) => sum + link.quantity, 0);
      if (!quantity) continue;
      const id = `handoff-${crypto.createHash("sha256").update([documentId, transfer.id, itemId].join("\u0000")).digest("hex").slice(0, 40)}`;
      const receipt = { id, transferId: transfer.id, fromEventId: from.id, toEventId: destination.id,
        fromDocumentId: from.warehouseDispatchId || "", toDocumentId: documentId,
        fromEventName: from.name || from.place || "Evento origen", fromEventPlace: from.place || "",
        toEventName: destination.name || destination.place || dispatch.name || "Evento", toEventPlace: destination.place || dispatch.place || "",
        toEventDate: destination.date || "", toExpectedReturnAt: destination.equipmentInAt || "",
        itemId, itemName: activeItems.find(item => String(item.id) === itemId)?.name || "Equipo", quantity,
        plannedQuantity: warehouseDispatchQuantity(line.quantity), createdAt: new Date().toISOString(), links };
      work.equipmentHandoffs.push(receipt); added.push(receipt); credits.set(itemId, (credits.get(itemId) || 0) + quantity);
    }
  }
  helper.getCustodyRecords(work);
  return { latched: false, existingOutgoing, receipts: added, added, credits };
}

function warehouseDispatchHandoffReceipt(plan) {
  return { handoffQuantity: plan.receipts.reduce((sum, receipt) => sum + receipt.quantity, 0),
    handoffs: plan.receipts.map(receipt => ({ id: receipt.id, transferId: receipt.transferId, itemId: receipt.itemId, quantity: receipt.quantity,
      fromEventId: receipt.fromEventId, toEventId: receipt.toEventId, links: receipt.links.map(link => ({ ...link })) })) };
}

async function receiveEquipmentBoardInWarehouse(editableData, fileData, request) {
  const dispatch = editableData?.mode === "full" ? editableData?.warehouseDispatch : null;
  const documentId = String(dispatch?.id || "").trim().slice(0, 240);
  if (!documentId) return { warehouseInventory: null, warehouseReceipt: null };

  const warehouseInventory = readWarehouseInventory();
  const state = warehouseInventory.state;
  state.movements = Array.isArray(state.movements) ? state.movements : [];
  const existingSourceMovements = state.movements.filter(
    (movement) => String(movement?.sourceDocumentId || "") === documentId
  );
  const dispatchMovementTypes = new Set(["salida", "consumo", "compra"]);
  const existingOutgoing = existingSourceMovements.filter((movement) => dispatchMovementTypes.has(movement.type));
  const hasRegisteredReturn = existingSourceMovements.some((movement) => movement.type === "ingreso_evento");
  const now = new Date().toISOString();
  const sourceFileFields = {
    sourcePdfUrl: fileData.pdfUrl,
    sourceJsonUrl: fileData.jsonUrl,
    sourceFileName: fileData.fileName,
    sourceJsonFileName: fileData.jsonFileName
  };

  const handoffPlan = warehouseDispatchHandoffPlan(dispatch, warehouseInventory);
  const handoffReceipt = warehouseDispatchHandoffReceipt(handoffPlan);
  if (handoffPlan.latched) {
    state.movements = state.movements.map(movement => movement.sourceDocumentId === documentId ? { ...movement, ...sourceFileFields } : movement);
    const saved = { state, savedAt: now };
    await writeWarehouseInventory(saved, { actor: warehouseAuditActor(request), source: "requerimiento-equipo" });
    return { warehouseInventory: saved, warehouseReceipt: { id: documentId, received: true, updated: false, locked: true,
      movementCount: existingOutgoing.length,
      mappedQuantity: existingOutgoing.filter(movement => ["salida", "consumo"].includes(movement.type) && !movement.sourceUnmatched && movement.itemId)
        .reduce((sum, movement) => sum + warehouseDispatchQuantity(movement.quantity), 0),
      unmappedQuantity: existingOutgoing.filter(movement => movement.sourceUnmatched).reduce((sum, movement) => sum + warehouseDispatchQuantity(movement.quantity), 0),
      consumedQuantity: existingOutgoing.filter(movement => movement.type === "consumo").reduce((sum, movement) => sum + warehouseDispatchQuantity(movement.quantity), 0),
      purchaseQuantity: existingOutgoing.filter(movement => movement.type === "compra").reduce((sum, movement) => sum + warehouseDispatchQuantity(movement.quantity), 0),
      ...handoffReceipt } };
  }

  if (hasRegisteredReturn) {
    state.movements = state.movements.map((movement) => (
      String(movement?.sourceDocumentId || "") === documentId
        ? { ...movement, ...sourceFileFields }
        : movement
    ));
    state.updatedAt = now;
    const saved = { state, savedAt: now };
    await writeWarehouseInventory(saved, { actor: warehouseAuditActor(request), source: "requerimiento-equipo" });
    return {
      warehouseInventory: saved,
      warehouseReceipt: {
        id: documentId,
        received: true,
        updated: false,
        locked: true,
        movementCount: existingOutgoing.length,
        mappedQuantity: existingOutgoing
          .filter((movement) => ["salida", "consumo"].includes(movement.type) && !movement.sourceUnmatched && movement.itemId)
          .reduce((total, movement) => total + warehouseDispatchQuantity(movement.quantity), 0),
        unmappedQuantity: existingOutgoing
          .filter((movement) => movement.sourceUnmatched)
          .reduce((total, movement) => total + warehouseDispatchQuantity(movement.quantity), 0),
        consumedQuantity: existingOutgoing
          .filter((movement) => movement.type === "consumo")
          .reduce((total, movement) => total + warehouseDispatchQuantity(movement.quantity), 0),
        purchaseQuantity: existingOutgoing
          .filter((movement) => movement.type === "compra")
          .reduce((total, movement) => total + warehouseDispatchQuantity(movement.quantity), 0),
        ...handoffReceipt
      }
    };
  }

  if (existingOutgoing.length) {
    state.movements = state.movements.filter(
      (movement) => !(
        dispatchMovementTypes.has(movement.type)
        && String(movement?.sourceDocumentId || "") === documentId
      )
    );
  }

  const activeItems = (state.items || []).filter((item) => item && !item.archived);
  validateWarehouseDispatchIdentities(dispatch, state);

  const eventName = String(dispatch.name || "Evento por definir").trim() || "Evento por definir";
  const eventPlace = String(dispatch.place || "Lugar por definir").trim() || "Lugar por definir";
  const dateTime = warehouseDispatchDateTime(dispatch, editableData.savedAt || now);
  const commonFields = {
    type: "salida",
    previousQuantity: null,
    date: dateTime.slice(0, 10),
    dateTime,
    responsible: String(dispatch.responsible || "").trim(),
    reference: eventName,
    repair: "",
    sparePart: "",
    description: "",
    rentalDays: 1,
    notes: String(editableData.notes || "").trim(),
    batchId: documentId,
    relatedMovementId: "",
    attachment: null,
    warehouseSignature: "",
    workshopSignature: "",
    sourceType: "requerimiento-equipo",
    sourceDocumentId: documentId,
    sourceEventId: String(dispatch.eventId || "").trim(),
    sourceEventName: eventName,
    sourceEventPlace: eventPlace,
    sourcePlanner: String(dispatch.planner || "").trim(),
    sourceEventDate: String(dispatch.eventDate || "").trim(),
    sourceExpectedReturnAt: String(dispatch.equipmentInAt || "").trim(),
    ...sourceFileFields
  };
  let mappedQuantity = 0;
  let unmappedQuantity = 0;
  let consumedQuantity = 0;
  let purchaseQuantity = 0;
  let lineIndex = 0;

  (Array.isArray(dispatch.items) ? dispatch.items : []).slice(0, 5000).forEach((line) => {
    const description = String(line?.description || "Equipo sin nombre").trim() || "Equipo sin nombre";
    let remaining = warehouseDispatchQuantity(line?.quantity);
    if (!remaining) return;
    const procurementChoice = warehouseDispatchProcurementChoice(line?.procurementChoice);
    const procurementAction = warehouseDispatchProcurementAction(procurementChoice);
    if (procurementChoice) {
      // An external decision is a requested event line, never warehouse stock.
      // Even a matching name or ID must wait for a normal dispatch after the
      // user has recorded the actual purchase in inventory.
      lineIndex += 1;
      const choiceNotes = {
        save: "Equipo guardado tal cual, sin descontar inventario ni asignar renta o compra.",
        rent: "Equipo solicitado para renta, sin descontar inventario de bodega.",
        purchase: "Compra pendiente: guarde el equipo y su cantidad real en inventario para reflejarlo en Requerimiento de Equipo."
      };
      state.movements.push({
        id: warehouseDispatchMovementId(),
        ...commonFields,
        type: procurementChoice === "purchase" ? "compra" : "salida",
        itemId: "",
        itemName: description,
        quantity: remaining,
        procurementChoice,
        procurementAction,
        notes: [commonFields.notes, choiceNotes[procurementChoice]].filter(Boolean).join(" "),
        sourceCategory: String(line?.category || "Equipo"),
        sourceRequestedName: description,
        sourceLineKey: `${warehouseDispatchLookupKey(description)}-${lineIndex}`,
        sourceUnmatched: true,
        createdAt: now
      });
      unmappedQuantity += remaining;
      if (procurementChoice === "purchase") purchaseQuantity += remaining;
      return;
    }
    const identity = EquipmentIdentity.resolve(line, activeItems);
    const candidates = identity.item ? [identity.item] : [];
    const consumable = identity.item ? warehouseDispatchItemIsConsumable(identity.item)
      : line?.itemType === "consumible" || line?.consumable === true || warehouseDispatchHasConsumableMarker(description);
    if (!consumable && identity.item) {
      const id = String(identity.item.id), credit = Math.min(remaining, handoffPlan.credits.get(id) || 0);
      remaining -= credit; handoffPlan.credits.set(id, (handoffPlan.credits.get(id) || 0) - credit);
    }

    candidates.forEach((item) => {
      if (remaining <= 0) return;
      const available = warehouseAvailableForDispatch(state, item.id);
      const quantity = Math.min(remaining, available);
      if (!quantity) return;
      lineIndex += 1;
      state.movements.push({
        id: warehouseDispatchMovementId(),
        ...commonFields,
        type: consumable ? "consumo" : "salida",
        itemId: String(item.id || ""),
        itemName: String(item.name || description),
        quantity,
        sourceCategory: String(line?.category || item.category || "Equipo"),
        sourceRequestedName: description,
        sourceLineKey: `${warehouseDispatchLookupKey(description)}-${lineIndex}`,
        sourceUnmatched: false,
        createdAt: now
      });
      mappedQuantity += quantity;
      if (consumable) consumedQuantity += quantity;
      remaining -= quantity;
    });

    if (remaining > 0) {
      lineIndex += 1;
      state.movements.push({
        id: warehouseDispatchMovementId(),
        ...commonFields,
        type: consumable ? "compra" : "salida",
        itemId: "",
        itemName: description,
        quantity: remaining,
        notes: [
          commonFields.notes,
          consumable
            ? "Cantidad pendiente de comprar: el inventario consumible no era suficiente."
            : "Cantidad no descontada: no estaba disponible en el inventario de bodega."
        ].filter(Boolean).join(" "),
        sourceCategory: String(line?.category || "Equipo"),
        sourceRequestedName: description,
        sourceLineKey: `${warehouseDispatchLookupKey(description)}-${lineIndex}`,
        sourceUnmatched: true,
        createdAt: now
      });
      unmappedQuantity += remaining;
      if (consumable) purchaseQuantity += remaining;
    }
  });

  state.updatedAt = now;
  const saved = { state, savedAt: now };
  state.equipmentHandoffs = [...(state.equipmentHandoffs || []), ...handoffPlan.added];
  await writeWarehouseInventory(saved, { actor: warehouseAuditActor(request), source: "requerimiento-equipo", handoffReceipts: handoffPlan.added });
  return {
    warehouseInventory: saved,
    warehouseReceipt: {
      id: documentId,
      received: true,
      updated: existingOutgoing.length > 0,
      locked: false,
      movementCount: lineIndex,
      mappedQuantity,
      unmappedQuantity,
      consumedQuantity,
      purchaseQuantity,
      ...handoffReceipt
    }
  };
}

async function saveEquipmentBoard(payload, request, response) {
  const html = String(payload?.html || "");
  if (!html.includes("equipment-pdf-document")) {
    errorResponse(response, 400, "No se recibió el cuadro de equipo para guardar.");
    return;
  }

  const pendingDispatch = payload?.pdfOnly !== true && payload?.editableData?.mode === "full" ? payload.editableData.warehouseDispatch : null;
  if (pendingDispatch?.id && !LiveAccess.canAny(authenticatedPrincipal(request), ["warehouse.movements", "warehouse.inventory"])) {
    errorResponse(response, 403, "Su usuario no tiene permiso para registrar salidas de bodega. Puede generar los reportes permitidos sin registrar movimientos.");
    return;
  }
  if (pendingDispatch?.id) {
    const documents = [payload?.editableData?.event, ...(Array.isArray(payload?.editableData?.events) ? payload.editableData.events : [])];
    const stored = equipmentEventStore.readEvents();
    const original = (stored.events || []).find(event => event.id === pendingDispatch.eventId);
    if (original) documents.push(original);
    for (const event of documents.filter(Boolean)) validateEquipmentOcrReview(event);
    const inventory = readWarehouseInventory();
    validateWarehouseDispatchIdentities(pendingDispatch, inventory.state);
    warehouseDispatchHandoffPlan(pendingDispatch, inventory);
  }

  const requestedName = cleanFileName(payload?.fileName || "Cuadro-Equipo-Live-Productions.pdf");
  const { fileName, target } = uniqueEquipmentPdfTarget(requestedName);
  const pdfOnly = payload?.pdfOnly === true;
  const jsonFileName = equipmentEditableJsonFileName(fileName);
  const jsonTarget = path.join(equipmentPdfDir, jsonFileName);
  await generatePdf(html, target, {
    documentSelector: ".equipment-pdf-document",
    pageSelector: ".equipment-pdf-document",
    missingMessage: "No se encontró el cuadro de equipo dentro del HTML enviado al PDF.",
    sizeMessage: "El cuadro de equipo no tiene tamaño visible para imprimir.",
    emptyMessage: "El cuadro de equipo no tiene contenido visible para guardar.",
    htmlFileName: "cuadro-equipo.html",
    paperWidth: 8.5,
    paperHeight: 11
  });

  const publicPath = publicEquipmentPdfPath(fileName);
  const origin = publicOrigin(request);
  if (pdfOnly) {
    jsonResponse(response, 200, {
      fileName,
      folder: equipmentPdfDir,
      pdfUrl: publicPath,
      absolutePdfUrl: origin ? new URL(publicPath, origin).href : publicPath,
      pdfOnly: true
    });
    return;
  }

  const jsonPath = publicEquipmentFilePath(jsonFileName);
  const editableData = payload?.editableData && typeof payload.editableData === "object" && !Array.isArray(payload.editableData)
    ? payload.editableData
    : {};
  const savedEditableData = {
    ...editableData,
    type: "live-productions-equipment-requirement",
    version: Number(editableData.version || 1) || 1,
    savedAt: new Date().toISOString(),
    fileName,
    pdfFileName: fileName,
    jsonFileName,
    pdfUrl: publicPath,
    jsonUrl: jsonPath,
    absolutePdfUrl: origin ? new URL(publicPath, origin).href : publicPath,
    absoluteJsonUrl: origin ? new URL(jsonPath, origin).href : jsonPath
  };
  await fsp.writeFile(jsonTarget, JSON.stringify(savedEditableData, null, 2), "utf8");

  const warehouseResult = await receiveEquipmentBoardInWarehouse(savedEditableData, {
    fileName,
    jsonFileName,
    pdfUrl: publicPath,
    jsonUrl: jsonPath
  }, request);

  jsonResponse(response, 200, {
    fileName,
    jsonFileName,
    folder: equipmentPdfDir,
    pdfUrl: publicPath,
    jsonUrl: jsonPath,
    absolutePdfUrl: origin ? new URL(publicPath, origin).href : publicPath,
    absoluteJsonUrl: origin ? new URL(jsonPath, origin).href : jsonPath,
    ...warehouseResult
  });
}

function serveStatic(request, response, pathname) {
  const requestedPath = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
  if (requestedPath === "/inventory-initial-state.json" || requestedPath.split("/").includes(".equipment-private")) {
    errorResponse(response, 404, "Archivo no encontrado.");
    return;
  }
  const isPdfRequest = requestedPath.startsWith("/cotizaciones-generadas/");
  const isEquipmentPdfRequest = requestedPath.startsWith("/cuadros-equipo/");
  if ((isPdfRequest || isEquipmentPdfRequest) && !requireAuth(request, response)) return;
  const publicFile = /^\/(?:index\.html|warehouse-module\.html|warehouse-inventory\.css|(?:app|styles|inventory|equipment(?:-[a-z-]+)?|warehouse-import-(?:review|corrections)|live-access)\.(?:js|css))$/.test(requestedPath);
  const publicAsset = /^\/assets\/[a-zA-Z0-9_./ -]+\.(?:png|jpe?g|webp|svg|ico|woff2?|ttf)$/i.test(requestedPath);
  if (!isPdfRequest && !isEquipmentPdfRequest && !publicFile && !publicAsset) {
    errorResponse(response, 404, "Archivo no encontrado.");
    return;
  }
  const baseDir = isPdfRequest ? pdfDir : isEquipmentPdfRequest ? equipmentPdfDir : rootDir;
  const relativePath = isPdfRequest
    ? requestedPath.replace(/^\/cotizaciones-generadas\//, "")
    : isEquipmentPdfRequest
      ? requestedPath.replace(/^\/cuadros-equipo\//, "")
      : `.${requestedPath}`;
  const filePath = path.resolve(baseDir, relativePath);

  if (filePath !== path.resolve(baseDir) && !filePath.startsWith(path.resolve(baseDir) + path.sep)) {
    errorResponse(response, 403, "Ruta no permitida.");
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      errorResponse(response, 404, "Archivo no encontrado.");
      return;
    }

    const extension = path.extname(filePath).toLocaleLowerCase("es-GT");
    const contentType = mimeTypes[extension] || "application/octet-stream";
    const responseData = requestedPath === "/index.html"
      ? Buffer.from(
          data
            .toString("utf8")
            .replace(
              /(app\.js|live-access\.(?:js|css)|equipment-catalog\.js|equipment-inventory\.js|equipment-name-picker\.(?:js|css)|equipment-(?:identity|import-identity|draft-transfers|transfer-presentation|document-audit|planner|batch-events|event-personalizer|extras-library|workspace|service-import|handoffs|report-viewer)\.(?:js|css)|equipment\.js|inventory\.js|warehouse-import-(?:review|corrections)\.js)\?v=[^"'&<>\s]+/g,
              `$1?v=${warehouseAssetVersion}`
            ),
          "utf8"
        )
      : data;
    const headers = { "Content-Type": contentType };
    if (requestedPath === "/index.html" || ["app.js", "live-access.js", "equipment-identity.js", "equipment-import-identity.js", "equipment-draft-transfers.js", "equipment-draft-transfers.css", "equipment-transfer-presentation.js", "equipment-document-audit.js", "equipment-planner.js", "equipment-planner.css", "equipment-batch-events.js", "equipment-batch-events.css", "equipment-catalog.js", "equipment-inventory.js", "equipment-name-picker.js", "equipment-name-picker.css", "equipment.js", "inventory.js", "equipment-handoffs.js", "equipment-report-viewer.js", "equipment-report-viewer.css", "warehouse-import-review.js", "warehouse-import-corrections.js", "equipment-service-import.js", "equipment-event-personalizer.js", "equipment-event-personalizer.css", "equipment-extras-library.js", "equipment-extras-library.css", "equipment-workspace.js", "equipment-workspace.css"].some(
      (asset) => requestedPath === `/${asset}`
    )) {
      headers["Cache-Control"] = "no-store";
    }
    response.writeHead(200, headers);
    response.end(responseData);
  });
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || "127.0.0.1"}`);

  try {
    if (url.pathname === "/api/users" || url.pathname.startsWith("/api/users/")
      || url.pathname === "/api/account/password" || url.pathname.startsWith("/api/account/password/")) {
      errorResponse(response, 404, "Ruta no encontrada.");
      return;
    }
    if (request.method === "GET" && ["/api/sesion", "/api/session"].includes(url.pathname)) {
      jsonResponse(response, 200, liveSessionResponse(authenticatedPrincipal(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/login") {
      const payload = await readJsonBody(request);
      liveUsers.reload();
      const user = liveUsers.authenticate(payload.username, payload.password);
      if (!user) {
        errorResponse(response, 401, "Usuario o contraseña incorrectos.");
        return;
      }
      const token = signSession({
        ...liveUsers.sessionFor(user),
        exp: Date.now() + 7 * 24 * 60 * 60 * 1000
      });
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": sessionCookie(request, token)
      });
      response.end(JSON.stringify(liveSessionResponse(user)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/logout") {
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": [expiredSessionCookie(), "lt_luxury_session=; Path=/luxury/; HttpOnly; SameSite=Lax; Max-Age=0"]
      });
      response.end(JSON.stringify({ authenticated: false }));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/inventario-bodega") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, projectWarehousePayload(readWarehouseInventory(), authenticatedPrincipal(request)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/inventario-bodega/importar-archivo") {
      if (!requireAuth(request, response)) return;
      await previewWarehouseFile(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/inventario-bodega/ingresos-desde-equipo") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => ingressEquipmentStock(payload, request, response));
      return;
    }

    if (request.method === "PUT" && url.pathname === "/api/inventario-bodega") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => saveWarehouseInventory(payload, response, request));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/inventario-bodega/restaurar") {
      if (!requireAuth(request, response)) return;
      await enqueueSave(() => restoreWarehouseInventory(response, request));
      return;
    }

    const requirementDoneMatch = url.pathname.match(/^\/requerimientos\/realizado\/([^/]+)\/?$/);
    if (request.method === "GET" && requirementDoneMatch) {
      showRequirementDoneForm(decodeURIComponent(requirementDoneMatch[1]), response);
      return;
    }
    if (request.method === "POST" && requirementDoneMatch) {
      const payload = await readFormBody(request);
      await enqueueSave(() =>
        confirmRequirementByToken(decodeURIComponent(requirementDoneMatch[1]), payload, response)
      );
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/requerimientos") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, listRequirements(request));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/requerimientos/rescate") {
      if (!requireAuth(request, response)) return;
      listRequirementRecoveryBackups(response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/requerimientos/rescate") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => restoreRequirementBackup(payload, request, response));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/requerimientos/import") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => importRequirementState(payload, request, response));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/requerimientos/colaboradores") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => createRequirementCollaborator(payload, request, response));
      return;
    }

    const requirementCollaboratorMatch = url.pathname.match(/^\/api\/requerimientos\/colaboradores\/(\d+)$/);
    if (request.method === "PUT" && requirementCollaboratorMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() =>
        updateRequirementCollaborator(Number(requirementCollaboratorMatch[1]), payload, request, response)
      );
      return;
    }

    if (request.method === "DELETE" && requirementCollaboratorMatch) {
      if (!requireAuth(request, response)) return;
      await enqueueSave(() =>
        archiveRequirementCollaborator(Number(requirementCollaboratorMatch[1]), request, response)
      );
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/requerimientos/tareas") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => createRequirementTask(payload, request, response));
      return;
    }

    const requirementTaskMatch = url.pathname.match(/^\/api\/requerimientos\/tareas\/(\d+)$/);
    if (request.method === "PUT" && requirementTaskMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() =>
        updateRequirementTaskStatus(Number(requirementTaskMatch[1]), payload, request, response)
      );
      return;
    }

    const requirementSentMatch = url.pathname.match(/^\/api\/requerimientos\/tareas\/(\d+)\/enviado$/);
    if (request.method === "POST" && requirementSentMatch) {
      if (!requireAuth(request, response)) return;
      await enqueueSave(() => markRequirementTaskSent(Number(requirementSentMatch[1]), request, response));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cotizaciones") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => saveQuote(payload, response));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cotizaciones/lote") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => saveQuoteBatch(payload, response));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cuadros-equipo/exportar-aplicacion") {
      if (!requireAuth(request, response)) return;
      if (!canExportEquipmentApplication(authenticatedPrincipal(request))) {
        errorResponse(response, 403, "Solo administración con acceso a Equipo y Contabilidad puede exportar los datos de la aplicación.");
        return;
      }
      await enqueueSave(() => {
        const exported = createEquipmentDesktopExport({ dataDir, equipmentPdfDir, catalog: currentEquipmentBaseCatalog() });
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="equipo-${exported.exportedAt.slice(0, 10)}.liveequipo"`,
          "Content-Length": Buffer.byteLength(exported.body),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        response.end(exported.body);
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cuadros-equipo/catalogo") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, readEquipmentCatalogOverridesForVersion(url.searchParams.get("baseVersion")));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cuadros-equipo/exportar-servicios.xlsx") {
      if (!requireAuth(request, response)) return;
      await downloadEquipmentServiceWorkbook(url, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo/servicios-personalizados") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => savePersonalizedEquipmentService(payload, response));
      return;
    }

    if (url.pathname === "/api/cuadros-equipo/extras" && ["GET", "POST"].includes(request.method)) {
      if (!requireAuth(request, response)) return;
      if (request.method === "GET") jsonResponse(response, 200, equipmentEventStore.readExtras());
      else {
        const payload = await readJsonBody(request);
        await enqueueSave(() => jsonResponse(response, 200, equipmentEventStore.addExtra(payload, authenticatedUser(request))));
      }
      return;
    }

    const extraEntryMatch = url.pathname.match(/^\/api\/cuadros-equipo\/extras\/([A-Za-z0-9][A-Za-z0-9_-]{0,239})$/);
    if (request.method === "DELETE" && extraEntryMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => jsonResponse(response, 200, equipmentEventStore.archiveExtra(extraEntryMatch[1], payload, authenticatedUser(request))));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cuadros-equipo/eventos") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, equipmentEventStore.readEvents());
      return;
    }

    const equipmentEventMatch = url.pathname.match(/^\/api\/cuadros-equipo\/eventos\/([A-Za-z0-9][A-Za-z0-9_-]{0,239})$/);
    if (["PUT", "DELETE"].includes(request.method) && equipmentEventMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => {
        let result;
        if (request.method === "PUT") {
          const inventory = readWarehouseInventory();
          validateEquipmentEventConfirmation(equipmentEventMatch[1], payload, inventory);
          result = equipmentEventStore.putEvent(equipmentEventMatch[1], payload, authenticatedUser(request), inventory);
        } else result = equipmentEventStore.cancelEvent(equipmentEventMatch[1], payload, authenticatedUser(request));
        jsonResponse(response, 200, result);
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cuadros-equipo/trasiegos") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, equipmentEventStore.readTransfers());
      return;
    }

    const equipmentTransferMatch = url.pathname.match(/^\/api\/cuadros-equipo\/trasiegos\/([A-Za-z0-9][A-Za-z0-9_-]{0,239})$/);
    if (["PUT", "DELETE"].includes(request.method) && equipmentTransferMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => jsonResponse(response, 200, request.method === "PUT"
        ? equipmentEventStore.putTransfer(equipmentTransferMatch[1], payload, authenticatedUser(request), readWarehouseInventory())
        : equipmentEventStore.cancelTransfer(equipmentTransferMatch[1], payload, authenticatedUser(request))));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo/disponibilidad") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      const current = equipmentEventStore.previewEvent(payload?.event);
      const availability = calculateEquipmentAvailability(current.events, readWarehouseInventory(), {
        from: payload?.from || "", to: payload?.to || "", transfers: current.transfers,
        routeEstimates: payload?.routeEstimates
      });
      jsonResponse(response, 200, { ...availability, revision: current.revision, preview: true });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cuadros-equipo/disponibilidad") {
      if (!requireAuth(request, response)) return;
      const current = equipmentEventStore.readEvents();
      const availability = calculateEquipmentAvailability(current.events, readWarehouseInventory(), {
        from: url.searchParams.get("from") || "", to: url.searchParams.get("to") || "", transfers: current.transfers
      });
      jsonResponse(response, 200, { ...availability, revision: current.revision });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo/plan-logistico") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      const current = equipmentEventStore.readEvents();
      const availability = calculateEquipmentAvailability(current.events, readWarehouseInventory(), {
        from: payload?.from || "", to: payload?.to || "", transfers: current.transfers,
        routeEstimates: payload?.routeEstimates
      });
      jsonResponse(response, 200, { ...availability, revision: current.revision, simulation: true });
      return;
    }

    if (request.method === "PUT" && url.pathname === "/api/cuadros-equipo/catalogo") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => saveEquipmentCatalogOverride(payload, response));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo/importar-archivo") {
      if (!requireAuth(request, response)) return;
      await previewEquipmentServiceFile(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/requerimientos-equipo/importar-eventos") {
      if (!requireAuth(request, response)) return;
      await previewEquipmentEventFile(request, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo/reportes/provisional") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      if (payload?.format !== undefined && !["html", "pdf", "xlsx", "json"].includes(payload.format)) {
        errorResponse(response, 400, "Seleccione un formato válido para el reporte."); return;
      }
      if (["html", "json"].includes(payload?.format)) {
        await downloadProvisionalEquipmentReport(payload, response);
        return;
      }
      // Share the existing print queue so concurrent downloads cannot replace
      // the reusable Chromium document while another PDF is printing.
      await enqueueSave(() => downloadProvisionalEquipmentReport(payload, response));
      return;
    }

    const cancelServiceImport = url.pathname.match(/^\/api\/cuadros-equipo\/importar-archivo\/([A-Za-z0-9_-]{43})$/);
    if (request.method === "DELETE" && cancelServiceImport) {
      if (!requireAuth(request, response)) return;
      const entry = equipmentServiceImportPreviews.get(cancelServiceImport[1]);
      if (entry && !entry.completed && entry.owner === equipmentImportOwner(request)) {
        equipmentServiceImportPreviews.delete(cancelServiceImport[1]);
      }
      response.writeHead(204);
      response.end();
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo/importar-servicios/plan") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await previewEquipmentServiceImportPlan(payload, request, response);
      return;
    }

    if (request.method === "PUT" && url.pathname === "/api/cuadros-equipo/importar-servicios") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => saveImportedEquipmentServices(payload, request, response));
      return;
    }

    const equipmentSourceMatch = url.pathname.match(/^\/api\/cuadros-equipo\/fuentes\/([a-f0-9-]{36})$/i);
    if (request.method === "GET" && equipmentSourceMatch) {
      if (!requireAuth(request, response)) return;
      downloadEquipmentServiceSource(equipmentSourceMatch[1], response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/cuadros-equipo") {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => saveEquipmentBoard(payload, request, response));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cotizaciones") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, {
        records: listQuotes(url.searchParams.get("search"), {
          all: url.searchParams.get("all") === "1",
          full: url.searchParams.get("full") === "1"
        })
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/secuencia") {
      if (!requireAuth(request, response)) return;
      jsonResponse(response, 200, { nextNumber: nextQuoteNumber() });
      return;
    }

    const quoteMatch = url.pathname.match(/^\/api\/cotizaciones\/(\d+)$/);
    if (request.method === "GET" && quoteMatch) {
      if (!requireAuth(request, response)) return;
      const quote = getQuote(Number(quoteMatch[1]));
      if (!quote) errorResponse(response, 404, "No se encontró la cotización.");
      else jsonResponse(response, 200, quote);
      return;
    }

    if (request.method === "PUT" && quoteMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await enqueueSave(() => updateQuote(Number(quoteMatch[1]), payload, response));
      return;
    }

    if (request.method === "DELETE" && quoteMatch) {
      if (!requireAuth(request, response)) return;
      await enqueueSave(() => deleteQuote(Number(quoteMatch[1]), response));
      return;
    }

    const whatsappQuoteMatch = url.pathname.match(/^\/api\/cotizaciones\/(\d+)\/whatsapp$/);
    if (request.method === "POST" && whatsappQuoteMatch) {
      if (!requireAuth(request, response)) return;
      const payload = await readJsonBody(request);
      await sendQuoteByWhatsapp(Number(whatsappQuoteMatch[1]), payload, request, response);
      return;
    }

    if (request.method === "GET" || request.method === "HEAD") {
      serveStatic(request, response, url.pathname);
      return;
    }

    errorResponse(response, 405, "Método no permitido.");
  } catch (error) {
    errorResponse(response, Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500, error.message || "Error interno del servidor.");
  }
}

const server = http.createServer(handleRequest);

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`No se pudo iniciar Cotizador Live Productions: el puerto ${port} ya esta ocupado por otro programa.`);
    console.error(`Cierre el programa que usa el puerto ${port} o reinicie la Mac y vuelva a abrir el cotizador.`);
  } else if (error.code === "EACCES" || error.code === "EPERM") {
    console.error(`No se pudo iniciar Cotizador Live Productions: macOS no permitio usar 127.0.0.1:${port}.`);
    console.error("Cierre Safari y vuelva a abrir la app. Si continua, reinicie la Mac.");
  } else {
    console.error(`No se pudo iniciar Cotizador Live Productions: ${error.message}`);
  }
  process.exitCode = 1;
});

if (process.env.WAREHOUSE_MIGRATION_ONLY === "1") {
  db.close();
  console.log("Migración de inventario verificada.");
} else {
  server.listen(port, host, () => {
    const visibleHost = host === "0.0.0.0" ? "localhost" : host;
    console.log(`Cotizador Live Productions listo en http://${visibleHost}:${port}/index.html`);
    console.log(`PDFs: ${pdfDir}`);
    console.log(`Cuadros de equipo: ${equipmentPdfDir}`);
    console.log(`SQLite: ${dbPath}`);
    console.log(`Respaldos SQLite: ${backupDir}`);

    if (process.env.DISABLE_PDF_WARMUP !== "1") {
      const browserPath = findBrowserExecutable();
      if (browserPath) getPdfEngine(browserPath).catch(() => {});
    }
  });
}
