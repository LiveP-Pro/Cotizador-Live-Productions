"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
const Identity = require("../equipment-identity.js");
const stamp = "2026-12-03T12:00:00Z";
const copy = value => JSON.parse(JSON.stringify(value));
function fixture() {
  return [
    { id: "audio-a", name: "Consola análoga 12 canales", approvedDescriptionAliases: [
      { name: "Mesa análoga doce", approved: true, approvedAt: stamp },
      { name: "MESA ANALOGA DOCE", approved: true, approvedAt: stamp },
      { name: "Consola antigua", approved: false, approvedAt: stamp },
      { name: "Sin fecha", approved: true }] },
    { id: "audio-b", name: "Consola análoga 16 canales" },
    { id: "led-a", name: "LED modelo 100" }, { id: "led-b", name: "LED modelo 200" },
    { id: "duplicate-a", name: "Equipo duplicado", approvedDescriptionAliases: [{ name: "Alias compartido", approved: true, approvedAt: stamp }] },
    { id: "duplicate-b", name: "EQUIPO DUPLICADO", approvedDescriptionAliases: [{ name: "ALIAS COMPARTIDO", approved: true, approvedAt: stamp }] },
    { id: "archived", name: "Consola análoga 12 canales", archived: true },
    { id: "", name: "Identidad vacía" }, null,
    { id: "last", name: "Bocina de prueba" }
  ];
}
const lines = [
  { description: "  CONSOLA ANALOGA   12 canales  " }, { description: "Mesa análoga doce" },
  { description: "Equipo duplicado" }, { description: "Alias compartido" }, { description: "Consola antigua" },
  { description: "Sin fecha" }, { description: "Consola" }, { description: "consola consola" },
  { description: "LED modelo" }, { description: "LED modelo 100" }, { description: "LED-modelo-100" },
  { description: "irreconocible" }, { description: "a / x" }, { description: "" }, {}, null,
  { name: "Bocina de prueba" }, { name: "Bocina de prueba", description: "" },
  { warehouseInventoryId: "audio-a", description: "Consola análoga 12 canales" },
  { warehouseInventoryId: "audio-a", description: "Mesa análoga doce" },
  { warehouseInventoryId: "audio-a", description: "Otra descripción", inventoryIdentityConfirmed: { itemId: "audio-a", description: "otra descripcion", confirmedAt: stamp } },
  { warehouseInventoryId: "audio-a", description: "Otra descripción", inventoryIdentityConfirmed: { itemId: "audio-a", description: "otra descripcion" } },
  { warehouseInventoryId: "audio-a", description: "LED modelo" }, { warehouseInventoryId: "borrado", description: "Consola" },
  { warehouseInventoryId: "archived", description: "Consola análoga 12 canales" }
];

test("el índice por snapshot conserva exactamente identidades, conflictos, ambigüedades y orden de sugerencias", () => {
  const items = fixture(), before = copy(items), resolver = Identity.createResolver(items);
  for (const line of lines) {
    const expected = Identity.resolve(line, items), actual = resolver.resolve(line);
    assert.deepEqual(actual, expected, JSON.stringify(line));
    if (expected.item) assert.equal(actual.item, expected.item, "conserva la referencia del objeto de inventario actual");
  }
  for (const description of ["consola", "consola consola canales", "LED modelo 100", "bocina", "a", "", null]) {
    for (const limit of [undefined, 0, 1, 2, 8, -1]) assert.deepEqual(resolver.suggestions(description, limit), Identity.suggestions(description, items.filter(item => item && !item.archived && String(item.id || "").trim()), limit));
  }
  assert.deepEqual(items, before);
});

test("índices conservan primeros IDs, duplicados, tipos de ID y aliases aprobados por cada entrada", () => {
  const duplicate = { id: "repetido", name: "Mismo equipo", approvedDescriptionAliases: [{ name: "Alias uno", approved: true, approvedAt: stamp }] };
  const items = [duplicate, duplicate, { id: "repetido", name: "Otro equipo" }, { id: 7, name: "Equipo siete" }, { id: " con espacios ", name: "Nombre espacios" }];
  const resolver = Identity.createResolver(items);
  for (const line of [{ description: "Mismo equipo" }, { description: "Alias uno" }, { description: "Otro equipo" },
    { description: "Otro equipo", warehouseInventoryId: "repetido" }, { description: "Equipo siete", warehouseInventoryId: "7" },
    { description: "Nombre espacios", warehouseInventoryId: " con espacios " }]) assert.deepEqual(resolver.resolve(line), Identity.resolve(line, items));
});

test("los arrays de candidatos devueltos no pueden contaminar una resolución posterior", () => {
  const items = fixture(), resolver = Identity.createResolver(items);
  for (const line of [{ description: "Consola análoga 12 canales" }, { description: "Equipo duplicado" }, { description: "Alias compartido" }, { description: "consola" }]) {
    const result = resolver.resolve(line); result.candidates.splice(0); result.candidates.push({ id: "inyectado", name: "no actual" });
    assert.deepEqual(resolver.resolve(line), Identity.resolve(line, items));
  }
});

test("un inventario corregido usa un resolver nuevo sin referencias de versiones anteriores", () => {
  const first = [{ id: "a", name: "Equipo actual", quantity: 1 }], second = [{ id: "a", name: "Equipo corregido", quantity: 7 }];
  const before = copy({ first, second }), resolverFirst = Identity.createResolver(first), resolverSecond = Identity.createResolver(second);
  assert.equal(resolverFirst.resolve({ description: "Equipo actual" }).item, first[0]);
  assert.equal(resolverSecond.resolve({ description: "Equipo actual" }).item, null);
  assert.equal(resolverSecond.resolve({ description: "Equipo corregido" }).item, second[0]);
  assert.equal(resolverSecond.resolve({ description: "Equipo corregido" }).item.quantity, 7);
  assert.deepEqual({ first, second }, before);
});

test("la normalización del nombre de inventario se hace una vez para todas las líneas exactas del snapshot", () => {
  let reads = 0;
  const items = Array.from({ length: 1114 }, (_, index) => ({ id: `actual-${index}`, get name() { reads += 1; return `Equipo actual ${index}`; } }));
  const resolver = Identity.createResolver(items);
  assert.equal(reads, items.length);
  for (let index = 0; index < 684; index += 1) assert.equal(resolver.resolve({ description: `Equipo actual ${index % 114}` }).item, items[index % 114]);
  assert.equal(reads, items.length, "no vuelve a normalizar 1114 nombres por cada fila del archivo");
});

test("resolver explícito conserva comportamiento en la exportación para navegador y para listas vacías", () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve("../equipment-identity.js"), "utf8"), context);
  const items = fixture(), resolver = context.EquipmentIdentity.createResolver(items);
  for (const line of lines) assert.deepEqual(copy(resolver.resolve(line)), copy(Identity.resolve(line, items)));
  for (const raw of [undefined, null, {}, [], [null, { id: "", name: "Vacío" }]]) {
    for (const line of lines) assert.deepEqual(Identity.createResolver(raw).resolve(line), Identity.resolve(line, raw));
  }
});
