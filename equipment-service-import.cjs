const crypto = require("node:crypto");
const path = require("node:path");
const { createRequire } = require("node:module");
const ExcelJS = require("exceljs");
const unzipper = require("unzipper");
const { normalizeXlsxNamespaces } = require("./warehouse-xlsx-normalize.cjs");
const { SaxesParser } = createRequire(require.resolve("exceljs"))("saxes");

const LIMITS = { fileBytes: 15 * 1024 * 1024, expandedBytes: 100 * 1024 * 1024,
  zipEntries: 2000, pages: 100, rows: 10000, cells: 100000, pageTextItems: 10000 };
const ALIASES = {
  service: ["servicio", "tipo de servicio", "paquete", "service"],
  category: ["categoria", "category", "seccion", "grupo", "rubro"],
  description: ["descripcion", "descripcion del equipo", "descripcion de equipo", "equipo", "nombre", "nombre del equipo", "articulo", "material", "description", "equipment", "item"],
  quantity: ["cantidad", "cant", "qty", "quantity", "unidades"],
  notes: ["nota", "notas", "observacion", "observaciones", "comentario", "comentarios", "notes"]
};
const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const key = (value) => clean(value).normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase().replace(/[.:]+$/g, "").trim();
const clone = (value) => JSON.parse(JSON.stringify(value));
const field = (value) => Object.keys(ALIASES).find((name) => ALIASES[name].includes(key(value)));

function invalid(message) {
  const error = new Error(message);
  error.code = "EQUIPMENT_SERVICE_IMPORT_INVALID";
  error.statusCode = 400;
  return error;
}

function quantity(value) {
  const raw = typeof value === "number" ? value : clean(value).replace(/\s*(?:unidades?|uds?\.?|piezas?)$/i, "").trim();
  const number = typeof raw === "number" ? raw : /^\d+$/.test(raw) ? Number(raw)
    : /^\d+[.,]0+$/.test(raw) && !/^[1-9]\d{0,2}[.,]000$/.test(raw) ? Number(raw.replace(",", "."))
      : /^\d{1,3}(?:[ ,]\d{3})+$/.test(raw) ? Number(raw.replace(/[ ,]/g, "")) : NaN;
  return Number.isSafeInteger(number) && number >= 0 && number <= 100000 ? number : null;
}

function displayedCell(cell) {
  const value = cell.value;
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return value;
  if (value instanceof Date) return cell.text || value.toISOString();
  if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join("");
  // ExcelJS's value getter omits falsy cached formula results, including 0.
  // The result getter reads the original parsed model without that filtering.
  if ("formula" in value || "sharedFormula" in value) return cell.result ?? `=${value.formula || value.sharedFormula}`;
  return value.text ?? cell.text ?? "";
}

async function restoreEmptyCellNotes(workbook, buffer) {
  const archive = await unzipper.Open.buffer(buffer);
  const files = new Map(archive.files.map((entry) => [entry.path, entry]));
  const parse = async (name, open, text = () => {}, close = () => {}) => {
    const entry = files.get(name);
    if (!entry) return;
    const parser = new SaxesParser({ xmlns: true });
    parser.on("opentag", (tag) => open(tag.local, Object.fromEntries(Object.values(tag.attributes).map((attribute) => [attribute.name, attribute.value]))));
    parser.on("text", text);
    parser.on("cdata", text);
    parser.on("closetag", (tag) => close(tag.local));
    parser.on("error", (error) => { throw error; });
    parser.write((await entry.buffer()).toString("utf8")).close();
  };
  const relationships = async (name) => {
    const result = [];
    await parse(name, (tag, attributes) => { if (tag === "Relationship") result.push(attributes); });
    return result;
  };
  const resolve = (owner, target) => {
    const resolved = path.posix.normalize(target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(owner), target));
    if (!resolved.startsWith("xl/") || !files.has(resolved)) throw invalid("No se pueden verificar las relaciones de comentarios del Excel.");
    return resolved;
  };
  const sheets = [];
  await parse("xl/workbook.xml", (tag, attributes) => { if (tag === "sheet") sheets.push(attributes); });
  const workbookRelations = await relationships("xl/_rels/workbook.xml.rels");
  for (const source of sheets) {
    const sheet = workbook.getWorksheet(source.name);
    const relationship = workbookRelations.find((entry) => entry.Id === source["r:id"] && entry.TargetMode !== "External");
    if (!sheet || !relationship) continue;
    const sheetPath = resolve("xl/workbook.xml", relationship.Target);
    const relationsPath = path.posix.join(path.posix.dirname(sheetPath), "_rels", path.posix.basename(sheetPath) + ".rels");
    for (const relation of await relationships(relationsPath)) {
      if (!/\/comments$/.test(relation.Type || "") || relation.TargetMode === "External") continue;
      const commentsPath = resolve(sheetPath, relation.Target);
      let address = "", note = null, inText = false, segment = "";
      await parse(commentsPath, (tag, attributes) => {
        if (tag === "comment") { address = attributes.ref || ""; note = { texts: [] }; }
        if (tag === "t" && note) { inText = true; segment = ""; }
      }, (value) => { if (inText) segment += value; }, (tag) => {
        if (tag === "t" && note) { note.texts.push({ text: segment }); inText = false; }
        if (tag !== "comment") return;
        const coordinate = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
        const column = coordinate?.[1].split("").reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
        if (!coordinate || column > 16384 || Number(coordinate[2]) > 1048576) throw invalid("El Excel contiene una referencia de comentario inválida.");
        if (Number(coordinate[2]) > LIMITS.rows) throw invalid("El Excel contiene comentarios fuera del límite de 10,000 filas. Divida el libro en archivos más pequeños.");
        const cell = sheet.getCell(address);
        // ExcelJS already preserves notes attached to existing cells. Only
        // restore the valid OOXML comments it drops for absent/empty cells.
        if (!cell.note) cell.note = note;
        note = null;
      });
    }
  }
}

async function loadWorkbook(buffer, { preserveCellNotes = false } = {}) {
  try {
    const archive = await unzipper.Open.buffer(buffer);
    if (archive.files.length > LIMITS.zipEntries || archive.files.reduce((sum, entry) => sum + entry.uncompressedSize, 0) > LIMITS.expandedBytes) {
      throw invalid("El Excel contiene demasiados datos comprimidos. Divida el libro en archivos más pequeños.");
    }
    let expanded = 0;
    for (const entry of archive.files) {
      await new Promise((resolve, reject) => {
        const stream = entry.stream();
        stream.on("data", (chunk) => {
          expanded += chunk.length;
          if (expanded > LIMITS.expandedBytes) stream.destroy(invalid("El Excel supera el límite de 100 MB descomprimidos."));
        });
        stream.once("error", reject);
        stream.once("end", resolve);
      });
    }
    const workbook = new ExcelJS.Workbook();
    const normalized = await normalizeXlsxNamespaces(buffer, { maxExpandedBytes: LIMITS.expandedBytes, maxEntries: LIMITS.zipEntries });
    await workbook.xlsx.load(normalized);
    if (preserveCellNotes && archive.files.some((entry) => /(?:^|\/)comments[^/]*\.xml$/.test(entry.path))) await restoreEmptyCellNotes(workbook, normalized);
    return workbook;
  } catch (error) {
    if (error.code === "EQUIPMENT_SERVICE_IMPORT_INVALID") throw error;
    throw invalid("No se pudo leer el Excel. Use un archivo .xlsx válido y sin contraseña.");
  }
}

function detectHeader(cells) {
  // A populated numeric cell is source data, even when other cells happen to
  // spell Equipo/Cantidad. In particular, never promote a zero item to a header.
  if (cells.some((cell) => quantity(cell.value) !== null)) return null;
  const columns = {};
  const labels = {};
  const duplicates = [];
  for (const cell of cells) {
    labels[cell.column] = clean(cell.value);
    const name = field(cell.value);
    if (!name) continue;
    if (columns[name] !== undefined) duplicates.push(name);
    else columns[name] = cell.column;
  }
  return columns.description !== undefined && columns.quantity !== undefined ? { columns, labels, duplicates } : null;
}

function directive(cells, kind) {
  const aliases = ALIASES[kind];
  for (const cell of cells) {
    const value = String(cell.value ?? "").trim();
    const colon = value.indexOf(":");
    if (colon >= 0 && aliases.includes(key(value.slice(0, colon))) && clean(value.slice(colon + 1))) return clean(value.slice(colon + 1));
  }
  if (cells.length === 2 && aliases.includes(key(cells[0].value)) && clean(cells[1].value) && quantity(cells[1].value) === null) return clean(cells[1].value);
  return "";
}

// These are table captions/categories, not inventory names. Require the whole
// phrase: a unit such as «Equipo de limpieza modelo X» still needs a quantity.
// This rule applies only to service interpretation, never the shared event rows.
function plainServiceHeading(value) {
  const text = key(value);
  if (/^cuadros?(?: de)? (?:montaje|equipos?|servicios?)(?:\s*[-–—:#]?\s*\d+)?$/.test(text)) return "caption";
  if (/^equipos? (?:a llevar|requeridos?|necesarios?)(?:\s*[-–—:]\s*[^\r\n]+)?$/.test(text)) return "caption";
  if (/^(?:equipos?|material(?:es)?|elementos?) de (?:limpieza|proteccion(?: personal)?|seguridad(?: industrial)?|proteccion y seguridad(?: industrial)?)$/.test(text)) return "category";
  return "";
}

function serviceTitleCandidate(cells) {
  const visible = cells.filter((cell) => clean(cell.value) !== "");
  const declared = directive(visible, "service");
  if (declared) return { name: declared, cells: visible, declared: true };
  if (visible.length !== 1 || typeof visible[0].value !== "string") return null;
  const value = clean(visible[0].value), normalized = key(value);
  if (!value || quantity(value) !== null || field(value) || plainServiceHeading(value)
    || /^(?:audio|sonido|iluminacion|luces|estructuras?|efectos especiales|cables?|conexiones|consumibles|insumos|herramientas?|consolas?|microfonos?|energia|electricidad)$/.test(normalized)
    || /^(?:nota|notas|observacion|observaciones|comentario|comentarios|fecha|hora|cliente|ubicacion|lugar|evento|montaje|desmontaje|regreso)\s*:/i.test(normalized)) return null;
  return { name: value, cells: visible, declared: false };
}

function splitTitledExplicitTables(rows, { serviceLayouts = false } = {}) {
  for (const headerRow of rows) {
    if (headerRow.cells.some((cell) => quantity(cell.value) !== null)) continue;
    const primary = headerRow.cells.filter((cell) => ["description", "quantity"].includes(field(cell.value)));
    if (primary.length < 4 || primary.length % 2) continue;
    const pairs = [];
    for (let index = 0; index < primary.length; index += 2) {
      const pair = primary.slice(index, index + 2);
      if (new Set(pair.map((cell) => field(cell.value))).size !== 2) { pairs.length = 0; break; }
      pairs.push(pair);
    }
    if (pairs.length < 2) continue;
    const starts = pairs.map((pair) => Math.min(...pair.map((cell) => cell.column)));
    starts[0] = Math.min(...rows.flatMap((row) => row.cells.map((cell) => cell.column)));
    const titles = rows.filter((row) => row.order < headerRow.order).findLast((row) => {
      const names = pairs.map((pair, index) => row.cells.filter((cell) => cell.column >= starts[index]
        && cell.column <= Math.max(...pair.map((entry) => entry.column))));
      return names.every((cells) => cells.length === 1 && typeof cells[0].value === "string"
        && clean(cells[0].value) && quantity(cells[0].value) === null && !field(cells[0].value)
        && !/^(?:nota|notas|observacion|observaciones|comentario)\s*:/i.test(key(cells[0].value)))
        && (new Set(names.map((cells) => key(cells[0].value))).size === pairs.length
          || serviceLayouts && names.every((cells) => plainServiceHeading(cells[0].value) === "caption"));
    });
    if (!titles) continue;
    return starts.flatMap((column, index) => rows.flatMap((row) => {
      const cells = row.cells.filter((cell) => cell.column >= column && cell.column < (starts[index + 1] ?? Infinity));
      if (!cells.length) return [];
      return [{ ...row, cells, location: `${row.location} · cuadro ${index + 1}`,
        sourceGroupId: `${row.sourceGroupId}:block:${index + 1}`,
        ...(row.order === titles.order ? { inferredServiceTitle: directive(cells, "service") || clean(cells[0].value) } : {}) }];
    }));
  }
  return null;
}

function splitVerticalExcelTables(sourceRows, { serviceLayouts = false } = {}) {
  const grouped = new Map();
  for (const row of sourceRows) {
    if (!grouped.has(row.sourceGroupId)) grouped.set(row.sourceGroupId, []);
    grouped.get(row.sourceGroupId).push(row);
  }
  return [...grouped.values()].flatMap((rows) => {
    let segment = 1, dataSeen = false, hasTitle = false;
    const firstData = rows.findIndex((row) => row.cells.some((cell) => quantity(cell.value) !== null));
    const firstDeclared = rows.findIndex((row) => row.inferredServiceTitle
      || !row.cells.some((cell) => quantity(cell.value) !== null) && directive(row.cells, "service"));
    const preambleEnd = firstDeclared > 0 && (firstData < 0 || firstDeclared < firstData) ? firstDeclared : 0;
    const segmented = rows.map((row, index) => {
      const cells = row.cells;
      const numeric = cells.some((cell) => quantity(cell.value) !== null);
      const declared = !numeric && directive(cells, "service");
      const single = cells.length === 1 ? cells[0] : null;
      const next = rows[index + 1];
      const nextHeader = next && detectHeader(next.cells);
      const previous = rows[index - 1];
      const blankBefore = previous && cells[0].row > Math.max(...previous.cells.map((cell) => cell.row)) + 1;
      const plainTitle = !declared && !numeric && single && typeof single.value === "string"
        && clean(single.value) && !field(single.value) && !directive(row.cells, "category")
        && (!serviceLayouts || !plainServiceHeading(single.value))
        && !/^(?:nota|notas|observacion|observaciones|comentario)\s*:/i.test(key(single.value))
        && ((index === 0 && !dataSeen && !preambleEnd)
          || nextHeader && !nextHeader.duplicates.length && ((!dataSeen && !hasTitle) || dataSeen && blankBefore));
      const caption = serviceLayouts && single && plainServiceHeading(single.value) === "caption";
      const inferredTitle = row.inferredServiceTitle && (!serviceLayouts || !plainServiceHeading(row.inferredServiceTitle));
      if ((declared || plainTitle || inferredTitle || caption) && dataSeen) { segment += 1; dataSeen = false; hasTitle = false; }
      if (declared || plainTitle || inferredTitle) hasTitle = true;
      if (numeric) dataSeen = true;
      return { ...row, sourceGroupId: `${row.sourceGroupId}:table:${segment}`,
        ...(index < preambleEnd ? { inferredPreamble: true } : {}),
        ...(plainTitle ? { inferredServiceTitle: clean(single.value) } : {}) };
    });
    if (!serviceLayouts) return segmented;
    const blocks = new Map();
    for (const row of segmented) {
      if (!blocks.has(row.sourceGroupId)) blocks.set(row.sourceGroupId, []);
      blocks.get(row.sourceGroupId).push(row);
    }
    return [...blocks.values()].flatMap((block) => identifyServicePrefix(block));
  });
}

// A generic printed caption must never become the service identity or hide a
// real name between that caption and the equipment. Only the service importer
// uses these annotations; shared event reading keeps its original boundaries.
function identifyServicePrefix(block) {
  const firstItem = block.findIndex((row) => {
    const cells = row.columns || row.cells;
    return cells.some((cell) => quantity(cell.value) !== null)
      && cells.some((cell) => quantity(cell.value) === null && clean(cell.value) !== "");
  });
  const prefix = firstItem < 0 ? block : block.slice(0, firstItem);
  const candidates = prefix.flatMap((row) => {
    const candidate = serviceTitleCandidate(row.columns || row.cells);
    return candidate ? [{ row, ...candidate }] : [];
  });
  const declared = candidates.filter((candidate) => candidate.declared);
  const inferred = candidates.filter((candidate) => candidate.row.inferredServiceTitle
    && !plainServiceHeading(candidate.row.inferredServiceTitle));
  const chosen = declared.at(-1) || inferred[0] || candidates[0];
  if (!chosen) return block;
  const chosenIndex = block.indexOf(chosen.row);
  return block.map((row) => {
    if (!prefix.includes(row)) return row;
    const result = { ...row };
    if (row === chosen.row) { result.inferredServiceTitle = chosen.name; delete result.inferredPreamble; }
    else if (block.indexOf(row) < chosenIndex) { delete result.inferredServiceTitle; result.inferredPreamble = true; }
    else if (plainServiceHeading(result.inferredServiceTitle) === "caption") delete result.inferredServiceTitle;
    return result;
  });
}

function inferExcelLayouts(sourceRows, { serviceLayouts = false } = {}) {
  const sheets = new Map();
  for (const row of sourceRows) {
    if (!sheets.has(row.location)) sheets.set(row.location, []);
    sheets.get(row.location).push(row);
  }
  return [...sheets.values()].flatMap((rows) => {
    // Explicit columns always take precedence. Repeated or competing headers
    // remain unresolved rather than reinterpreting a quantity as another field.
    const declaredHeaders = rows.some((row) => detectHeader(row.cells));
    const explicitParallel = declaredHeaders ? splitTitledExplicitTables(rows, { serviceLayouts }) : null;
    if (explicitParallel) return splitVerticalExcelTables(explicitParallel, { serviceLayouts });
    const pairs = new Map();
    for (const row of rows) {
      const byColumn = new Map(row.cells.map((cell) => [cell.column, cell]));
      for (const cell of row.cells) {
        const description = byColumn.get(cell.column + 1);
        if (quantity(cell.value) === null || typeof description?.value !== "string" || !clean(description.value)) continue;
        if (!pairs.has(cell.column)) pairs.set(cell.column, []);
        pairs.get(cell.column).push(row);
      }
    }
    const isNote = (value) => /^(?:nota|notas|observacion|observaciones|comentario)\s*:/i.test(key(value));
    const starts = [...pairs].filter(([column, matched]) => matched.length >= 2
      || rows[0].cells.some((cell) => cell.column === column && typeof cell.value === "string"
        && clean(cell.value) && quantity(cell.value) === null && !field(cell.value) && !isNote(cell.value)))
      .map(([column]) => column).sort((a, b) => a - b);
    if (declaredHeaders && (starts.length < 2 || starts.some((column) => !rows.some((row) =>
      row.cells.some((cell) => cell.column === column && field(cell.value) === "quantity"))))) return splitVerticalExcelTables(rows, { serviceLayouts });
    if (starts.length !== pairs.size) return splitVerticalExcelTables(rows, { serviceLayouts });
    if (!starts.length || starts[0] !== Math.min(...rows.flatMap((row) => row.cells.map((cell) => cell.column)))) return splitVerticalExcelTables(rows, { serviceLayouts });
    let titles = starts.map((column) => rows.find((row) => row.order < pairs.get(column)[0].order
      && row.cells.some((cell) => cell.column === column && typeof cell.value === "string"
        && clean(cell.value) && quantity(cell.value) === null && !field(cell.value) && !isNote(cell.value))));
    if (serviceLayouts && starts.length > 1) {
      const sharedTitle = rows.filter((row) => starts.every((column) => row.order < pairs.get(column)[0].order)).findLast((row) => {
        const candidates = starts.map((column, index) => serviceTitleCandidate(row.cells.filter((cell) => cell.column >= column && cell.column < (starts[index + 1] ?? Infinity))));
        return candidates.every(Boolean) && new Set(candidates.map((candidate) => key(candidate.name))).size === starts.length;
      });
      if (sharedTitle) titles = starts.map(() => sharedTitle);
    }
    // Parallel blocks need a distinct, explicit title at the same source row.
    // Without that evidence they may be extra numeric/text columns of one table.
    if (starts.length > 1 && (starts.some((column, index) => index && column <= starts[index - 1] + 1)
      || titles.some((row) => !row || row.order !== titles[0].order || !serviceLayouts && row.order !== rows[0].order)
      || new Set(titles.map((row, index) => key(row?.cells.find((cell) => cell.column === starts[index])?.value))).size !== starts.length)) return splitVerticalExcelTables(rows, { serviceLayouts });
    return splitVerticalExcelTables(starts.flatMap((column, index) => {
      const end = starts[index + 1] ?? Infinity;
      const firstDataOrder = pairs.get(column)[0].order;
      return rows.flatMap((row) => {
        const cells = row.cells.filter((cell) => cell.column >= column && cell.column < end);
        if (!cells.length) return [];
        const single = cells.length === 1 ? cells[0] : null;
        const inferredHeading = Boolean(single && single.column === column && quantity(single.value) === null
          && !isNote(single.value) && !field(single.value)
          && (single.isHeading || /^[A-ZÁÉÍÓÚÑ\s/-]+$/.test(clean(single.value))
            || row.order === titles[index]?.order && row.order < firstDataOrder));
        return [{ ...row, cells, ...(starts.length > 1 ? { location: `${row.location} · cuadro ${index + 1}`,
          sourceGroupId: `${row.sourceGroupId}:block:${index + 1}` } : {}),
          inferredHeading, inferredTable: { inferred: true, columns: { quantity: column, description: column + 1 }, labels: {} } }];
      });
    }), { serviceLayouts });
  });
}

// PDF geometry is used only by service import. Event import consumes the
// unmodified source rows and retains its own event/metadata boundaries.
function inferPdfServiceLayouts(sourceRows, documentLines = []) {
  // Shared PDF reading aligns data to the most recent header, including across
  // pages. Titles preceding a changed layout need their literal x positions.
  const physical = new Map(documentLines.map((line) => [line.cells[0]?.ref, line.columns]));
  const physicalColumns = (row) => physical.get(row.cells[0]?.ref) || row.columns || row.cells;
  const pages = new Map(), pageLayouts = new Map();
  for (const row of sourceRows) {
    const page = row.cells[0]?.page;
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push(row);
  }
  const parallelLayout = (pageRows) => {
    for (const header of pageRows) {
      if (header.referenceOnly) continue;
      if ((header.columns || []).some((cell) => quantity(cell.value) !== null)) continue;
      const primary = (header.columns || []).filter((cell) => ["quantity", "description"].includes(field(cell.value)));
      if (primary.length < 4 || primary.length % 2) continue;
      const pairs = [];
      for (let index = 0; index < primary.length; index += 2) {
        const pair = primary.slice(index, index + 2);
        if (new Set(pair.map((cell) => field(cell.value))).size !== 2) { pairs.length = 0; break; }
        pairs.push(pair);
      }
      if (pairs.length < 2) continue;
      const starts = pairs.map((pair) => Math.min(...pair.map((cell) => cell.column)));
      const title = pageRows.filter((row) => !row.referenceOnly && row.order < header.order).findLast((row) => {
        const names = starts.map((start, index) => physicalColumns(row).filter((cell) => cell.column >= start && cell.column < (starts[index + 1] ?? Infinity)));
        return names.every((cells) => cells.length === 1 && clean(cells[0].value) && quantity(cells[0].value) === null
          && !field(cells[0].value) && !/^(?:nota|notas|observacion|observaciones|comentario)\s*:/i.test(key(cells[0].value)))
          && (new Set(names.map((cells) => key(cells[0].value))).size === pairs.length
            || names.every((cells) => plainServiceHeading(cells[0].value) === "caption"));
      });
      if (!title) continue;
      const names = starts.map((start, index) => physicalColumns(title).find((cell) => cell.column >= start && cell.column < (starts[index + 1] ?? Infinity))?.value);
      return { starts, titleOrder: title.order, signature: JSON.stringify([starts, names.map(key)]) };
    }
    return null;
  };
  const rows = [];
  let run = 0, previousLayout = null;
  for (const [page, pageRows] of pages) {
    const referencesOnly = pageRows.every((row) => row.referenceOnly);
    const originalLayout = referencesOnly ? pageLayouts.get(pageRows[0]?.duplicatePageOf) || previousLayout : null;
    const parallel = referencesOnly ? originalLayout?.parallel : parallelLayout(pageRows);
    let layout;
    if (originalLayout) layout = originalLayout;
    else if (parallel) {
      const continuation = previousLayout?.parallel?.signature === parallel.signature;
      layout = { run: continuation ? previousLayout.run : ++run, parallel };
    } else layout = { run: previousLayout && !previousLayout.parallel ? previousLayout.run : ++run, parallel: null };
    pageLayouts.set(page, layout);
    if (!referencesOnly) previousLayout = layout;
    if (!parallel) {
      rows.push(...pageRows.map((row) => ({ ...row, sourceGroupId: `pdf:vertical:${layout.run}` })));
      continue;
    }
    // A parallel page's anchors must never partition a different page's
    // full-width table. Only an identical titled layout can continue its blocks.
    rows.push(...parallel.starts.flatMap((start, index) => pageRows.flatMap((row) => {
      const left = index ? start : -Infinity, right = parallel.starts[index + 1] ?? Infinity;
      const cells = row.cells.filter((cell) => cell.x >= left && cell.x < right);
      if (!cells.length) return [];
      const refs = new Set(cells.map((cell) => cell.ref));
      const columns = (row.order === parallel.titleOrder ? physicalColumns(row) : row.columns || []).filter((cell) => (cell.refs || [cell.ref]).some((ref) => refs.has(ref)));
      return [{ ...row, cells, columns, sourceGroupId: `pdf:parallel:${layout.run}:block:${index + 1}`,
        ...(row.order === parallel.titleOrder && !row.referenceOnly ? { inferredServiceTitle: directive(columns, "service") || clean(columns[0]?.value) } : {}) }];
    })));
  }
  const groups = new Map();
  for (const row of rows) {
    const id = row.sourceGroupId || row.location;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return [...groups].flatMap(([groupId, group]) => {
    const following = new Array(group.length);
    let upcoming = null;
    for (let index = group.length - 1; index >= 0; index--) {
      following[index] = upcoming;
      if (!group[index].referenceOnly) upcoming = group[index];
    }
    let segment = 1, dataSeen = false, titleName = "", previous = null, lastDataPage = null;
    const segmented = group.map((row, index) => {
      if (row.referenceOnly) return { ...row, sourceGroupId: `${groupId}:table:${segment}` };
      const cells = row.columns || row.cells;
      const numeric = cells.some((cell) => quantity(cell.value) !== null);
      const declared = !numeric && directive(cells, "service");
      const next = following[index];
      const single = cells.length === 1 ? cells[0] : null;
      const nextHeader = next && detectHeader(next.columns || next.cells);
      const samePage = previous?.cells[0]?.page === row.cells[0]?.page;
      const gap = samePage ? previous.cells[0].y - row.cells[0].y : Infinity;
      const previousCells = previous && (previous.columns || previous.cells);
      const previousCaption = previousCells?.length === 1 && plainServiceHeading(previousCells[0].value) === "caption";
      previous = row;
      const plain = !declared && !numeric && single && clean(single.value) && !field(single.value) && !directive(cells, "category")
        && !plainServiceHeading(single.value)
        && !/^(?:nota|notas|observacion|observaciones|comentario)\s*:/i.test(key(single.value))
        && nextHeader && !nextHeader.duplicates.length
        && (!dataSeen && !titleName || dataSeen && gap >= 30 || previousCaption);
      const name = declared || row.inferredServiceTitle || (plain ? clean(single.value) : "");
      const caption = single && plainServiceHeading(single.value) === "caption";
      // A repeated page title is continuation, not another service demand.
      const sameDataPage = lastDataPage === row.cells[0]?.page;
      const startsTable = (name || caption) && dataSeen && (declared || sameDataPage || name && key(name) !== key(titleName));
      if (startsTable) { segment++; dataSeen = false; }
      if (name) titleName = name;
      if (numeric) { dataSeen = true; lastDataPage = row.cells[0]?.page; }
      return { ...row, sourceGroupId: `${groupId}:table:${segment}`,
        ...(plain ? { inferredServiceTitle: clean(single.value) } : {}) };
    });
    const blocks = new Map();
    for (const row of segmented) {
      if (!blocks.has(row.sourceGroupId)) blocks.set(row.sourceGroupId, []);
      blocks.get(row.sourceGroupId).push(row);
    }
    return [...blocks.values()].flatMap((block) => identifyServicePrefix(block));
  });
}

function buildServices(sourceRows, warnings, blockers, { preserveExcelDescriptions = false } = {}) {
  const services = [];
  const servicesByName = new Map();
  let service = null;
  let section = null;
  let category = "Equipo";
  let table = null;
  let pending = [];
  let location = "";
  let sourceGroupId = "";
  let sourceSheet = "";
  let inferredName = "";

  const ensureService = (name) => {
    const normalized = `${sourceGroupId}\u0000${key(name)}`;
    let current = servicesByName.get(normalized);
    if (!current) {
      current = { name: clean(name) || "Servicio importado", sourceName: clean(name) || "Servicio importado",
        ...(sourceSheet ? { sourceSheet } : {}), mainSections: [], sourceRefs: [] };
      servicesByName.set(normalized, current);
      services.push(current);
    }
    if (service !== current) { service = current; section = null; category = "Equipo"; }
    return current;
  };
  const ensureSection = (title = category, force = false) => {
    if (!service) ensureService(inferredName || location || "Servicio importado");
    if (!section || section.title !== title || force) {
      section = { title: title || "Equipo", items: [], notes: [], rows: [] };
      service.mainSections.push(section);
    }
    return section;
  };
  const append = (sourceRow, type, description, count = null, extra = {}) => {
    const target = ensureSection();
    // Excel strings are source data. Normalize only while recognizing fields;
    // the rendered item and its ledger keep leading/trailing/repeated spaces.
    const itemDescription = type === "item" && preserveExcelDescriptions ? String(description ?? "") : clean(description);
    const row = { type, quantity: count, description: itemDescription, sourceRefs: sourceRow.cells.map((cell) => cell.ref),
      cells: clone(sourceRow.cells), sourceOrder: sourceRow.order, sourceLocation: sourceRow.sourceLocation,
      sectionTitle: target.title, ...(type === "reference" ? { referenceOnly: true } : {}), ...extra };
    if (type === "item") {
      row.itemIndex = target.items.length;
      target.items.push([count, itemDescription]);
    } else {
      row.displayGroups = extra.displayGroups || (sourceRow.columns || sourceRow.cells).map((cell) => cell.refs || [cell.ref]);
      if (type !== "reference") target.notes.push(clean(description));
    }
    target.rows.push(row);
    service.sourceRefs.push(...row.sourceRefs);
    return row;
  };
  const flushPending = () => {
    for (const row of pending) append(row, row.kind || "note", row.cells.map((cell) => String(cell.value ?? "")).join(" | "), null, { displayGroups: row.cells.map((cell) => [cell.ref]) });
    pending = [];
  };

  for (const sourceRow of sourceRows) {
    if ((sourceRow.sourceGroupId || sourceRow.location) !== sourceGroupId) {
      if (pending.length) { ensureService(inferredName || location); flushPending(); }
      location = sourceRow.location;
      sourceGroupId = sourceRow.sourceGroupId || location;
      sourceSheet = sourceRow.cells.find((cell) => cell.sheet)?.sheet || "";
      service = null; section = null; table = null; category = "Equipo"; inferredName = "";
    }
    if (sourceRow.inferredTable && (!table || table.inferred)) table = sourceRow.inferredTable;
    if (sourceRow.referenceOnly) {
      const reference = { ...sourceRow, kind: "reference" };
      if (!service) pending.push(reference);
      else append(reference, "reference", reference.cells.map((cell) => String(cell.value ?? "")).join(" | "), null, { referenceOnly: true });
      continue;
    }
    const cells = sourceRow.columns || sourceRow.cells;
    const values = new Map(cells.map((cell) => [cell.column, cell.value]));
    const rawCount = table ? values.get(table.columns.quantity) : undefined;
    const hasCount = rawCount !== undefined && clean(rawCount) !== "" && !sourceRow.inferredHeading && !sourceRow.inferredServiceTitle;
    const header = !hasCount || field(rawCount) ? detectHeader(cells) : null;
    if (header) {
      table = header;
      if (header.duplicates.length) blockers.push(`${sourceRow.sourceLocation}: hay columnas ambiguas repetidas (${header.duplicates.join(", ")}). Separe los cuadros en hojas o bloques distintos.`);
      if (!service) pending.push({ ...sourceRow, kind: "header" });
      else {
        if (section?.items.length) ensureSection(category, true);
        append(sourceRow, "header", cells.map((cell) => String(cell.value ?? "")).join(" | "));
      }
      continue;
    }
    if (sourceRow.inferredPreamble) { pending.push(sourceRow); continue; }
    if (table?.inferred && field(rawCount) === "quantity" && clean(values.get(table.columns.description))) {
      category = clean(values.get(table.columns.description));
      if (!service) ensureService(inferredName || location);
      flushPending();
      ensureSection(category);
      append(sourceRow, "header", cells.map((cell) => String(cell.value ?? "")).join(" | "), null, { headingKind: "category" });
      continue;
    }
    const directiveAllowed = !cells.some((cell) => quantity(cell.value) !== null);
    const serviceName = directiveAllowed ? directive(cells, "service") || sourceRow.inferredServiceTitle : "";
    if (serviceName) {
      ensureService(serviceName);
      if (!service.nameSourceRefs) service.nameSourceRefs = sourceRow.cells.map((cell) => cell.ref);
      flushPending();
      append(sourceRow, "heading", cells.map((cell) => String(cell.value ?? "")).join(" | "), null, { headingKind: "service" });
      continue;
    }
    const declaredService = table && clean(values.get(table.columns.service));
    if (declaredService) { ensureService(declaredService); flushPending(); }
    const categoryDirective = directiveAllowed ? directive(cells, "category") : "";
    const declaredCategory = categoryDirective || (table && clean(values.get(table.columns.category)));
    if (declaredCategory) {
      category = declaredCategory;
      if (service) ensureSection(category);
    }
    if (categoryDirective) {
      if (!service) ensureService(inferredName || location);
      flushPending();
      append(sourceRow, "heading", cells.map((cell) => String(cell.value ?? "")).join(" | "), null, { headingKind: "category" });
      continue;
    }
    // A plain mixed-case heading can occupy either of the two table columns,
    // including the quantity column. Blank cells carrying comments still belong
    // to this row and are retained in its source ledger.
    const visibleCells = cells.filter((cell) => clean(cell.value) !== "");
    const plainTitle = visibleCells.length === 1 && typeof visibleCells[0].value === "string"
      && !visibleCells[0].rawValue?.formula && !visibleCells[0].rawValue?.sharedFormula
      && (!table || [table.columns.quantity, table.columns.description].includes(visibleCells[0].column))
      ? plainServiceHeading(visibleCells[0].value) : "";
    if (plainTitle) {
      if (!service) ensureService(inferredName || location);
      flushPending();
      if (plainTitle === "category") { category = clean(visibleCells[0].value); ensureSection(category); }
      append(sourceRow, "heading", visibleCells[0].value, null,
        { headingKind: plainTitle === "category" ? "category" : "source",
          displayGroups: [sourceRow.cells.map((cell) => cell.ref)] });
      continue;
    }
    const count = quantity(rawCount);
    const rawDescription = table ? values.get(table.columns.description) : "";
    const description = preserveExcelDescriptions ? String(rawDescription ?? "") : clean(rawDescription);
    const hasDescription = clean(description) !== "";
    const noteOnly = table && cells.every((cell) => [table.columns.notes, table.columns.service, table.columns.category].includes(cell.column));
    const noteLabel = /^(?:nota|notas|observacion|observaciones|comentario)\s*:/i.test(key(description || cells.map((cell) => clean(cell.value)).join(" ")));
    const pageFooter = !hasCount && /^(?:pagina|page)\s+\d+\s+(?:de|of)\s+\d+$/.test(key(description || cells.map((cell) => clean(cell.value)).join(" ")));
    const single = cells.length === 1 ? cells[0] : null;
    const heading = single && !hasCount && (single.isHeading || sourceRow.inferredHeading || /^[A-ZÁÉÍÓÚÑ\s/-]+$/.test(clean(single.value))) && !noteLabel;
    if (heading) {
      const sourceHeading = (!table || table.inferred) && !service && !inferredName;
      if (sourceHeading) inferredName = clean(single.value);
      else category = clean(single.value);
      if (!service) ensureService(inferredName || location);
      flushPending();
      ensureSection(category);
      append(sourceRow, "heading", single.value, null, { headingKind: sourceHeading ? "source" : "category" });
      continue;
    }
    if (!service && !table) {
      pending.push(sourceRow);
      continue;
    }
    if (!service) ensureService(inferredName || location);
    flushPending();
    if (table && hasDescription && count !== null) {
      const extras = cells.filter((cell) => ![table.columns.description, table.columns.quantity, table.columns.service, table.columns.category].includes(cell.column));
      const notes = extras.map((cell) => `${table.labels[cell.column] || `Columna ${cell.column}`}: ${String(cell.value ?? "")}`);
      const refsFor = (column) => cells.filter((cell) => cell.column === column).flatMap((cell) => cell.refs || [cell.ref]).filter(Boolean);
      append(sourceRow, "item", description, count, { notes, quantityRefs: refsFor(table.columns.quantity), descriptionRefs: refsFor(table.columns.description) });
      if (notes.length) section.notes.push(...notes);
    } else if (noteOnly || noteLabel || pageFooter || (!hasCount && !hasDescription)) {
      append(sourceRow, "note", cells.map((cell) => String(cell.value ?? "")).join(" | "));
    } else {
      append(sourceRow, "unresolved", cells.map((cell) => String(cell.value ?? "")).join(" | "));
      blockers.push(`${sourceRow.sourceLocation}: no se puede identificar descripción y cantidad sin inventar información; revise «${cells.map((cell) => String(cell.value ?? "")).join(" | ")}».`);
    }
  }
  if (pending.length) { ensureService(inferredName || location || "Servicio importado"); flushPending(); }
  for (const current of services) {
    if (!current.mainSections.some((entry) => entry.items.length)) blockers.push(`Servicio «${current.name}»: no se identificaron filas de equipo con cantidades explícitas. Incluya encabezados Descripción y Cantidad.`);
  }
  if (blockers.length) warnings.push(...blockers);
  return services;
}

function assignServiceIdentities(services, warnings) {
  const perSheet = new Map();
  for (const service of services) {
    if (service.sourceSheet) perSheet.set(service.sourceSheet, (perSheet.get(service.sourceSheet) || 0) + 1);
  }
  for (const [index, service] of services.entries()) {
    const originalRows = service.mainSections.flatMap((section) => section.rows || []);
    const caption = originalRows.flatMap((row) => row.cells || []).find((cell) => plainServiceHeading(cell.value) === "caption");
    if (caption) service.sourceCaption = clean(caption.value);
    const generic = plainServiceHeading(service.name) === "caption"
      || !service.nameSourceRefs && caption
      || !service.sourceSheet && /^(?:pagina|página|servicio importado)(?:\s+\d+)?$/i.test(service.name);
    if (!generic) continue;
    const sheetName = clean(service.sourceSheet);
    const realSheetName = sheetName && perSheet.get(sheetName) === 1 && !plainServiceHeading(sheetName)
      && !/^(?:hoja|sheet)\s*\d*$/i.test(sheetName);
    if (realSheetName) {
      service.name = sheetName;
      service.sourceName = sheetName;
      service.nameSource = "worksheet";
      delete service.nameSourceRefs;
      continue;
    }
    service.name = `${sheetName || "Documento"} · cuadro ${service.sourceTableIndex || index + 1}`;
    service.nameNeedsReview = true;
    service.nameReviewReason = "El cuadro solo tiene un encabezado genérico; escriba su nombre real antes de usarlo o guardarlo.";
    warnings.push(`${service.name}: ${service.nameReviewReason}`);
  }
}

async function readExcel(buffer, { preserveCellNotes = false, selectedSheets, excludeInventorySheets = false, serviceLayouts = false } = {}) {
  const workbook = await loadWorkbook(buffer, { preserveCellNotes });
  const worksheets = workbook.worksheets.map((sheet) => sheet.name);
  if (selectedSheets !== undefined && (!Array.isArray(selectedSheets) || !selectedSheets.length
    || selectedSheets.length > 100 || selectedSheets.some((name) => typeof name !== "string" || !worksheets.includes(name))
    || new Set(selectedSheets).size !== selectedSheets.length)) {
    throw invalid("Seleccione al menos una hoja existente del archivo, sin nombres repetidos.");
  }
  const selected = worksheets.filter((name) => selectedSheets !== undefined
    ? selectedSheets.includes(name) : !excludeInventorySheets || key(name) !== "inventario");
  const excludedSheets = worksheets.filter((name) => !selected.includes(name));
  if (!selected.length) throw invalid("Este archivo solo contiene inventario. Importe el inventario en Contabilidad de Equipo o elija un archivo con cuadros de servicios.");
  const sourceCells = [];
  const sourceRows = [];
  const blockers = [];
  let rowCount = 0, scannedCells = 0;
  for (const sheet of workbook.worksheets) {
    if (!selected.includes(sheet.name)) continue;
    sheet.eachRow({ includeEmpty: preserveCellNotes }, (row, rowNumber) => {
      if (++rowCount > LIMITS.rows) throw invalid("El Excel supera el límite de 10,000 filas.");
      const cells = [];
      row.eachCell({ includeEmpty: preserveCellNotes }, (cell, column) => {
        if (preserveCellNotes && ++scannedCells > 1000000) throw invalid("El Excel contiene un rango disperso demasiado grande para revisar sus notas. Divida el libro en archivos más pequeños.");
        if (cell.isMerged && cell.master.address !== cell.address) return;
        const value = displayedCell(cell);
        if ((value === null || value === undefined || value === "") && !cell.value?.formula && !cell.value?.sharedFormula && !(preserveCellNotes && cell.note)) return;
        if (sourceCells.length >= LIMITS.cells) throw invalid("El Excel supera el límite de 100,000 celdas con información.");
        const rawValue = clone(cell.value);
        if (rawValue && typeof rawValue === "object" && ("formula" in rawValue || "sharedFormula" in rawValue) && cell.result !== undefined) rawValue.result = clone(cell.result);
        const entry = { ref: `xlsx:${sheet.id}:${cell.address}`, sheet: sheet.name, row: rowNumber, column,
          address: cell.address, value, rawValue, isHeading: cell.isMerged || cell.font?.bold === true,
          sourceOrder: sourceRows.length, ...(preserveCellNotes && cell.note ? { note: clone(cell.note) } : {}),
          ...(preserveCellNotes && cell.numFmt ? { numberFormat: cell.numFmt } : {}) };
        if ((cell.value?.formula || cell.value?.sharedFormula) && cell.result === undefined) blockers.push(`Hoja «${sheet.name}», celda ${cell.address}: la fórmula no tiene resultado guardado; calcule y guarde el Excel antes de importar.`);
        sourceCells.push(entry);
        cells.push(entry);
      });
      if (cells.length) sourceRows.push({ location: sheet.name, sourceGroupId: `xlsx:${sheet.id}`, cells, order: sourceRows.length,
        sourceLocation: `Hoja «${sheet.name}», fila ${rowNumber}` });
    });
  }
  const inferredRows = inferExcelLayouts(sourceRows, { serviceLayouts });
  if (inferredRows.length > LIMITS.rows) throw invalid("El Excel supera el límite de 10,000 filas de cuadros.");
  return { sourceCells, sourceRows: inferredRows, documentLines: [], blockers,
    worksheets, selectedSheets: selected, excludedSheets };
}

function pdfLines(items, pageNumber, prefix = 'pdf', fontMetadata = {}) {
  const pieces = items.map((item, index) => ({ ref: `${prefix}:${pageNumber}:${index + 1}`, page: pageNumber,
    value: item.str, x: item.transform?.[4] || 0, y: item.transform?.[5] || 0, width: item.width || 0,
    height: Math.abs(item.height || item.transform?.[3] || 10),...(item.fontName?{fontName:item.fontName,...fontMetadata[item.fontName]}:{}),...(item.ocrConfidence!==undefined?{ocrConfidence:item.ocrConfidence}:{}),
    ...(typeof item.ocrLineId==='string'&&item.ocrLineId?{ocrLineId:item.ocrLineId}:{}),...(item.ocrPosition?{ocrPosition:clone(item.ocrPosition)}:{}) })).filter((item) => clean(item.value));
  pieces.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [],ocrLines=new Map();
  for (const piece of pieces) {
    let line;
    if(piece.ocrLineId){
      line=ocrLines.get(piece.ocrLineId);
      if(!line){line={y:piece.y,cells:[],ocrLineId:piece.ocrLineId};ocrLines.set(piece.ocrLineId,line);lines.push(line);}
    }else{
      line = lines.at(-1);
      if (!line || line.ocrLineId || Math.abs(line.y - piece.y) > Math.max(2, Math.min(4, piece.height * 0.25))) {
        line = { y: piece.y, cells: [] }; lines.push(line);
      }
    }
    line.cells.push(piece);
  }
  lines.sort((a,b)=>b.y-a.y);
  return lines.map((line, index) => {
    const columns = [],positions=new Map();
    const cells = line.cells.sort((a, b) => a.x - b.x).map((cell) => ({ ...cell, row: index + 1, column: cell.x }));
    for (const cell of cells) {
      const position=JSON.stringify([cell.value,cell.x,cell.y,cell.width,cell.height]);
      if(positions.has(position)){cell.duplicateOf=positions.get(position);continue;}
      positions.set(position,cell.ref);
      const previous = columns.at(-1);
      if (previous && cell.x - previous.endX < Math.max(10, cell.height)) {
        previous.value = clean(`${previous.value} ${cell.value}`);
        previous.endX = Math.max(previous.endX, cell.x + cell.width);
        previous.refs.push(cell.ref);
        previous.isHeading=previous.isHeading===true&&cell.isHeading===true;
      } else columns.push({ column: cell.x, value: cell.value, endX: cell.x + cell.width, refs: [cell.ref],...(cell.isHeading?{isHeading:true}:{}) });
    }
    return { ref: `pdf-line:${pageNumber}:${index + 1}`, page: pageNumber, line: index + 1, y: line.y,
      cells, columns, text: cells.map((cell) => cell.value).join(" ") };
  });
}

function hasLargePdfImage(operators, ops, pageArea) {
  let matrix = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const imageOps = new Set([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject]);
  for (let index = 0; index < operators.fnArray.length; index += 1) {
    const operation = operators.fnArray[index];
    const args = operators.argsArray[index];
    if (operation === ops.save) stack.push([...matrix]);
    else if (operation === ops.restore) matrix = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (operation === ops.transform && args?.length >= 6) {
      const [a, b, c, d, e, f] = matrix;
      const [aa, bb, cc, dd, ee, ff] = args;
      matrix = [a * aa + c * bb, b * aa + d * bb, a * cc + c * dd, b * cc + d * dd,
        a * ee + c * ff + e, b * ee + d * ff + f];
    } else if (imageOps.has(operation) && Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) >= pageArea * 0.2) return true;
    else if (operation === ops.paintImageXObjectRepeat && Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) * Math.abs(args?.[1] * args?.[2]) >= pageArea * 0.2) return true;
  }
  return false;
}

function pdfImageRectangles(operators, ops) {
  let matrix = [1, 0, 0, 1, 0, 0];
  const stack = [], rectangles = [];
  const multiply = (first, second) => {
    const [a, b, c, d, e, f] = first, [aa, bb, cc, dd, ee, ff] = second;
    return [a * aa + c * bb, b * aa + d * bb, a * cc + c * dd, b * cc + d * dd,
      a * ee + c * ff + e, b * ee + d * ff + f];
  };
  const append = (transform) => {
    const [a, b, c, d, e, f] = transform;
    const xs = [e, e + a, e + c, e + a + c], ys = [f, f + b, f + d, f + b + d];
    rectangles.push({ left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys) });
  };
  for (let index = 0; index < operators.fnArray.length; index++) {
    const operation = operators.fnArray[index], args = operators.argsArray[index];
    if (operation === ops.save) stack.push([...matrix]);
    else if (operation === ops.restore) matrix = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (operation === ops.transform && args?.length >= 6) matrix = multiply(matrix, args);
    else if ([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject].includes(operation)) append(matrix);
    else if (operation === ops.paintImageXObjectRepeat) {
      const positions = args?.[3] || [];
      for (let offset = 0; offset + 1 < positions.length; offset += 2) {
        append(multiply(matrix, [args[1], 0, 0, args[2], positions[offset], positions[offset + 1]]));
      }
    }
  }
  return rectangles;
}

function hasPdfTableImage(operators, ops, headers) {
  if (!headers.length) return false;
  const rectangles = pdfImageRectangles(operators, ops);
  for (const { table, y, bottom = -Infinity } of headers) {
    const anchors = [Number(table.columns.quantity), Number(table.columns.description)].sort((a, b) => a - b);
    if (!anchors.every(Number.isFinite)) continue;
    const clusters = [];
    for (const rectangle of rectangles.filter((rect) => rect.bottom < y && rect.top > bottom
      && rect.right >= anchors[0] - 14 && rect.left <= anchors[1] + 14)) {
      const cluster = { ...rectangle };
      for (let index = 0; index < clusters.length;) {
        const other = clusters[index];
        if (Math.min(cluster.top, other.top) > Math.max(cluster.bottom, other.bottom)
          && cluster.left <= other.right + 14 && other.left <= cluster.right + 14) {
          cluster.left = Math.min(cluster.left, other.left); cluster.right = Math.max(cluster.right, other.right);
          cluster.bottom = Math.min(cluster.bottom, other.bottom); cluster.top = Math.max(cluster.top, other.top);
          clusters.splice(index, 1); index = 0;
        } else index++;
      }
      clusters.push(cluster);
    }
    if (clusters.some((rect) => rect.left <= anchors[0] + 14 && rect.right >= anchors[1] - 14)) return true;
  }
  return false;
}

async function readPdf(buffer, {enableOcr = false, ocrPage} = {}) {
  let task;
  try {
    const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    task = getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, disableFontFace: true, useSystemFonts: true });
    const document = await task.promise;
    if (document.numPages > LIMITS.pages) throw invalid("El PDF supera el límite de 100 páginas.");
    const documentLines = [];
    const sourceCells = [];
    const sourceRows = [];
    const blockers = [];
    const duplicatePages = [], pageSignatures = new Map(), ocrPages = [];
    const startedAt=Date.now();
    let headers = null;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      if (content.items.length > LIMITS.pageTextItems) throw invalid(`La página ${pageNumber} supera el límite de texto permitido.`);
      const operators = await page.getOperatorList();
      const fontMetadata={};
      for(const fontName of Object.keys(content.styles || {})){
        const style=content.styles[fontName];let font;
        // The operator list resolves the exact font descriptors in this pinned
        // PDF.js version. Missing descriptors remain unknown, never guessed
        // from equipment words or a catalog.
        try{font=page.commonObjs?.get(fontName);}catch(_){/* Keep unknown typography as ordinary source text. */}
        const weight=Number(font?.cssFontInfo?.fontWeight),bold=font?.bold===true||font?.black===true||Number.isFinite(weight)&&weight>=600;
        fontMetadata[fontName]={fontFamily:style.fontFamily,fontBold:bold,fontItalic:font?.italic===true,...(bold?{isHeading:true}:{})};
      }
      let lines = pdfLines(content.items.filter((item) => typeof item.str === "string"), pageNumber,'pdf',fontMetadata);
      const viewport = page.getViewport({ scale: 1 });
      const pageHeaders = lines.flatMap((line) => {
        const table = detectHeader(line.columns);
        return table ? [{ table, y: line.y }] : [];
      });
      const imageTableContexts = pageHeaders.map((entry, index) => ({ ...entry, bottom: pageHeaders[index + 1]?.y ?? -Infinity }));
      if (headers) imageTableContexts.unshift({ table: headers, y: Infinity, bottom: pageHeaders[0]?.y ?? -Infinity });
      const needsOcr=hasLargePdfImage(operators, OPS, viewport.width * viewport.height)||hasPdfTableImage(operators, OPS, imageTableContexts)||!lines.length&&operators.fnArray.length>0;
      if(enableOcr&&needsOcr){
        if(Date.now()-startedAt>90000)throw invalid('La lectura del escaneo excedió el tiempo de seguridad. Divida el PDF o use el Excel original.');
        const recognized=await (ocrPage || require('./equipment-pdf-ocr.cjs').readPage)(buffer,{pageNumber,pageHeight:viewport.height,pageWidth:viewport.width,timeoutMs:Math.max(1,Math.min(20000,Math.floor((90000-(Date.now()-startedAt))/2)))});
        const references=lines.map(line=>({...line,referenceOnly:true}));
        lines=[...references,...pdfLines(recognized.items,pageNumber,'ocr')];
        ocrPages.push({page:pageNumber,minimumConfidence:recognized.minimumConfidence,uncertain:recognized.uncertain||[],requiresReview:true});
        if(recognized.uncertain?.length)blockers.push(`Página ${pageNumber}: el OCR encontró ${recognized.uncertain.length} fragmentos poco legibles. Corrija el escaneo o use el Excel original; no se permite aceptar cantidades inciertas.`);
      } else if (hasLargePdfImage(operators, OPS, viewport.width * viewport.height)) {
        blockers.push(`Página ${pageNumber}: contiene una imagen grande cuyo contenido no puede compararse celda por celda. Si es un cuadro escaneado, use el Excel original o un PDF con toda la tabla como texto seleccionable.`);
      } else if (hasPdfTableImage(operators, OPS, imageTableContexts)) {
        blockers.push(`Página ${pageNumber}: contiene una imagen o mosaico en las columnas del cuadro cuyo contenido no es texto seleccionable. Use el Excel original o un PDF con toda la tabla como texto seleccionable.`);
      }
      if (!lines.length) {
        const paintOps = new Set([OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke,
          OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke, OPS.shadingFill].filter(Number.isFinite));
        if (operators.fnArray.some((op) => [OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat].includes(op))) {
          blockers.push(`Página ${pageNumber}: contiene imágenes sin texto seleccionable. No se puede verificar todo su contenido; use el Excel original o un PDF digital.`);
        } else if (operators.fnArray.some((op, index) => paintOps.has(op)
          || op === OPS.constructPath && paintOps.has(operators.argsArray[index]?.[0]))) {
          blockers.push(`Página ${pageNumber}: contiene contenido dibujado sin texto seleccionable. No se puede verificar todo su contenido; use el Excel original o un PDF digital.`);
        }
      }
      // Exact page operators AND selectable text at the same coordinates prove
      // a repeated rendered page, not merely an equal equipment description.
      const pageSignature=crypto.createHash('sha256').update(JSON.stringify({width:viewport.width,height:viewport.height,text:content.items.filter(item=>typeof item.str==='string').map(item=>[item.str,item.transform,item.width,item.height]),operators:[operators.fnArray,operators.argsArray]})).digest('hex');
      if(!ocrPages.some(entry=>entry.page===pageNumber)&&lines.length){
        if(pageSignatures.has(pageSignature))duplicatePages.push({page:pageNumber,duplicateOf:pageSignatures.get(pageSignature),signature:pageSignature});
        else pageSignatures.set(pageSignature,pageNumber);
      }
      for (const line of lines) {
        if (sourceRows.length >= LIMITS.rows || sourceCells.length + line.cells.length > LIMITS.cells) throw invalid("El PDF supera el límite de 10,000 filas o 100,000 fragmentos de texto.");
        const header = line.referenceOnly?null:detectHeader(line.columns);
        if (header) headers = header;
        let columns = line.columns;
        if (!line.referenceOnly && !header && headers) {
          const anchors = Object.keys(headers.labels).map(Number).sort((a, b) => a - b);
          const values = new Map();
          columns = columns.map((cell) => {
            let column = anchors[0];
            for (const anchor of anchors) if (cell.column >= anchor - 14) column = anchor;
            return { ...cell, column };
          });
          for (const cell of columns) {
            const previous = values.get(cell.column) || { value: "", refs: [] };
            values.set(cell.column, { value: clean(`${previous.value} ${cell.value}`), refs: [...previous.refs, ...cell.refs],isHeading:previous.value?previous.isHeading===true&&cell.isHeading===true:cell.isHeading===true });
          }
          columns = [...values].map(([column, value]) => ({ column, ...value }));
        }
        line.cells.forEach((cell) => { cell.sourceOrder = sourceRows.length; });
        sourceCells.push(...line.cells);
        documentLines.push(line);
        sourceRows.push({ location: "PDF importado", cells: line.cells, columns, order: sourceRows.length,...(line.referenceOnly?{referenceOnly:true}:{}),
          sourceLocation: `Página ${pageNumber}, fila ${line.line}` });
      }
      page.cleanup();
    }
    if (!sourceCells.length) throw invalid("El PDF no contiene texto seleccionable. Parece escaneado; use un PDF digital o el archivo Excel original.");
    return { sourceCells, sourceRows, documentLines, blockers,duplicatePages,ocrPages };
  } catch (error) {
    if (error.code === "EQUIPMENT_SERVICE_IMPORT_INVALID") throw error;
    if (error.name === "PasswordException") throw invalid("El PDF está protegido con contraseña. Use una copia sin contraseña.");
    throw invalid("No se pudo leer el PDF. Use un PDF digital válido y sin contraseña.");
  } finally {
    if (task) await task.destroy().catch(() => {});
  }
}

function verifyServiceImport(preview) {
  const source = Array.isArray(preview?.sourceCells) ? preview.sourceCells : [];
  const expected = new Map(source.map((cell) => [cell.ref, cell]));
  const originalPositions = new Map(source.map((cell, index) => [cell.ref, index]));
  const represented = new Map();
  const mismatchedRefs = [];
  const duplicateRefs = [];
  const sheetTableCounts = new Map();
  const blockers = [...(Array.isArray(preview?.blockers) ? preview.blockers : [])];
  if (expected.size !== source.length) blockers.push("La fuente contiene referencias de celda repetidas.");
  for (const service of preview?.services || []) {
    let previousRowOrder = -1;
    const serviceRefs = [];
    for (const section of service?.mainSections || []) {
      const itemRows = [];
      const generatedNotes = [];
      for (const row of section?.rows || []) {
        if (!Number.isInteger(row.sourceOrder) || row.sourceOrder <= previousRowOrder) blockers.push(`${row.sourceLocation || "Fila"}: cambió el orden original de las filas.`);
        previousRowOrder = row.sourceOrder;
        let previousCellPosition = -1;
        if (row.type === "unresolved") blockers.push(`${row.sourceLocation || "Fila"}: información sin resolver.`);
        if (row.type === "item") itemRows.push(row);
        generatedNotes.push(...(row.type === "reference" ? [] : row.type === "item" ? row.notes || [] : [row.description]));
        if (row.sectionTitle !== section.title) blockers.push(`${row.sourceLocation || "Fila"}: cambió la categoría de la fuente.`);
        for (const cell of row.cells || []) {
          if (represented.has(cell.ref)) duplicateRefs.push(cell.ref);
          represented.set(cell.ref, cell);
          if (!expected.has(cell.ref) || JSON.stringify(cell) !== JSON.stringify(expected.get(cell.ref))) mismatchedRefs.push(cell.ref);
          if (cell.sourceOrder !== row.sourceOrder) mismatchedRefs.push(cell.ref);
          const originalPosition = originalPositions.get(cell.ref);
          if (originalPosition <= previousCellPosition) mismatchedRefs.push(cell.ref);
          previousCellPosition = originalPosition;
        }
        serviceRefs.push(...(row.sourceRefs || []));
        if (JSON.stringify(row.sourceRefs || []) !== JSON.stringify((row.cells || []).map((cell) => cell.ref))) mismatchedRefs.push(...(row.sourceRefs || []));
        if (row.type === "item") {
          const valueFor = (refs) => (refs || []).map((ref) => expected.get(ref)?.value ?? "").join(" ");
          const descriptionFromSource = valueFor(row.descriptionRefs);
          const expectedDescription = preview?.source?.format === "xlsx" ? descriptionFromSource : clean(descriptionFromSource);
          if (!row.quantityRefs?.length || !row.descriptionRefs?.length || quantity(valueFor(row.quantityRefs)) !== row.quantity || expectedDescription !== row.description) {
            blockers.push(`${row.sourceLocation || "Fila"}: la cantidad o descripción no coincide con sus celdas originales.`);
            mismatchedRefs.push(...(row.sourceRefs || []));
          }
        } else {
          const groups = row.displayGroups || [];
          const fromSource = clean(groups.map((refs) => refs.map((ref) => String(expected.get(ref)?.value ?? "")).join(" ")).join(" | "));
          if (row.quantity !== null || fromSource !== row.description || JSON.stringify(groups.flat()) !== JSON.stringify(row.sourceRefs || [])) {
            blockers.push(`${row.sourceLocation || "Fila"}: el encabezado o nota no coincide con sus celdas originales.`);
            mismatchedRefs.push(...(row.sourceRefs || []));
          }
        }
      }
      const generated = itemRows.map((row) => [row.quantity, row.description]);
      if (JSON.stringify(generated) !== JSON.stringify(section.items || [])) {
        blockers.push(`Servicio «${service.name}», sección «${section.title}»: las cantidades o descripciones no coinciden con las filas de la fuente.`);
        mismatchedRefs.push(...itemRows.flatMap((row) => row.sourceRefs || []));
      }
      if (JSON.stringify(generatedNotes) !== JSON.stringify(section.notes || [])) blockers.push(`Servicio «${service.name}», sección «${section.title}»: faltan encabezados, notas o datos adicionales de la fuente.`);
    }
    if (JSON.stringify(serviceRefs) !== JSON.stringify(service.sourceRefs || [])) blockers.push(`Servicio «${service.name}»: cambiaron las referencias u orden de las celdas originales.`);
    if (preview?.source?.format === "xlsx") {
      const sheets = new Set(serviceRefs.map((ref) => expected.get(ref)?.sheet));
      const physicalSheet = [...sheets][0];
      const tableIndex = (sheetTableCounts.get(physicalSheet) || 0) + 1;
      sheetTableCounts.set(physicalSheet, tableIndex);
      if (sheets.size !== 1 || !physicalSheet || service.sourceSheet !== physicalSheet || service.sourceTableIndex !== tableIndex) {
        blockers.push(`Servicio «${service.name}»: cambió la hoja o el cuadro de origen.`);
      }
    }
  }
  const missingRefs = source.filter((cell) => !represented.has(cell.ref)).map((cell) => cell.ref);
  if (!source.length || !(preview?.services || []).length) blockers.push("La fuente no contiene celdas o servicios verificables.");
  return { algorithm: "source-cell-ledger-v1", complete: !missingRefs.length && !mismatchedRefs.length && !duplicateRefs.length && !blockers.length,
    sourceCellCount: source.length, representedCellCount: [...represented.keys()].filter((ref) => expected.has(ref)).length,
    missingRefs, mismatchedRefs: [...new Set(mismatchedRefs)], duplicateRefs: [...new Set(duplicateRefs)], blockers: [...new Set(blockers)] };
}

async function readSourceFile(buffer, { fileName = "servicios", mimeType = "", preserveCellNotes = false,
  selectedSheets, excludeInventorySheets = false,enableOcr = false,ocrPage, serviceLayouts = false } = {}) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) throw invalid("No se recibió un archivo válido.");
  if (!buffer.length) throw invalid("El archivo está vacío.");
  if (buffer.length > LIMITS.fileBytes) throw invalid("El archivo supera el límite de 15 MB.");
  const format = /\.xlsx$/i.test(fileName) ? "xlsx" : /\.pdf$/i.test(fileName) ? "pdf"
    : mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ? "xlsx" : mimeType === "application/pdf" ? "pdf" : "";
  if (!format) throw invalid("Use Excel .xlsx o PDF digital. Los archivos .xls deben guardarse como .xlsx.");
  const data = format === "xlsx" ? await readExcel(buffer, { preserveCellNotes, selectedSheets, excludeInventorySheets, serviceLayouts }) : await readPdf(buffer,{enableOcr,ocrPage});
  if (!data.sourceCells.length) throw invalid("El archivo no contiene celdas o texto con información.");
  return { ...data, source: { fileName: String(fileName), format, mimeType: String(mimeType),
    sha256: crypto.createHash("sha256").update(buffer).digest("hex"), byteLength: buffer.length,
    ...(data.ocrPages?.length?{ocrPages:data.ocrPages}:{}),
    ...(format === "xlsx" ? { worksheets: data.worksheets, selectedSheets: data.selectedSheets, excludedSheets: data.excludedSheets } : {}) } };
}

async function parseServiceFile(buffer, options = {}) {
  const data = await readSourceFile(buffer, { ...options,
    preserveCellNotes: options.preserveCellNotes !== false,
    excludeInventorySheets: options.excludeInventorySheets === true, serviceLayouts: true });
  const warnings = [];
  const repeatedPages = new Map((data.duplicatePages || []).map((entry) => [entry.page, entry.duplicateOf]));
  const sourceRows = data.source.format === "pdf" ? inferPdfServiceLayouts(data.sourceRows.map((row) => repeatedPages.has(row.cells[0]?.page)
    ? { ...row, referenceOnly: true, duplicatePageOf: repeatedPages.get(row.cells[0]?.page) } : row), data.documentLines) : data.sourceRows;
  const services = buildServices(sourceRows, warnings, data.blockers, { preserveExcelDescriptions: data.source.format === "xlsx" });
  const tableIndices = new Map();
  for (const service of services) {
    if (!service.sourceSheet) continue;
    const index = (tableIndices.get(service.sourceSheet) || 0) + 1;
    tableIndices.set(service.sourceSheet, index);
    service.sourceTableIndex = index;
  }
  assignServiceIdentities(services, warnings);
  if (data.excludedSheets?.length) warnings.push(`Hojas no incluidas por la selección solicitada: ${data.excludedSheets.join(", ")}.`);
  if (data.source.ocrPages?.length) warnings.push("El PDF contiene páginas leídas mediante OCR. Compare visualmente todos los cuadros con el original antes de guardar; la comparación automática conserva el texto reconocido, no certifica la imagen original.");
  if (data.duplicatePages?.length) warnings.push(`Se conservaron ${data.duplicatePages.length} páginas idénticas como referencia del archivo, sin duplicar sus cuadros ni cantidades.`);
  const preview = { source: data.source, services, warnings, sourceCells: data.sourceCells, documentLines: data.documentLines, blockers: data.blockers,
    ...(data.duplicatePages?.length ? { duplicatePages: data.duplicatePages } : {}) };
  preview.verification = verifyServiceImport(preview);
  return preview;
}

module.exports = { parseServiceFile, verifyServiceImport, readSourceFile };
