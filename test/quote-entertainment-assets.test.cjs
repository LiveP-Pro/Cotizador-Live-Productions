const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

test("entretenimiento local y extras usan Q3,750 para el bus de shots", () => {
  const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.ok(app.includes(`["1", 'Bus de shots "Chiken Buss"', 3750]`));
  assert.ok(app.includes(`["bus-shots", "1", 'Bus de shots "Chiken Buss"', 3750]`));
  assert.equal(app.includes(`["1", 'Bus de shots "Chiken Buss"', 4000]`), false);
  assert.equal(app.includes(`["bus-shots", "1", 'Bus de shots "Chiken Buss"', 4000]`), false);
});

test("la pagina de montaje usa las fotos nuevas y ya no referencia las anteriores", () => {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const stage = fs.readFileSync(path.join(root, "desktop", "scripts", "stage.cjs"), "utf8");
  const white = "assets/montaje-forrado-blanco-2026.jpeg";
  const black = "assets/montaje-forrado-negro-2026.jpeg";

  assert.ok(html.includes(white));
  assert.ok(html.includes(black));
  assert.equal(html.includes("assets/montaje-forrado-blanco.jpeg"), false);
  assert.equal(html.includes("assets/montaje-forrado-negro.jpeg"), false);
  assert.ok(stage.includes(white));
  assert.ok(stage.includes(black));
  assert.equal(stage.includes("'assets/montaje-forrado-blanco.jpeg'"), false);
  assert.equal(stage.includes("'assets/montaje-forrado-negro.jpeg'"), false);

  for (const asset of [white, black]) {
    const bytes = fs.readFileSync(path.join(root, asset));
    assert.ok(bytes.length > 1024);
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1], 0xd8);
  }
  assert.equal(fs.existsSync(path.join(root, "assets/montaje-forrado-blanco.jpeg")), false);
  assert.equal(fs.existsSync(path.join(root, "assets/montaje-forrado-negro.jpeg")), false);
});
