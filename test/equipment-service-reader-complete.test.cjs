"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const ExcelJS = require("exceljs");
const { parseServiceFile, verifyServiceImport, readSourceFile } = require("../equipment-service-import.cjs");
const pdf = require("./helpers/synthetic-equipment-pdf.cjs");
const items = (preview) => preview.services.flatMap((service) => service.mainSections.flatMap((section) => section.items));
const rows = (preview) => preview.services.flatMap((service) => service.mainSections.flatMap((section) => section.rows));
function complete(preview) {
  assert.equal(preview.verification.complete, true, JSON.stringify(preview.verification));
  assert.equal(preview.verification.sourceCellCount, preview.verification.representedCellCount);
  assert.deepEqual(preview.verification.missingRefs, []);
  assert.deepEqual(preview.verification.duplicateRefs, []);
}

test("PDF titled vertical service tables keep all equipment and zeros without requiring service directives", async () => {
  const buffer = pdf([[
    [40, 760, "Paquete sintetico A", true], [40, 730, "Cantidad"], [150, 730, "Descripcion"],
    [55, 705, "0"], [150, 705, "Equipo sintetico A"], [40, 680, "Nota: primer cuadro"],
    [40, 610, "Paquete sintetico B", true], [40, 580, "Cantidad"], [150, 580, "Descripcion"],
    [55, 555, "2"], [150, 555, "Equipo sintetico B"]
  ]]);
  const original = await readSourceFile(buffer, { fileName: "vertical.pdf" });
  const preview = await parseServiceFile(buffer, { fileName: "vertical.pdf" });
  complete(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Paquete sintetico A", "Paquete sintetico B"]);
  assert.deepEqual(items(preview), [[0, "Equipo sintetico A"], [2, "Equipo sintetico B"]]);
  const stableCells = (cells) => cells.map(({ fontName, ...cell }) => cell);
  assert.deepEqual(stableCells(preview.sourceCells), stableCells(original.sourceCells), "Service layout inference must not rewrite shared document source data");
  assert.equal(original.sourceRows.length, 7);
});

test("PDF titled parallel service tables partition every original fragment once", async () => {
  const preview = await parseServiceFile(pdf([[
    [40, 760, "Paquete izquierdo", true], [325, 760, "Paquete derecho", true],
    [40, 730, "Cantidad"], [120, 730, "Descripcion"], [325, 730, "Cantidad"], [410, 730, "Descripcion"],
    [55, 705, "0"], [120, 705, "Equipo A"], [340, 705, "3"], [410, 705, "Equipo B"],
    [40, 680, "Nota: conservar A"], [325, 680, "Nota: conservar B"]
  ]]), { fileName: "paralelos.pdf" });
  complete(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Paquete izquierdo", "Paquete derecho"]);
  assert.deepEqual(items(preview), [[0, "Equipo A"], [3, "Equipo B"]]);
  assert.equal(preview.sourceCells.length, 12);
  assert.ok(rows(preview).some((row) => row.description === "Nota: conservar A"));
  assert.ok(rows(preview).some((row) => row.description === "Nota: conservar B"));
});

test("PDF mixed pages keep parallel tables separate from the next full-width vertical table", async () => {
  const preview = await parseServiceFile(pdf([
    [[40, 760, "Paquete izquierdo", true], [325, 760, "Paquete derecho", true],
      [40, 730, "Cantidad"], [120, 730, "Descripcion"], [325, 730, "Cantidad"], [410, 730, "Descripcion"],
      [55, 705, "0"], [120, 705, "Equipo A"], [340, 705, "3"], [410, 705, "Equipo B"]],
    [[40, 760, "Paquete vertical C", true], [40, 730, "Cantidad"], [410, 730, "Descripcion"],
      [55, 705, "2"], [410, 705, "Equipo C"], [40, 680, "Nota: cuadro de pagina dos"]]
  ]), { fileName: "cuadros-mixtos.pdf" });
  complete(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Paquete izquierdo", "Paquete derecho", "Paquete vertical C"]);
  assert.deepEqual(items(preview), [[0, "Equipo A"], [3, "Equipo B"], [2, "Equipo C"]]);
  assert.equal(preview.sourceCells.length, 16);
  assert.deepEqual(preview.services[2].mainSections.flatMap((section) => section.rows).filter((row) => row.type === "item").map((row) => row.cells[0].page), [2]);
});

test("PDF changing from full-width columns to parallel tables uses each page's literal title positions", async () => {
  const preview = await parseServiceFile(pdf([
    [[40, 760, "Paquete vertical C", true], [40, 730, "Cantidad"], [410, 730, "Descripcion"], [55, 705, "2"], [410, 705, "Equipo C"]],
    [[40, 760, "Paquete izquierdo", true], [325, 760, "Paquete derecho", true],
      [40, 730, "Cantidad"], [120, 730, "Descripcion"], [325, 730, "Cantidad"], [410, 730, "Descripcion"],
      [55, 705, "0"], [120, 705, "Equipo A"], [340, 705, "3"], [410, 705, "Equipo B"]]
  ]), { fileName: "vertical-a-paralelos.pdf" });
  complete(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Paquete vertical C", "Paquete izquierdo", "Paquete derecho"]);
  assert.deepEqual(items(preview), [[2, "Equipo C"], [0, "Equipo A"], [3, "Equipo B"]]);
  assert.equal(preview.sourceCells.length, 15);
});

test("PDF repeated page titles and headers continue one service rather than doubling service demand", async () => {
  const preview = await parseServiceFile(pdf([
    [[40, 760, "Paquete continuado", true], [40, 730, "Cantidad"], [150, 730, "Descripcion"], [55, 705, "0"], [150, 705, "Equipo A"]],
    [[40, 760, "Paquete continuado", true], [40, 730, "Cantidad"], [150, 730, "Descripcion"], [55, 705, "2"], [150, 705, "Equipo B"]]
  ]), { fileName: "continuacion.pdf" });
  complete(preview);
  assert.equal(preview.services.length, 1);
  assert.deepEqual(items(preview), [[0, "Equipo A"], [2, "Equipo B"]]);
});

test("identical plain PDF service titles in distinct tables on one page remain distinct source tables", async () => {
  const preview = await parseServiceFile(pdf([[
    [40, 760, "Paquete repetido", true], [40, 730, "Cantidad"], [150, 730, "Descripcion"], [55, 705, "0"], [150, 705, "Equipo A"],
    [40, 610, "Paquete repetido", true], [40, 580, "Cantidad"], [150, 580, "Descripcion"], [55, 555, "2"], [150, 555, "Equipo B"]
  ]]), { fileName: "titulos-iguales.pdf" });
  complete(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Paquete repetido", "Paquete repetido"]);
  assert.deepEqual(preview.services.map((service) => service.mainSections.flatMap((section) => section.items)), [[[0, "Equipo A"]], [[2, "Equipo B"]]]);
});

test("parallel PDF page continuations keep both tables while an exact repeated parallel page adds no demand", async () => {
  const page = (left, right) => [[40, 760, "Paquete izquierdo", true], [325, 760, "Paquete derecho", true],
    [40, 730, "Cantidad"], [120, 730, "Descripcion"], [325, 730, "Cantidad"], [410, 730, "Descripcion"],
    [55, 705, String(left)], [120, 705, "Equipo A"], [340, 705, String(right)], [410, 705, "Equipo B"]];
  const preview = await parseServiceFile(pdf([page(0, 3), page(2, 1), page(2, 1)]), { fileName: "paralelos-continuados.pdf" });
  complete(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Paquete izquierdo", "Paquete derecho"]);
  assert.deepEqual(preview.services.map((service) => service.mainSections.flatMap((section) => section.items)),
    [[[0, "Equipo A"], [2, "Equipo A"]], [[3, "Equipo B"], [1, "Equipo B"]]]);
  assert.equal(preview.sourceCells.length, 30);
  assert.equal(preview.duplicatePages.length, 1);
});

test("exact repeated PDF pages remain auditable but never duplicate the service quantities", async () => {
  const page = [[40, 760, "Servicio: Cuadro original"], [40, 730, "Cantidad"], [150, 730, "Descripcion"],
    [55, 705, "0"], [150, 705, "Equipo original"]];
  const preview = await parseServiceFile(pdf([page, page]), { fileName: "paginas-identicas.pdf" });
  complete(preview);
  assert.equal(preview.services.length, 1);
  assert.deepEqual(items(preview), [[0, "Equipo original"]]);
  assert.equal(preview.duplicatePages.length, 1);
  assert.equal(rows(preview).filter((row) => row.type === "reference").length, 3);
  assert.equal(preview.sourceCells.length, 10);
});

function recognizedPage({ uncertain = false } = {}) {
  const text = [[40, 760, "Servicio: Cuadro escaneado"], [40, 730, "Cantidad"], [150, 730, "Descripcion"],
    [55, 705, "0"], [150, 705, "Equipo OCR"], [40, 680, "Nota: conservar escaneo"]];
  return { items: text.map(([x, y, str], index) => ({ str, transform: [1, 0, 0, 12, x, y], width: str.length * 5, height: 12,
    ocrConfidence: uncertain && index === 3 ? 65 : 99, ocrLineId: `ocr:1:1:1:1:${y}` })),
    minimumConfidence: uncertain ? 65 : 99, uncertain: uncertain ? [{ page: 1, text: "0", confidence: 65 }] : [], requiresReview: true };
}

test("service OCR is opt-in and preserves original digital references without generating duplicate equipment", async () => {
  const buffer = pdf([[[40, 760, "Servicio: Cuadro escaneado"], [40, 730, "Cantidad"], [150, 730, "Descripcion"],
    [55, 705, "0"], [150, 705, "Equipo OCR"]]], { image: true });
  let calls = 0;
  const preview = await parseServiceFile(buffer, { fileName: "mixto-ocr.pdf", enableOcr: true,
    ocrPage: async () => { calls++; return recognizedPage(); } });
  complete(preview);
  assert.equal(calls, 1);
  assert.equal(preview.services.length, 1);
  assert.deepEqual(items(preview), [[0, "Equipo OCR"]]);
  assert.equal(preview.sourceCells.length, 11);
  assert.equal(rows(preview).filter((row) => row.type === "reference").length, 3);
  assert.equal(preview.services.flatMap((service) => service.mainSections.flatMap((section) => section.notes)).filter((note) => note === "Servicio: Cuadro escaneado").length, 1);
  assert.equal(preview.source.ocrPages[0].requiresReview, true);
  assert.ok(preview.warnings.some((warning) => /visualmente.*original/.test(warning)));
  const without = await parseServiceFile(buffer, { fileName: "mixto-ocr.pdf", ocrPage: async () => { throw new Error("must not invoke OCR implicitly"); } });
  assert.equal(without.verification.complete, false);
  assert.deepEqual(items(without), [[0, "Equipo OCR"]]);
});

test("uncertain service OCR never certifies a guessed zero or accepts manual confidence bypass", async () => {
  const preview = await parseServiceFile(pdf([[]], { image: true }), { fileName: "incierto.pdf", enableOcr: true,
    ocrPage: async () => recognizedPage({ uncertain: true }) });
  assert.deepEqual(items(preview), [[0, "Equipo OCR"]], "Literal recognized text remains visible for review");
  assert.equal(preview.verification.complete, false);
  assert.ok(preview.verification.blockers.some((message) => /poco legibles/.test(message)));
  preview.ocrReviewed = true;
  assert.equal(verifyServiceImport(preview).complete, false);
});

test("service Excel retains cell comments, comment-only cells and every worksheet unless explicitly selected", async () => {
  const book = new ExcelJS.Workbook();
  for (const name of ["Audio", "INVENTARIO"]) {
    const sheet = book.addWorksheet(name);
    sheet.addRows([[`Servicio: ${name}`], ["Cantidad", "Descripcion", "Notas"], [0, `Equipo ${name}`]]);
    sheet.getCell("B3").note = "Comentario literal del equipo";
    sheet.getCell("C4").note = "Nota sin valor visible";
  }
  const file = Buffer.from(await book.xlsx.writeBuffer());
  const preview = await parseServiceFile(file, { fileName: "notas-todas-hojas.xlsx" });
  complete(preview);
  assert.deepEqual(preview.source.selectedSheets, ["Audio", "INVENTARIO"]);
  assert.deepEqual(preview.source.excludedSheets, []);
  assert.equal(preview.sourceCells.filter((cell) => cell.note).length, 4);
  assert.equal(preview.sourceCells.filter((cell) => cell.address === "C4").length, 2);
  assert.ok(rows(preview).flatMap((row) => row.cells).some((cell) => cell.address === "C4" && cell.note));
  const selected = await parseServiceFile(file, { fileName: "notas-todas-hojas.xlsx", selectedSheets: ["Audio"] });
  complete(selected);
  assert.deepEqual(selected.source.excludedSheets, ["INVENTARIO"]);
});

test("comment-only cells beyond the supported source row range fail before sparse restoration", async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Fuente sintetica");
  sheet.addRows([["Servicio: Prueba"], ["Cantidad", "Descripcion"], [0, "Equipo"]]);
  sheet.getCell("C10001").note = "Nota fuera del limite";
  await assert.rejects(parseServiceFile(Buffer.from(await book.xlsx.writeBuffer()), { fileName: "comentario-fuera-rango.xlsx" }),
    (error) => error.code === "EQUIPMENT_SERVICE_IMPORT_INVALID" && /comentarios.*10,000 filas/.test(error.message));
});
