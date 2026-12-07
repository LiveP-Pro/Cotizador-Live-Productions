"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");
const pdf = require("./helpers/synthetic-equipment-pdf.cjs");
const { createHarness, inventory } = require("./helpers/equipment-server-harness.cjs");
const { parseServiceFile, verifyServiceImport } = require("../equipment-service-import.cjs");

// Fresh synthetic sources only. Titles reproduce the structural ambiguity
// reported by the user; no existing service quantities or inventory are fixtures.
const headings = ["Equipo a llevar - Live Productions", "Equipo de Limpieza", "Equipo de proteccion", "Equipo de Seguridad Industrial"];
const rows = preview => preview.services.flatMap(service => service.mainSections.flatMap(section => section.rows));
const items = preview => preview.services.flatMap(service => service.mainSections.flatMap(section => section.items));
async function workbook(data, customize = () => {}) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Cuadro sintético nuevo");
  data.forEach(row => sheet.addRow(row));
  customize(sheet);
  return Buffer.from(await book.xlsx.writeBuffer());
}
function preserved(preview, complete = true) {
  const verification = verifyServiceImport(preview);
  assert.equal(verification.complete, complete, JSON.stringify(verification));
  assert.equal(verification.sourceCellCount, verification.representedCellCount);
  assert.deepEqual(verification.missingRefs, []);
  assert.deepEqual(verification.mismatchedRefs, []);
  assert.deepEqual(verification.duplicateRefs, []);
  const represented = rows(preview).flatMap(row => row.cells);
  assert.deepEqual(represented.map(cell => cell.ref), preview.sourceCells.map(cell => cell.ref), "Every source cell retains its original order exactly once");
  assert.deepEqual(represented, preview.sourceCells, "Literal cells, comments, zeros and source references remain intact");
}
function recognizedHeadings(preview) {
  for (const title of headings) {
    const row = rows(preview).find(row => row.description === title);
    assert.ok(row, `Missing title ${title}`);
    assert.ok(["heading", "note"].includes(row.type), `${title} must be retained as a title/note, not an equipment line: ${row.type}`);
    assert.equal(row.quantity, null);
    if (title !== headings[0]) assert.equal(row.headingKind, "category", `The category ${title} must label its following equipment`);
  }
  assert.equal(rows(preview).some(row => row.type === "unresolved"), false);
}

for (const [label, quantityFirst] of [["quantity-first", true], ["description-first", false]]) {
  test(`plain mixed-case category titles in either table column are recognized in explicit ${label} Excel without formatting`, async () => {
    const data = [["Servicio: Paquete sintético único"], quantityFirst ? ["Cantidad", "Descripción", "Notas", "Código"] : ["Descripción", "Cantidad", "Notas", "Código"]];
    const expectedItems = [];
    for (const [index, title] of headings.entries()) {
      data.push(index % 2 ? [null, title] : [title]);
      const amount = index === 0 ? 0 : index + 1;
      const description = `  Unidad sintética ${index + 1} con espacios  `;
      expectedItems.push([amount, description]);
      data.push(quantityFirst ? [amount, description, `Nota literal ${index + 1}`, `COD-${index + 1}`]
        : [description, amount, `Nota literal ${index + 1}`, `COD-${index + 1}`]);
    }
    data.push([null, null, "Observación libre en su columna"]);
    const preview = await parseServiceFile(await workbook(data, sheet => {
      sheet.getCell("A3").note = "Comentario del título general";
      sheet.getCell("C12").note = "Comentario sin valor visible";
    }), { fileName: `titulos-${label}.xlsx` });
    preserved(preview);
    recognizedHeadings(preview);
    assert.equal(preview.services.length, 1);
    assert.equal(preview.services[0].name, "Paquete sintético único");
    assert.deepEqual(items(preview), expectedItems);
    for (const [index, title] of headings.entries()) {
      if (index === 0) continue;
      const item = rows(preview).find(row => row.type === "item" && row.description === expectedItems[index][1]);
      assert.equal(item.sectionTitle, title);
    }
    assert.equal(preview.sourceCells.filter(cell => cell.note).length, 2);
    assert.ok(rows(preview).some(row => row.type === "note" && row.description.includes("Observación libre en su columna")));
  });
}

test("unformatted quantity-first inferred Excel retains the same titles, categories and zero rows without inventing quantities", async () => {
  const data = [["Servicio: Cuadro inferido sintético"], [headings[0]], [0, "Unidad sintética cero"], [1, "Unidad sintética inicial"]];
  for (const [index, title] of headings.slice(1).entries()) {
    data.push(index % 2 ? [title] : [null, title]);
    data.push([index + 2, `Unidad sintética categoría ${index + 1}`]);
  }
  const preview = await parseServiceFile(await workbook(data), { fileName: "titulos-inferidos.xlsx" });
  preserved(preview);
  recognizedHeadings(preview);
  assert.deepEqual(items(preview), [[0, "Unidad sintética cero"], [1, "Unidad sintética inicial"],
    [2, "Unidad sintética categoría 1"], [3, "Unidad sintética categoría 2"], [4, "Unidad sintética categoría 3"]]);
  assert.equal(preview.services.length, 1);
});

test("a plain heading with comments on otherwise blank cells preserves every comment without creating an unreadable quantity", async () => {
  const preview = await parseServiceFile(await workbook([["Servicio: Comentarios de títulos"], ["Cantidad", "Descripción", "Notas"],
    [headings[0]], [0, "Unidad inicial"], [null, headings[1]], [2, "Unidad de limpieza sintética"]], sheet => {
    sheet.getCell("B3").note = "Comentario en celda vacía de cantidad/descripción";
    sheet.getCell("C3").note = "Comentario adicional del título general";
    sheet.getCell("A5").note = "Comentario en cantidad vacía del título de categoría";
    sheet.getCell("C5").note = "Comentario adicional de la categoría";
  }), { fileName: "comentarios-de-titulos.xlsx" });
  preserved(preview);
  assert.deepEqual(items(preview), [[0, "Unidad inicial"], [2, "Unidad de limpieza sintética"]]);
  assert.equal(preview.sourceCells.filter(cell => cell.note).length, 4);
  assert.ok(rows(preview).some(row => row.type === "heading" && row.headingKind === "category" && row.sectionTitle === headings[1]));
});

test("whole semantic heading variants recognize case and accent changes without depending on worksheet names", async () => {
  for (const title of ["Equipos de LIMPIEZA", "Materiales de protección personal", "Elementos de seguridad industrial", "Equipo de protección y seguridad industrial"]) {
    const preview = await parseServiceFile(await workbook([["Servicio: Categoría sintética"], ["Cantidad", "Descripción"],
      [1, "Unidad inicial"], [null, title], [0, "Unidad sintética en categoría"]]), { fileName: "variantes-completas.xlsx" });
    preserved(preview);
    assert.deepEqual(items(preview), [[1, "Unidad inicial"], [0, "Unidad sintética en categoría"]]);
    assert.ok(rows(preview).some(row => row.type === "heading" && row.headingKind === "category" && row.description === title));
    assert.equal(rows(preview).find(row => row.type === "item" && row.quantity === 0).sectionTitle, title);
  }
});

test("real equipment lacking a quantity is not silently reclassified as a category even when it starts with Equipo de", async () => {
  for (const description of ["Consola sintética modelo 32", "Equipo de protección individual modelo X", "Equipo de Limpieza modelo X"]) {
    const preview = await parseServiceFile(await workbook([["Servicio: Fuente incompleta"], ["Cantidad", "Descripción"],
      [0, "Unidad válida"], [null, description]]), { fileName: "cantidad-ausente.xlsx" });
    preserved(preview, false);
    assert.deepEqual(items(preview), [[0, "Unidad válida"]]);
    assert.ok(rows(preview).some(row => row.type === "unresolved" && row.description === description), description);
  }
});

test("an explicit unreadable quantity cannot be hidden by title-looking description or heading-like text in the quantity column", async () => {
  for (const [amount, description] of [["Pendiente", "Equipo de Limpieza"], ["1.000", "Equipo de proteccion"],
    ["Equipo de Limpieza", "Consola sintética modelo 64"], [{ formula: "1+1" }, "Equipo de Seguridad Industrial"]]) {
    const preview = await parseServiceFile(await workbook([["Servicio: Cantidad ilegible"], ["Cantidad", "Descripción"],
      [0, "Unidad válida"], [amount, description]]), { fileName: "cantidad-ilegible.xlsx" });
    preserved(preview, false);
    assert.deepEqual(items(preview), [[0, "Unidad válida"]]);
    assert.ok(rows(preview).some(row => row.type === "unresolved" && row.description.includes(description)));
  }
});

test("explicit quantity zero wins over every title string and never loses an equipment line", async () => {
  const data = [["Servicio: Ceros literales"], ["Cantidad", "Descripción"], ...headings.map(title => [0, title])];
  const preview = await parseServiceFile(await workbook(data), { fileName: "equipo-cero-con-nombre-de-titulo.xlsx" });
  preserved(preview);
  assert.deepEqual(items(preview), headings.map(title => [0, title]));
  assert.equal(rows(preview).filter(row => row.type === "item").length, headings.length);
});

test("bare numeric quantities without an equipment description stay unresolved and fully auditable", async () => {
  for (const amount of [0, 3]) {
    const preview = await parseServiceFile(await workbook([["Servicio: Descripción faltante"], ["Cantidad", "Descripción"],
      [1, "Unidad válida"], [amount]]), { fileName: "descripcion-ausente.xlsx" });
    preserved(preview, false);
    assert.deepEqual(items(preview), [[1, "Unidad válida"]]);
    assert.ok(rows(preview).some(row => row.type === "unresolved" && row.cells.some(cell => cell.value === amount)));
  }
});

test("selectable PDF recognizes the same unformatted mixed-case titles in both table columns while preserving every source fragment", async () => {
  const content = [[40, 760, "Servicio: Paquete PDF sintetico"], [40, 730, "Cantidad"], [170, 730, "Descripcion"]];
  const expectedItems = [];
  for (const [index, title] of headings.entries()) {
    const y = 700 - index * 90;
    content.push([index % 2 ? 170 : 40, y, title]);
    const amount = index === 0 ? 0 : index + 1;
    const description = `Unidad PDF sintetica ${index + 1}`;
    expectedItems.push([amount, description]);
    content.push([55, y - 25, String(amount)], [170, y - 25, description]);
  }
  content.push([170, 310, "Nota: revisar todo el contenido"]);
  const preview = await parseServiceFile(pdf([content]), { fileName: "titulos-digitales.pdf" });
  preserved(preview);
  recognizedHeadings(preview);
  assert.equal(preview.services.length, 1);
  assert.deepEqual(items(preview), expectedItems);
  assert.ok(rows(preview).some(row => row.type === "note" && row.description.includes("Nota: revisar todo el contenido")));
});

test("PDF description-only equipment and unreadable amounts remain blocked instead of becoming section headings", async () => {
  for (const amount of [null, "Pendiente"]) {
    const content = [[40, 760, "Servicio: PDF incompleto"], [40, 730, "Cantidad"], [170, 730, "Descripcion"],
      [55, 700, "0"], [170, 700, "Unidad PDF valida"], [170, 670, "Consola sintetica modelo 32"]];
    if (amount) content.push([55, 670, amount]);
    const preview = await parseServiceFile(pdf([content]), { fileName: "pdf-incompleto.pdf" });
    preserved(preview, false);
    assert.deepEqual(items(preview), [[0, "Unidad PDF valida"]]);
    assert.ok(rows(preview).some(row => row.type === "unresolved" && row.description.includes("Consola sintetica modelo 32")));
  }
});

test("four fresh Excel service tables with plain headings survive preview, reviewed save and editable export without changing stock", async t => {
  const h = createHarness(t);
  h.write("warehouseInventoryPath", inventory(17, "synthetic-heading-integration-stock"));
  const originalStock = fs.readFileSync(h.paths.warehouseInventoryPath);
  const book = new ExcelJS.Workbook(), expectedItems = [], expectedNames = [];
  for (let serviceIndex = 0; serviceIndex < 4; serviceIndex++) {
    const name = `Paquete sintético ${serviceIndex + 1}`;
    expectedNames.push(name);
    const sheet = book.addWorksheet(`Tabla fresca ${serviceIndex + 1}`);
    sheet.addRows([[`Servicio: ${name}`], ["Cantidad", "Descripción", "Notas", "Código"]]);
    for (const [categoryIndex, title] of headings.entries()) {
      sheet.addRow(categoryIndex % 2 ? [null, title] : [title]);
      const quantity = categoryIndex === 0 ? 0 : serviceIndex + categoryIndex + 1;
      const description = `Unidad sintética ${serviceIndex + 1}/${categoryIndex + 1}`;
      expectedItems.push([quantity, description]);
      sheet.addRow([quantity, description, `Nota literal cuadro ${serviceIndex + 1}, fila ${categoryIndex + 1}`, `REF-${serviceIndex + 1}-${categoryIndex + 1}`]);
    }
    sheet.addRow([null, null, `Observación final cuadro ${serviceIndex + 1}`]);
    sheet.getCell("C3").note = `Comentario vacío en título ${serviceIndex + 1}`;
    sheet.getCell("B4").note = `Comentario de cantidad cero ${serviceIndex + 1}`;
  }
  const source = Buffer.from(await book.xlsx.writeBuffer());
  const response = await h.dispatch("POST", "/api/cuadros-equipo/importar-archivo", undefined, { body: source,
    headers: { "x-file-name": encodeURIComponent("Cuatro cuadros sintéticos nuevos.xlsx"),
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-length": String(source.length) } });
  assert.equal(response.statusCode, 200, response.body.toString());
  const preview = response.json();
  preserved(preview);
  assert.deepEqual(preview.services.map(service => service.name), expectedNames);
  assert.deepEqual(items(preview), expectedItems);
  assert.equal(preview.sourceCells.filter(cell => cell.note).length, 8);
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), originalStock);
  assert.equal(fs.existsSync(h.paths.equipmentCatalogOverridesPath), false);

  const payload = { baseCatalogVersion: "synthetic-current", importToken: preview.importToken, mode: "add_new",
    services: preview.services.map((service, index) => ({ index, name: service.name, groupId: "audio" })) };
  const reviewResponse = await h.dispatch("POST", "/api/cuadros-equipo/importar-servicios/plan", payload);
  assert.equal(reviewResponse.statusCode, 200, reviewResponse.body.toString());
  const plan = reviewResponse.json();
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.summary, { added: 4, updated: 0, unchanged: 0, removed: 0 });
  assert.equal(fs.existsSync(h.paths.equipmentCatalogOverridesPath), false, "Reviewing remains a draft");
  const saveResponse = await h.dispatch("PUT", "/api/cuadros-equipo/importar-servicios", { ...payload, planFingerprint: plan.fingerprint });
  assert.equal(saveResponse.statusCode, 200, saveResponse.body.toString());
  const saved = saveResponse.json(), services = Object.values(saved.services);
  assert.deepEqual(services.map(service => service.name), expectedNames);
  for (const [index, service] of services.entries()) {
    assert.deepEqual(service.importSource.sourceRefs, preview.services[index].sourceRefs);
    assert.deepEqual(service.mainSections.map(({ title, items, notes, rows }) => ({ title, items, notes, rows })),
      preview.services[index].mainSections.map(({ title, items, notes, rows }) => ({ title, items, notes, rows })));
  }
  assert.deepEqual(fs.readFileSync(path.join(h.paths.equipmentServiceSourcesDir, `${saved.importId}.xlsx`)), source);
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), originalStock);
  const savedCatalog = fs.readFileSync(h.paths.equipmentCatalogOverridesPath);
  const exportResponse = await h.dispatch("GET", "/api/cuadros-equipo/exportar-servicios.xlsx");
  assert.equal(exportResponse.statusCode, 200, exportResponse.body.toString().slice(0, 100));
  const roundTrip = await parseServiceFile(exportResponse.body, { fileName: "Cuadros editables de prueba.xlsx" });
  preserved(roundTrip);
  assert.deepEqual(roundTrip.services.map(service => service.name), expectedNames);
  assert.deepEqual(items(roundTrip), expectedItems);
  for (const service of roundTrip.services) {
    const categoryTitles = service.mainSections.filter(section => section.items.length).map(section => section.title);
    assert.deepEqual(categoryTitles.slice(-3), headings.slice(1));
  }
  const exportedBook = new ExcelJS.Workbook();
  await exportedBook.xlsx.load(exportResponse.body);
  const values = [];
  exportedBook.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => values.push({ value: cell.value, note: cell.note }))));
  const literalExport = JSON.stringify(values);
  for (let index = 1; index <= 4; index++) {
    assert.ok(literalExport.includes(`Comentario vacío en título ${index}`));
    assert.ok(literalExport.includes(`Comentario de cantidad cero ${index}`));
    assert.ok(literalExport.includes(`Observación final cuadro ${index}`));
    for (let row = 1; row <= 4; row++) {
      assert.ok(literalExport.includes(`Nota literal cuadro ${index}, fila ${row}`));
      assert.ok(literalExport.includes(`REF-${index}-${row}`));
    }
  }
  assert.deepEqual(fs.readFileSync(h.paths.equipmentCatalogOverridesPath), savedCatalog, "Editable export is read-only");
  assert.deepEqual(fs.readFileSync(h.paths.warehouseInventoryPath), originalStock, "No import, save or export step changes warehouse stock");
});
