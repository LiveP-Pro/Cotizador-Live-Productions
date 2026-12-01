"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { exportServiceWorkbook, XLSX_MIME } = require("../equipment-service-export.cjs");
const { parseServiceFile } = require("../equipment-service-import.cjs");

const catalog = (services, groups = [{ id: "actual", label: "Grupo sintético actual", serviceIds: Object.keys(services) }]) => ({ version: "synthetic-current", groups, services });
const service = (name, items, other = {}) => ({ name, groupId: "actual", mainSections: [{ title: "Categoría sintética", items }], ...other });
const itemsOf = (preview) => preview.services.flatMap((entry) => entry.mainSections.flatMap((section) => section.items));
const textOf = (book) => book.worksheets.flatMap((sheet) => {
  const values = [];
  sheet.eachRow((row) => row.eachCell((cell) => { if (!cell.isMerged || cell.master.address === cell.address) values.push(String(cell.value ?? "")); }));
  return values;
}).join("\n");

async function read(buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  return book;
}

async function roundTrip(input, options) {
  const buffer = await exportServiceWorkbook(input, options);
  assert.ok(Buffer.isBuffer(buffer));
  assert.ok(buffer.length > 1000);
  const preview = await parseServiceFile(buffer, { fileName: "servicios-editables.xlsx" });
  assert.equal(preview.verification.complete, true, JSON.stringify(preview.verification));
  assert.deepEqual(preview.verification.missingRefs, []);
  assert.deepEqual(preview.verification.duplicateRefs, []);
  return { buffer, preview, book: await read(buffer) };
}

test("current services export in category order, selected once, with numeric zero and literal descriptions", async () => {
  const input = catalog({ beta: service("Servicio Beta", [[2, "Unidad B"]]), alpha: service("Servicio Alfa", [[0, "  Unidad Alfa  "], [3, "Unidad Alfa"]]) },
    [{ id: "actual", label: "Grupo actual", serviceIds: ["alpha", "beta"] }]);
  const original = structuredClone(input);
  const { preview, book } = await roundTrip(input);
  assert.deepEqual(preview.services.map((entry) => entry.name), ["Servicio Alfa", "Servicio Beta"]);
  assert.deepEqual(itemsOf(preview), [[0, "  Unidad Alfa  "], [3, "Unidad Alfa"], [2, "Unidad B"]]);
  assert.ok(textOf(book).includes("Grupo del servicio: Grupo actual"));
  const quantities = [];
  for (const sheet of book.worksheets) sheet.eachRow((row) => { if (typeof row.getCell(1).value === "number") quantities.push(row.getCell(1).value); });
  assert.deepEqual(quantities, [0, 3, 2]);
  const selected = await roundTrip(input, { serviceIds: ["beta"] });
  assert.deepEqual(selected.preview.services.map((entry) => entry.name), ["Servicio Beta"]);
  assert.deepEqual(input, original, "export is read-only and never changes the active catalogue");
  assert.equal(XLSX_MIME, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
});

test("imported headings, notes, extra columns and current item edits survive without exporting an item twice", async () => {
  const source = new ExcelJS.Workbook();
  const sheet = source.addWorksheet("Fuente sintética");
  [
    ["Servicio: Paquete sintético"], ["Categoria: Audio sintético"], ["Cantidad", "Descripción", "Observaciones", "Código"],
    [0, "  Equipo A  ", "Observación literal", "Código especial"], [2, "Equipo B", "Nota repetida", 0],
    [null, null, "Servicio: Texto de nota que no es otro servicio"], [null, null, "Nota: Conservar acceso"],
    ["Categoria: Iluminación sintética"], ["Cantidad", "Descripción"], [1, "Luz C"]
  ].forEach((row) => sheet.addRow(row));
  const parsed = await parseServiceFile(Buffer.from(await source.xlsx.writeBuffer()), { fileName: "origen-sintetico.xlsx" });
  // The original free text beginning Servicio: is a directive to the generic
  // parser, so use a synthetic current ledger after that source was reviewed.
  const first = parsed.services[0];
  first.mainSections = [{ title: "Audio sintético", items: [[4, "  Equipo A editado  "], [2, "Equipo B"]],
    rows: [
      { type: "heading", description: "Servicio: Paquete sintético", cells: [{ value: "Servicio: Paquete sintético" }] },
      { type: "header", description: "Cantidad | Descripción | Observaciones | Código", cells: [{ column: 1, value: "Cantidad" }, { column: 2, value: "Descripción" }, { column: 4, value: "Código" }] },
      { type: "item", itemIndex: 0, quantity: 0, description: "  Equipo A  ", quantityRefs: ["a"], descriptionRefs: ["b"], notes: ["Observaciones: Observación literal"],
        cells: [{ ref: "a", value: 0 }, { ref: "b", value: "  Equipo A  " }, { ref: "c", value: "Observación literal" }, { ref: "d", value: "Código especial", note: "Comentario en la celda" }] },
      { type: "item", itemIndex: 1, quantity: 2, description: "Equipo B", quantityRefs: ["e"], descriptionRefs: ["f"], notes: ["Observaciones: Nota repetida"],
        cells: [{ ref: "e", value: 2 }, { ref: "f", value: "Equipo B" }, { ref: "g", value: 0 }] },
      { type: "note", description: "Servicio: Texto que no es otro servicio", cells: [{ value: "Servicio: Texto que no es otro servicio" }] },
      { type: "note", description: "Nota: Conservar acceso", cells: [{ value: "Nota: Conservar acceso" }] }
    ], notes: ["Servicio: Paquete sintético", "Cantidad | Descripción | Observaciones | Código", "Observaciones: Observación literal", "Observaciones: Nota repetida", "Servicio: Texto que no es otro servicio", "Nota: Conservar acceso", "Nota adicional propia", "Nota adicional propia"] },
  { title: "Iluminación sintética", items: [[1, "Luz C"]] }];
  const { preview, book } = await roundTrip(catalog({ actual: first }));
  assert.equal(preview.services.length, 1);
  assert.deepEqual(itemsOf(preview), [[4, "  Equipo A editado  "], [2, "Equipo B"], [1, "Luz C"]]);
  const allText = textOf(book);
  for (const value of ["Servicio: Paquete sintético", "Cantidad | Descripción | Observaciones | Código", "Observación literal", "Código especial", "Comentario en la celda", "g: 0", "Servicio: Texto que no es otro servicio", "Nota: Conservar acceso"]) assert.ok(allText.includes(value), value);
  assert.equal(allText.split("Nota de la categoría: Nota adicional propia").length - 1, 2);
  const sectionTitles = preview.services[0].mainSections.filter((section) => section.items.length).map((section) => section.title);
  assert.deepEqual(sectionTitles, ["Audio sintético", "Iluminación sintética"]);
});

test("object items not present in source rows append once, keep zero and do not lose optional metadata notes", async () => {
  const input = catalog({ s: service("Servicio actual", [], { mainSections: [{ title: "Cuadro actual", items: [
    { quantity: 0, description: "Equipo cero", sourceItemIndex: 1, notes: ["Nota propia del equipo"] },
    { quantity: 3, description: "Equipo nuevo" }
  ], rows: [{ type: "item", sourceItemIndex: 1, quantity: 0, description: "Equipo cero", cells: [{ column: 0, value: 0 }, { column: 1, value: "Equipo cero" }, { column: 2, value: 0 }] }],
  sourceCells: [{ ref: "suelta", value: "Observación adicional de fuente" }] }] }) });
  const { preview, book } = await roundTrip(input);
  assert.deepEqual(itemsOf(preview), [[0, "Equipo cero"], [3, "Equipo nuevo"]]);
  assert.ok(textOf(book).includes("columna 2: 0"));
  assert.ok(textOf(book).includes("Nota propia del equipo"));
  assert.ok(textOf(book).includes("Observación adicional de fuente"));
});

test("comments on quantity, description and otherwise empty cells remain editable, including rich notes", async () => {
  const richNote = { texts: [{ font: { bold: true }, text: "Comentario rico de descripción" }, { text: " con segundo fragmento" }] };
  const input = catalog({ s: service("Cuadro con comentarios", [], { mainSections: [{ title: "Audio actual", items: [[0, "Equipo cero"]], rows: [
    { type: "item", itemIndex: 0, quantity: 0, description: "Equipo cero", quantityRefs: ["qty"], descriptionRefs: ["desc"],
      cells: [{ ref: "qty", address: "A3", value: 0, note: "Comentario de cantidad" }, { ref: "desc", address: "B3", value: "Equipo cero", note: richNote }] },
    { type: "note", description: "", notes: ["Nota propia de la fila"], cells: [{ ref: "empty", address: "C4", value: "", note: "Comentario de celda vacía" }] }
  ] }] }) });
  const { preview, book } = await roundTrip(input);
  const output = textOf(book);
  assert.deepEqual(itemsOf(preview), [[0, "Equipo cero"]]);
  for (const note of ["Nota de celda A3: Comentario de cantidad", "Nota de celda B3: " + JSON.stringify(richNote), "Comentario de celda vacía", "Nota propia de la fila"]) assert.ok(output.includes(note), note);
  assert.equal(output.split("Comentario de cantidad").length - 1, 1, "primary comments are not duplicated in extra columns");
  assert.equal(output.split("Comentario rico de descripción").length - 1, 1);
  assert.equal(output.split("Comentario de celda vacía").length - 1, 1);
});

test("PDF reference-only digital duplicates stay in source audit but are not duplicated in the editable equipment table", async () => {
  const input = catalog({ s: service("Cuadro PDF revisado", [], { mainSections: [{ title: "Equipo actual", items: [[2, "Equipo OCR único"]],
    rows: [{ type: "reference", referenceOnly: true, description: "2 Equipo OCR único", cells: [{ ref: "digital", value: "2 Equipo OCR único" }] },
      { type: "item", itemIndex: 0, quantity: 2, description: "Equipo OCR único", cells: [{ ref: "ocr-q", value: 2 }, { ref: "ocr-d", value: "Equipo OCR único" }] }],
    sourceCells: [{ ref: "digital", value: "2 Equipo OCR único" }, { ref: "ocr-q", value: 2 }, { ref: "ocr-d", value: "Equipo OCR único" }] }] }) });
  const { preview, book } = await roundTrip(input);
  assert.deepEqual(itemsOf(preview), [[2, "Equipo OCR único"]]);
  assert.equal(textOf(book).split("Equipo OCR único").length - 1, 1);
  assert.equal(textOf(book).includes("Celda digital"), false);
});

test("audio alternatives substitute audioVariant instead of summing options, and extras stay independent", async () => {
  const input = catalog({ dj: service("Paquete sintético", [], {
    mainSections: [{ title: "Audio base", audioVariant: true, items: [[1, "Audio base A"]] }, { title: "Luces", items: [[2, "Luz común"]] }],
    audioOptions: { a: { label: "Variante A", items: [[3, "Audio A"]] }, b: { label: "Variante B", items: [[4, "Audio B"]] } },
    extras: [{ id: "extra", title: "Máquina opcional", items: [[1, "Equipo extra opcional"]] }]
  }) });
  const { preview } = await roundTrip(input);
  assert.deepEqual(preview.services.map((entry) => entry.name), ["Paquete sintético", "Paquete sintético — Audio Variante A", "Paquete sintético — Audio Variante B", "Paquete sintético — Extra Máquina opcional"]);
  const byName = Object.fromEntries(preview.services.map((entry) => [entry.name, entry.mainSections.flatMap((section) => section.items)]));
  assert.deepEqual(byName["Paquete sintético"], [[1, "Audio base A"], [2, "Luz común"]]);
  assert.deepEqual(byName["Paquete sintético — Audio Variante A"], [[3, "Audio A"], [2, "Luz común"]]);
  assert.deepEqual(byName["Paquete sintético — Audio Variante B"], [[4, "Audio B"], [2, "Luz común"]]);
  assert.deepEqual(byName["Paquete sintético — Extra Máquina opcional"], [[1, "Equipo extra opcional"]]);
});

test("unattached audio options are separate clearly labelled variant-only tables", async () => {
  const { preview, book } = await roundTrip(catalog({ s: service("Servicio simple", [[2, "Base común"]], { audioOptions: { other: { label: "Otro", items: [[0, "Audio separado"]] } } }) }));
  assert.equal(preview.services.length, 2);
  assert.deepEqual(preview.services[0].mainSections.flatMap((section) => section.items), [[2, "Base común"]]);
  assert.deepEqual(preview.services[1].mainSections.flatMap((section) => section.items), [[0, "Audio separado"]]);
  assert.ok(textOf(book).includes("Solo variante de audio"));
});

test("names sanitize only worksheet labels; current service names remain intact and formulas stay literal strings", async () => {
  const names = ["Nombre largo / [] : ? * \\ abcdefghijklmnopqrstuvwxyz uno", "Nombre largo / [] : ? * \\ abcdefghijklmnopqrstuvwxyz dos"];
  const descriptions = ["=HYPERLINK(\"https://invalid.example\",\"texto\")", "+SUM(1,2)", "@dato", "-texto"];
  const input = catalog(Object.fromEntries(names.map((name, index) => ["s" + index, service(name, descriptions.map((description, i) => [i, description]))])));
  const { preview, book } = await roundTrip(input);
  assert.deepEqual(preview.services.map((entry) => entry.name), names);
  assert.equal(new Set(book.worksheets.map((sheet) => sheet.name.toLowerCase())).size, 2);
  assert.ok(book.worksheets.every((sheet) => sheet.name.length <= 31 && !/[\\/?*\[\]:]/.test(sheet.name)));
  for (const sheet of book.worksheets) sheet.eachRow((row) => row.eachCell((cell) => assert.ok(cell.value === null || typeof cell.value !== "object", "No formula/hyperlink objects are emitted")));
  assert.deepEqual(itemsOf(preview), [...descriptions.map((description, i) => [i, description]), ...descriptions.map((description, i) => [i, description])]);
});

test("a service named Inventario stays a service and unsafe source references cannot create extra tables", async () => {
  const { preview } = await roundTrip(catalog({ s: service("Inventario", [[0, "Equipo de prueba"]], { mainSections: [{ title: "Categoría actual", items: [[0, "Equipo de prueba"]],
    rows: [{ type: "note", description: "Servicio: Sigue siendo una nota", cells: [{ ref: "Servicio", value: "Otro cuadro falso" }] }] }] }) }));
  assert.equal(preview.services.length, 1);
  assert.equal(preview.services[0].name, "Inventario");
  assert.deepEqual(itemsOf(preview), [[0, "Equipo de prueba"]]);
});

test("notes-only categories and empty source rows remain editable without inventing equipment quantities", async () => {
  const { preview, book } = await roundTrip(catalog({ s: service("Servicio con observaciones", [], { mainSections: [
    { title: "Equipo", items: [[0, "Equipo previsto"]] },
    { title: "Observaciones", items: [], rows: [{ type: "note", description: "No cerrar acceso", cells: [] }], notes: [0, "Nota final"] }
  ] }) }));
  assert.deepEqual(itemsOf(preview), [[0, "Equipo previsto"]]);
  assert.ok(textOf(book).includes("No cerrar acceso"));
  assert.ok(textOf(book).includes("Nota de la categoría: 0"));
  assert.ok(textOf(book).includes("Nota final"));
});

test("invalid or duplicated selections, invalid quantities and oversized text fail clearly without silent truncation", async () => {
  const valid = catalog({ s: service("Actual", [[0, "Equipo"]]) });
  for (const input of [null, {}, catalog({})]) await assert.rejects(exportServiceWorkbook(input), { code: "EQUIPMENT_SERVICE_EXPORT_INVALID", statusCode: 400 });
  for (const serviceIds of [[], ["missing"], ["s", "s"], "s"]) await assert.rejects(exportServiceWorkbook(valid, { serviceIds }), { code: "EQUIPMENT_SERVICE_EXPORT_INVALID" });
  for (const quantity of [null, "", "  ", -1, NaN, Infinity]) await assert.rejects(exportServiceWorkbook(catalog({ s: service("Inválido", [[quantity, "Equipo"]]) })), /cantidad inválida/);
  await assert.rejects(exportServiceWorkbook(catalog({ s: service("Largo", [[1, "x".repeat(32768)]]) })), /32,767/);
});
