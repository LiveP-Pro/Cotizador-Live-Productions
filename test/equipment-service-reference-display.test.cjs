const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("OCR digital references remain in source data without repeating equipment in the visible chart", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "equipment.js"), "utf8");
  const context = vm.createContext({ window: { requerimientoEquipoCatalog: { services: {}, groups: [] } },
    document: { querySelector() { return null; }, addEventListener() {} } });
  vm.runInContext(source, context);
  context.sections = [{ id: "synthetic", title: "Audio", items: [{ id: "unit", quantity: 0, description: "Equipo único", sourceItemIndex: 0 }],
    rows: [
      { type: "reference", referenceOnly: true, description: "Texto digital duplicado", cells: [{ value: "Texto digital duplicado" }] },
      { type: "item", quantity: 0, description: "Equipo único", itemIndex: 0, cells: [{ value: 0 }, { value: "Equipo único" }] },
      { type: "note", description: "Nota válida conservar" }
    ] }];
  const before = JSON.stringify(context.sections);
  const html = vm.runInContext("tableForEquipmentSections(sections, true)", context);
  assert.doesNotMatch(html, /Texto digital duplicado/);
  assert.match(html, /Nota válida conservar/);
  assert.equal((html.match(/Equipo único/g) || []).length, 1);
  assert.match(html, />0<\/td>/);
  assert.equal(JSON.stringify(context.sections), before);
});
