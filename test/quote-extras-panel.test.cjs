"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

test("panel de extras: solo extras manuales, sin botón Agregar total, con divisor y checkbox de tabla", () => {
  assert.equal(html.includes('id="manualServiceAddTotal"'), false);
  assert.equal(app.includes("manualServiceAddTotal"), false);

  const extrasPanelAt = html.indexOf("Extras manuales");
  assert.ok(extrasPanelAt > 0, "debe existir el título Extras manuales");
  assert.match(html, /<div class="panel-divider" role="separator"><\/div>/);

  const folderStart = html.indexOf('<details id="standardExtrasFolder"');
  assert.ok(folderStart > 0);
  const folderTag = html.slice(folderStart, html.indexOf(">", folderStart) + 1);
  assert.match(folderTag, /class="extras-folder is-hidden"/);
  const searchTag = html.slice(html.indexOf('class="extras-search-field'), html.indexOf('class="extras-search-field') + 60);
  assert.match(searchTag, /extras-search-field is-hidden/);

  assert.match(html, /<input id="includeExtrasDetail" type="checkbox" checked \/>/);
  assert.match(html, /<span>Mostrar tabla de extras en la cotización<\/span>/);

  assert.match(app, /let includeExtrasDetail = true;/);
  assert.match(app, /includeExtrasDetail,\r?\n\s+discountAmount: readMoneyInput/);
  assert.match(app, /includeExtrasDetail: true,/);
  assert.match(app, /includeExtrasDetail = data\.includeExtrasDetail !== false;/);
  assert.match(app, /selected\.length === 0 \|\| !includeExtrasDetail/);
  assert.match(app, /elements\.extrasDetailToggle\.checked = includeExtrasDetail/);
  assert.match(app, /elements\.extrasDetailToggle\.addEventListener\("change"/);

  assert.match(css, /\.panel-divider\s*\{/);
  assert.match(css, /\.quote-check-field\s*\{/);

  assert.match(html, /styles\.css\?v=20261216-extras-panel-01/);
  assert.match(html, /app\.js\?v=20261216-extras-panel-01/);
});
