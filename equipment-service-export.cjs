"use strict";

const ExcelJS = require("exceljs");

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_ROWS = 100000;
const MAX_CELL_TEXT = 32767;
const present = (value) => value !== undefined && value !== null && value !== "";
const literal = (value) => typeof value === "string" ? value : value === undefined || value === null ? ""
  : typeof value === "object" ? JSON.stringify(value) : String(value);
const array = (value) => Array.isArray(value) ? value : [];

function invalid(message) {
  const error = new Error(message);
  error.code = "EQUIPMENT_SERVICE_EXPORT_INVALID";
  error.statusCode = 400;
  return error;
}

function text(value) {
  const result = literal(value);
  if (result.length > MAX_CELL_TEXT) throw invalid("Una celda supera los 32,767 caracteres que admite Excel. Divida ese texto antes de exportar.");
  return result;
}

function currentItem(item, serviceName) {
  const value = Array.isArray(item) ? item[0] : item?.quantity;
  const quantity = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  const description = literal(Array.isArray(item) ? item[1] : item?.description);
  if (!Number.isFinite(quantity) || quantity < 0 || !description.trim()) {
    throw invalid(`El servicio «${serviceName}» contiene un equipo sin descripción o con cantidad inválida. Corríjalo antes de exportar.`);
  }
  return { quantity, description: text(description), raw: item };
}

function groupsFor(catalog) {
  return Array.isArray(catalog.groups) ? catalog.groups : Object.values(catalog.groups || {});
}

function selectedServices(catalog, requested) {
  if (!catalog || typeof catalog !== "object" || !catalog.services || typeof catalog.services !== "object" || Array.isArray(catalog.services)) {
    throw invalid("No se recibió el catálogo actual de servicios.");
  }
  const entries = Object.entries(catalog.services);
  if (!entries.length) throw invalid("No hay tipos de servicio para exportar.");
  let selected;
  if (requested !== undefined) {
    if (!Array.isArray(requested) || !requested.length || requested.some((id) => typeof id !== "string" || !Object.hasOwn(catalog.services, id))) {
      throw invalid("Seleccione uno o más tipos de servicio existentes para exportar.");
    }
    if (new Set(requested).size !== requested.length) throw invalid("La selección contiene un tipo de servicio repetido.");
    selected = new Set(requested);
  }
  const groups = groupsFor(catalog);
  const ids = [...new Set([...groups.flatMap((group) => array(group.serviceIds)), ...entries.map(([id]) => id)])];
  return ids.filter((id) => Object.hasOwn(catalog.services, id) && (!selected || selected.has(id))).map((id) => {
    const service = catalog.services[id];
    if (!service || typeof service !== "object" || !literal(service.name).trim()) throw invalid(`El tipo de servicio «${id}» no tiene un nombre válido.`);
    const group = groups.find((candidate) => candidate.id === service.groupId) || groups.find((candidate) => array(candidate.serviceIds).includes(id));
    return { id, service, groupLabel: literal(group?.label || group?.name || service.groupId) };
  });
}

function uniqueSheetName(value, used) {
  let stem = literal(value).replace(/[\\/?*\[\]:\x00-\x1f]/g, " ").replace(/^'+|'+$/g, "").trim() || "Servicio";
  // The generic service reader intentionally excludes inventory worksheets.
  // A service that happens to have that name is still a service in this file.
  if (stem.normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase() === "inventario") stem = "Servicio Inventario";
  let suffix = "", number = 1, name;
  do {
    name = stem.slice(0, 31 - suffix.length) + suffix;
    suffix = ` (${++number})`;
  } while (used.has(name.toLocaleLowerCase("es")));
  used.add(name.toLocaleLowerCase("es"));
  return name;
}

function rowNotes(row, item) {
  const notes = [...array(row?.notes)];
  for (const note of array(item?.raw?.notes)) if (!notes.some((existing) => literal(existing) === literal(note))) notes.push(note);
  const cellNotes = new Set();
  for (const cell of [...array(row?.cells), ...array(item?.raw?.sourceCells)]) {
    if (!present(cell?.note)) continue;
    const location = cell.address || cell.ref || (cell.column !== undefined ? `columna ${cell.column}` : "sin referencia");
    const value = `Nota de celda ${location}: ${literal(cell.note)}`;
    if (cellNotes.has(value)) continue;
    cellNotes.add(value);
    notes.push(value);
  }
  return notes.filter(present).map(literal);
}

function sourceExtras(row, item) {
  const cells = array(row?.cells).length ? row.cells : array(item?.raw?.sourceCells);
  const quantityRefs = new Set(array(row?.quantityRefs)), descriptionRefs = new Set(array(row?.descriptionRefs));
  if (quantityRefs.size || descriptionRefs.size) return cells.filter((cell) => !quantityRefs.has(cell.ref) && !descriptionRefs.has(cell.ref));
  // Clipboard rows may have only zero-based columns instead of references.
  // Remove one proven quantity cell and one proven description cell, never
  // every equal value: an additional zero or repeated text is still data.
  let quantityRemoved = false, descriptionRemoved = false;
  const originalQuantity = row?.quantity ?? item?.quantity;
  const originalDescription = row?.description ?? item?.description;
  return cells.filter((cell) => {
    const value = cell?.value ?? cell?.text;
    if (!quantityRemoved && present(value) && literal(value).trim() === literal(originalQuantity).trim()) { quantityRemoved = true; return false; }
    if (!descriptionRemoved && literal(value) === literal(originalDescription)) { descriptionRemoved = true; return false; }
    return true;
  });
}

function extraText(cells, { includeNotes = true } = {}) {
  return cells.map((cell) => {
    const value = cell?.value !== undefined ? cell.value : cell?.text;
    const location = cell?.address || cell?.ref || (cell?.column !== undefined ? `columna ${cell.column}` : "");
    return `Celda ${location || "sin referencia"}: ${literal(value)}${includeNotes && present(cell?.note) ? `\nNota de celda: ${literal(cell.note)}` : ""}`;
  }).join("\n");
}

function sectionRows(section, serviceName) {
  const items = array(section?.items).map((item) => currentItem(item, serviceName));
  const output = [], usedItems = new Set(), representedNotes = [];
  let nextItem = 0;
  for (const row of array(section?.rows)) {
    if (!row || typeof row !== "object" || row.referenceOnly || row.type === "reference") continue;
    if (row.type === "item" || row.kind === "item") {
      const sourceIndex = row.sourceItemIndex;
      let index = sourceIndex !== undefined ? items.findIndex((item) => !Array.isArray(item.raw) && item.raw?.sourceItemIndex === sourceIndex) : -1;
      if (index < 0) index = Number.isInteger(row.itemIndex) ? row.itemIndex : Number.isInteger(sourceIndex) ? sourceIndex : nextItem;
      while (index === nextItem && usedItems.has(index)) index++;
      if (index < 0 || index >= items.length || usedItems.has(index)) continue;
      usedItems.add(index); nextItem = Math.max(nextItem, index + 1);
      const item = items[index], notes = rowNotes(row, item);
      representedNotes.push(...notes);
      output.push({ values: [item.quantity, item.description, notes.join("\n"), extraText(sourceExtras(row, item), { includeNotes: false })], kind: "item" });
      continue;
    }
    const description = present(row.description) ? literal(row.description) : array(row.cells).map((cell) => literal(cell?.value ?? cell?.text)).join(" | ");
    if (!description && !array(row.cells).length && !array(row.notes).length) continue;
    const notes = rowNotes(row, null);
    representedNotes.push(description, ...notes);
    // Observations are explicitly labelled. A source heading such as
    // "Servicio: ..." must never be mistaken for a second exported service.
    const label = ["header", "heading", "category"].includes(row.type) ? "Encabezado original" : "Nota original";
    output.push({ values: [null, null, `${label}: ${description}${notes.length ? `\n${notes.join("\n")}` : ""}`, extraText(array(row.cells), { includeNotes: false })], kind: "note" });
  }
  items.forEach((item, index) => {
    if (usedItems.has(index)) return;
    const notes = rowNotes(null, item);
    representedNotes.push(...notes);
    output.push({ values: [item.quantity, item.description, notes.join("\n"), extraText(sourceExtras(null, item), { includeNotes: false })], kind: "item" });
  });
  // Imported sections often mirror row notes in section.notes. Subtract only
  // those exact occurrences; distinct notes and legitimate repetitions stay.
  for (const note of array(section?.notes)) {
    const value = literal(note), found = representedNotes.indexOf(value);
    if (found >= 0) { representedNotes.splice(found, 1); continue; }
    if (present(note)) output.push({ values: [null, null, `Nota de la categoría: ${value}`], kind: "note" });
  }
  const representedCells = new Set(array(section?.rows).flatMap((row) => array(row?.cells)).map((cell) => cell?.ref).filter(Boolean));
  const orphanCells = array(section?.sourceCells).filter((cell) => !cell?.ref || !representedCells.has(cell.ref));
  if (orphanCells.length) output.push({ values: [null, null, "Celdas adicionales de la categoría", extraText(orphanCells)], kind: "note" });
  return output;
}

function exportBlocks(service) {
  const blocks = [{ name: service.name, sections: array(service.mainSections), notes: service.notes }];
  for (const [id, option] of Object.entries(service.audioOptions || {})) {
    if (!option || typeof option !== "object") continue;
    const label = literal(option.label || id), audioSections = array(service.mainSections).filter((section) => section?.audioVariant);
    const sections = audioSections.length ? array(service.mainSections).map((section) => section?.audioVariant
      ? { title: `AUDIO - ${label}`, items: array(option.items) } : section) : [{ title: `Variante de audio: ${label}`, items: array(option.items) }];
    blocks.push({ name: `${service.name} — Audio ${label}`, sections, notes: audioSections.length
      ? "Alternativa de audio: este cuadro sustituye la opción de audio del servicio base. No se suma con el cuadro base ni con otras alternativas."
      : "Solo variante de audio: este cuadro es una alternativa independiente. No incluye el equipo del servicio base." });
  }
  for (const [index, extra] of array(service.extras).entries()) {
    const title = literal(extra?.title || extra?.label || `Extra ${index + 1}`);
    blocks.push({ name: `${service.name} — Extra ${title}`, sections: [extra], notes: "Extra opcional del servicio. Este cuadro se mantiene separado del equipo principal." });
  }
  return blocks;
}

/**
 * Build a wholly editable XLSX from the caller's current, authorized catalogue.
 * No file, catalogue, inventory or historical state is read by this helper.
 * Each optional extra/audio alternative is an explicitly separate source
 * table, so an importer cannot silently add all alternatives to one service.
 */
async function exportServiceWorkbook(catalog, { serviceIds } = {}) {
  const selected = selectedServices(catalog, serviceIds);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Live Productions";
  workbook.subject = "Tipos de servicio y cuadros de equipo editables";
  const usedNames = new Set();
  let rowCount = 0;
  for (const { service, groupLabel } of selected) {
    for (const block of exportBlocks(service)) {
      const sheet = workbook.addWorksheet(uniqueSheetName(block.name, usedNames));
      sheet.columns = [{ width: 13 }, { width: 68 }, { width: 58 }, { width: 58 }];
      sheet.views = [{ state: "frozen", ySplit: 3 }];
      const add = (values, kind) => {
        if (++rowCount > MAX_ROWS) throw invalid("La exportación supera las 100,000 filas. Seleccione menos servicios y exporte por partes.");
        const row = sheet.addRow(values.map((value) => value === null || value === undefined ? null : typeof value === "number" ? value : text(value)));
        row.alignment = { vertical: "top", wrapText: true };
        if (kind === "title" || kind === "category") {
          sheet.mergeCells(row.number, 1, row.number, 4);
          row.font = { bold: true, color: { argb: "FFFFFFFF" }, size: kind === "title" ? 15 : 12 };
          row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: kind === "title" ? "FF142F3D" : "FF303030" } };
        } else if (kind === "header") {
          row.font = { bold: true };
          row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EDF1" } };
        } else if (kind === "note") row.font = { color: { argb: "FF475569" }, italic: true };
        if (typeof values[0] === "number") row.getCell(1).numFmt = "0.##########";
        return row;
      };
      add([`Servicio: ${block.name}`], "title");
      if (groupLabel) add([null, null, `Grupo del servicio: ${groupLabel}`], "note");
      if (present(block.notes)) add([null, null, `Notas del servicio: ${literal(block.notes)}`], "note");
      if (!block.sections.length) throw invalid(`El servicio «${block.name}» no contiene cuadros de equipo para exportar.`);
      for (const [index, section] of block.sections.entries()) {
        add([`Categoria: ${literal(section?.title || `Cuadro ${index + 1}`)}`], "category");
        add(["Cantidad", "Descripción", "Observaciones", "Celdas adicionales"], "header");
        for (const row of sectionRows(section, block.name)) add(row.values, row.kind);
      }
      sheet.pageSetup = { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    }
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

module.exports = { exportServiceWorkbook, XLSX_MIME };
