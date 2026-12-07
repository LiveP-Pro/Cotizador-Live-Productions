"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const ExcelJS = require("exceljs");
const pdf = require("./helpers/synthetic-equipment-pdf.cjs");
const { parseServiceFile, readSourceFile, verifyServiceImport } = require("../equipment-service-import.cjs");

// Every value is a fresh synthetic fixture. No saved business catalog supplies
// names, equipment, inventory or service quantities.
const serviceRows = (preview) => preview.services.flatMap((service) => service.mainSections.flatMap((section) => section.rows));
const serviceItems = (service) => service.mainSections.flatMap((section) => section.items);
async function excel(configure) {
  const book = new ExcelJS.Workbook();
  configure(book);
  return Buffer.from(await book.xlsx.writeBuffer());
}
function preserved(preview) {
  const check = verifyServiceImport(preview);
  assert.equal(check.complete, true, JSON.stringify(check));
  assert.equal(check.sourceCellCount, check.representedCellCount);
  assert.deepEqual(check.missingRefs, []);
  assert.deepEqual(check.duplicateRefs, []);
  assert.deepEqual(check.mismatchedRefs, []);
  const byRef = new Map(preview.sourceCells.map((cell) => [cell.ref, cell]));
  const represented = serviceRows(preview).flatMap((row) => row.cells);
  assert.equal(represented.length, preview.sourceCells.length);
  assert.equal(new Set(represented.map((cell) => cell.ref)).size, preview.sourceCells.length);
  represented.forEach((cell) => assert.deepEqual(cell, byRef.get(cell.ref)));
}

for (const explicit of [true, false]) {
  test(`eight vertically independent tables in one sheet retain real names, all cells and zero rows (${explicit ? "explicit" : "headerless"})`, async () => {
    const names = Array.from({ length: 8 }, (_, index) => `Sunday sintético ${index + 1}`);
    const source = await excel((book) => {
      const sheet = book.addWorksheet("Sunday sintético completo");
      names.forEach((name, index) => {
        sheet.addRow(["CUADRO DE MONTAJE"]);
        sheet.addRow([name]);
        if (explicit) sheet.addRow(["Cantidad", "Descripción", "Notas"]);
        sheet.addRow([null, "Luces sintéticas"]);
        sheet.lastRow.getCell(2).font = { bold: true };
        sheet.addRow([0, `Unidad cero del cuadro ${index + 1}`, `Nota literal ${index + 1}`]);
        sheet.lastRow.getCell(2).note = `Comentario de la unidad ${index + 1}`;
        sheet.addRow([index + 1, `Unidad adicional del cuadro ${index + 1}`]);
        sheet.addRow([null, null, `Observación: conservar cuadro ${index + 1}`]);
        sheet.addRow([]);
      });
    });
    const preview = await parseServiceFile(source, { fileName: "ocho-cuadros-actuales.xlsx" });
    preserved(preview);
    assert.deepEqual(preview.services.map((service) => service.name), names);
    assert.deepEqual(preview.services.map((service) => service.sourceTableIndex), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(preview.services.every((service) => service.sourceSheet === "Sunday sintético completo" && !service.nameNeedsReview));
    assert.deepEqual(preview.services.map(serviceItems), names.map((_, index) => [[0, `Unidad cero del cuadro ${index + 1}`], [index + 1, `Unidad adicional del cuadro ${index + 1}`]]));
    assert.equal(preview.sourceCells.filter((cell) => cell.note).length, 8);
    assert.equal(serviceRows(preview).filter((row) => row.type === "item" && row.quantity === 0).length, 8);
    assert.ok(preview.services.every((service) => service.mainSections.some((section) => section.title === "Luces sintéticas" && section.items.length === 2)));
    assert.ok(preview.services.every((service) => service.sourceCaption === "CUADRO DE MONTAJE"));
    const originalRefs = preview.sourceCells.map((cell) => cell.ref);
    assert.deepEqual(serviceRows(preview).flatMap((row) => row.sourceRefs), originalRefs);
  });
}

test("four parallel columns of tables followed by another four remain eight named tables in one sheet", async () => {
  const names = Array.from({ length: 8 }, (_, index) => `Paquete paralelo sintético ${index + 1}`);
  const source = await excel((book) => {
    const sheet = book.addWorksheet("Paralelos actuales");
    for (let band = 0; band < 2; band++) {
      const base = band * 6 + 1;
      for (let column = 0; column < 4; column++) {
        const start = column * 4 + 1, index = band * 4 + column;
        sheet.getCell(base, start).value = "CUADRO DE MONTAJE";
        sheet.getCell(base + 1, start).value = names[index];
        sheet.getCell(base + 2, start).value = "Cantidad";
        sheet.getCell(base + 2, start + 1).value = "Descripción";
        sheet.getCell(base + 2, start + 2).value = "Notas";
        sheet.getCell(base + 3, start).value = 0;
        sheet.getCell(base + 3, start + 1).value = `Unidad del paralelo ${index + 1}`;
        sheet.getCell(base + 3, start + 2).value = `Nota del paralelo ${index + 1}`;
      }
    }
  });
  const preview = await parseServiceFile(source, { fileName: "ocho-paralelos.xlsx" });
  preserved(preview);
  // Source table order follows column blocks, then each block's original rows.
  assert.deepEqual(preview.services.map((service) => service.name), [names[0], names[4], names[1], names[5], names[2], names[6], names[3], names[7]]);
  assert.equal(preview.services.length, 8);
  assert.ok(preview.services.every((service) => !service.nameNeedsReview));
  assert.ok(preview.services.every((service) => serviceItems(service).length === 1 && serviceItems(service)[0][0] === 0));
});

test("parallel headerless blocks find their real titles beneath identical generic captions", async () => {
  const source = await excel((book) => {
    const sheet = book.addWorksheet("Paralelos sin cabeceras");
    sheet.addRows([["CUADRO DE MONTAJE", null, null, "CUADRO DE MONTAJE"],
      ["Sunday sintético izquierda", null, null, "Sunday sintético derecha"],
      [0, "Unidad izquierda", null, 0, "Unidad derecha"], [2, "Otra izquierda", null, 3, "Otra derecha"]]);
  });
  const preview = await parseServiceFile(source, { fileName: "paralelos-sin-cabeceras.xlsx" });
  preserved(preview);
  assert.deepEqual(preview.services.map((service) => service.name), ["Sunday sintético izquierda", "Sunday sintético derecha"]);
  assert.deepEqual(preview.services.map(serviceItems), [[[0, "Unidad izquierda"], [2, "Otra izquierda"]], [[0, "Unidad derecha"], [3, "Otra derecha"]]]);
});

test("a generic caption uses a unique real worksheet name, but unnamed repeated tables require manual name review", async () => {
  const source = await excel((book) => {
    const first = book.addWorksheet("Sunday sintético específico");
    first.addRows([["CUADRO DE MONTAJE"], ["Cantidad", "Descripción"], [0, "Unidad primera hoja"]]);
    const multiple = book.addWorksheet("Paquetes sin nombres");
    multiple.addRows([["CUADRO DE MONTAJE"], ["Cantidad", "Descripción"], [1, "Unidad primer cuadro"], [],
      ["CUADRO DE MONTAJE"], ["Cantidad", "Descripción"], [0, "Unidad segundo cuadro"]]);
  });
  const preview = await parseServiceFile(source, { fileName: "nombres-por-revisar.xlsx" });
  preserved(preview);
  assert.equal(preview.services.length, 3);
  assert.equal(preview.services[0].name, "Sunday sintético específico");
  assert.equal(preview.services[0].nameSource, "worksheet");
  assert.ok(!preview.services[0].nameNeedsReview);
  assert.deepEqual(preview.services.slice(1).map((service) => service.name), ["Paquetes sin nombres · cuadro 1", "Paquetes sin nombres · cuadro 2"]);
  assert.ok(preview.services.slice(1).every((service) => service.nameNeedsReview && /nombre real/.test(service.nameReviewReason)));
  assert.equal(preview.warnings.filter((warning) => /nombre real/.test(warning)).length, 2);
});

test("service-specific title inference leaves the shared event-reader layout unchanged", async () => {
  const source = await excel((book) => {
    const sheet = book.addWorksheet("Fuente sintética común");
    sheet.addRows([["CUADRO DE MONTAJE"], ["Nombre de cuadro sintético"], ["Cantidad", "Descripción"], [0, "Unidad sintética"]]);
  });
  const raw = await readSourceFile(source, { fileName: "lectores-independientes.xlsx" });
  const preview = await parseServiceFile(source, { fileName: "lectores-independientes.xlsx" });
  assert.equal(raw.sourceRows[0].inferredServiceTitle, "CUADRO DE MONTAJE");
  assert.equal(raw.sourceRows[1].inferredServiceTitle, undefined);
  assert.equal(preview.services[0].name, "Nombre de cuadro sintético");
  assert.deepEqual(raw.sourceCells.map((cell) => [cell.ref, cell.value]), preview.sourceCells.map((cell) => [cell.ref, cell.value]));
});

test("eight titled digital PDF tables preserve their real names and do not merge around a generic caption", async () => {
  const names = Array.from({ length: 8 }, (_, index) => `Servicio PDF sintetico ${index + 1}`);
  const pages = [0, 1].map((page) => Array.from({ length: 4 }, (_, block) => {
    const index = page * 4 + block, y = 760 - block * 180;
    return [[40, y, "CUADRO DE MONTAJE"], [40, y - 25, names[index]],
      [40, y - 50, "Cantidad"], [170, y - 50, "Descripcion"],
      [45, y - 75, "0"], [170, y - 75, `Unidad PDF ${index + 1}`],
      [170, y - 100, `Nota: conservar ${index + 1}`]];
  }).flat());
  const preview = await parseServiceFile(pdf(pages), { fileName: "ocho-cuadros.pdf" });
  preserved(preview);
  assert.deepEqual(preview.services.map((service) => service.name), names);
  assert.ok(preview.services.every((service) => serviceItems(service).length === 1 && !service.nameNeedsReview));
  assert.equal(serviceRows(preview).filter((row) => row.type === "item" && row.quantity === 0).length, 8);
});

test("a repeated PDF caption and identical service title on a continuation page do not duplicate the service", async () => {
  const page = (count, description) => [[40, 760, "CUADRO DE MONTAJE"], [40, 730, "Servicio PDF continuado"],
    [40, 700, "Cantidad"], [170, 700, "Descripcion"], [45, 670, String(count)], [170, 670, description]];
  const preview = await parseServiceFile(pdf([page(0, "Unidad PDF cero"), page(2, "Unidad PDF segunda")]), { fileName: "continuacion-cuadro.pdf" });
  preserved(preview);
  assert.equal(preview.services.length, 1);
  assert.equal(preview.services[0].name, "Servicio PDF continuado");
  assert.deepEqual(serviceItems(preview.services[0]), [[0, "Unidad PDF cero"], [2, "Unidad PDF segunda"]]);
});
