"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

test("la leyenda de cobro por montaje/desmontaje va debajo de Requerimiento con la misma tipografía", () => {
  const requirementAt = html.indexOf('id="requirementText"');
  const legendAt = html.indexOf('id="additionalChargeLegend"');
  assert.ok(requirementAt > 0 && legendAt > requirementAt, "la leyenda debe ir después del texto de requerimiento");

  const legendTag = html.slice(legendAt, html.indexOf(">", legendAt) + 1);
  assert.match(legendTag, /class="requirement-text additional-charge-legend"/);

  const legendBlock = html.slice(legendAt, html.indexOf("</p>", legendAt) + 4);
  assert.match(legendBlock, /Si el montaje debiera realizarse un día antes del evento tendrá un cobro adicional de Q1,500\./);
  assert.match(legendBlock, /Si el desmontaje debiera realizarse un día después del evento tendrá un cobro adicional de Q1,500\./);

  assert.match(css, /\.payment-conditions \.additional-charge-legend\s*\{[^}]*border-top:\s*0;/);
  assert.match(css, /\.payment-conditions p\s*\{[^}]*font-family:\s*Georgia[^}]*font-size:\s*12px;/);

  const esBlock = app.slice(app.indexOf("#requirementText"), app.indexOf("#additionalChargeLegend") + 700);
  assert.match(esBlock, /additionalChargeLegend\.innerHTML = isEnglish/);
  assert.match(esBlock, /Si el montaje debiera realizarse un día antes del evento tendrá un cobro adicional de Q1,500\./);
  assert.match(esBlock, /Si el desmontaje debiera realizarse un día después del evento tendrá un cobro adicional de Q1,500\./);
  assert.match(esBlock, /one day before the event, an additional charge of Q1,500 will apply/);
  assert.match(esBlock, /one day after the event, an additional charge of Q1,500 will apply/);

  assert.match(html, /styles\.css\?v=20261215-additional-charge-legend-01/);
  assert.match(html, /app\.js\?v=20261215-additional-charge-legend-01/);
});
