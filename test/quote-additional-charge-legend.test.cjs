"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

test("la leyenda de cobro por montaje/desmontaje va debajo de Requerimientos con la misma tipografía y respeta la moneda", () => {
  const requirementAt = html.indexOf('id="requirementText"');
  const legendAt = html.indexOf('id="additionalChargeLegend"');
  assert.ok(requirementAt > 0 && legendAt > requirementAt, "la leyenda debe ir después del texto de requerimientos");

  assert.match(html, /<strong>Requerimientos:<\/strong>/);

  const legendTag = html.slice(legendAt, html.indexOf(">", legendAt) + 1);
  assert.match(legendTag, /class="requirement-text additional-charge-legend"/);

  const legendBlock = html.slice(legendAt, html.indexOf("</p>", legendAt) + 4);
  assert.match(legendBlock, /Si el montaje debiera realizarse un día antes del evento tendrá un cobro adicional de Q1,500\./);
  assert.match(legendBlock, /Si el desmontaje debiera realizarse un día después del evento tendrá un cobro adicional de Q1,500\./);

  assert.match(css, /\.payment-conditions \.additional-charge-legend\s*\{[^}]*border-top:\s*0;/);
  assert.match(css, /\.payment-conditions p\s*\{[^}]*font-family:\s*Georgia[^}]*font-size:\s*12px;/);

  const esBlock = app.slice(app.indexOf("#requirementText"), app.indexOf("#additionalChargeLegend") + 900);
  assert.match(esBlock, /const additionalCharge = `\$\{currencySymbol\(\)\}1,500`;/);
  assert.match(esBlock, /additionalChargeLegend\.innerHTML = isEnglish/);
  assert.ok(esBlock.includes("Si el montaje debiera realizarse un día antes del evento tendrá un cobro adicional de ${additionalCharge}."));
  assert.ok(esBlock.includes("Si el desmontaje debiera realizarse un día después del evento tendrá un cobro adicional de ${additionalCharge}."));
  assert.ok(esBlock.includes("one day before the event, an additional charge of ${additionalCharge} will apply"));
  assert.ok(esBlock.includes("one day after the event, an additional charge of ${additionalCharge} will apply"));

  assert.match(html, /styles\.css\?v=20261215-ajustes-extras-02/);
  assert.match(html, /app\.js\?v=20261215-ajustes-extras-02/);
});

test("subtotal de extras y filtro de servicios adicionales ya cotizados", () => {
  assert.match(html, /<tfoot id="selectedExtrasFoot"><\/tfoot>/);
  assert.match(html, /<div id="subtotalTotalRow" class="is-hidden">/);
  assert.match(html, /id="subtotalTotalLabel">Subtotal</);
  assert.match(html, /id="additionalServicesGrid" class="additional-services-grid"/);
  assert.match(html, /id="additionalServicesEmpty"/);
  assert.match(css, /\.extras-subtotal-row td\s*\{[^}]*font-weight:\s*800;/);

  assert.match(app, /elements\.selectedExtrasFoot/);
  assert.match(app, /row\.className = "extras-subtotal-row"/);
  assert.match(app, /quoteLanguage === "en" \? "Subtotal" : "Subtotal"/);
  assert.match(app, /elements\.subtotalTotalRow\.classList\.toggle\("is-hidden", !showSubtotalRow\)/);
  assert.match(app, /setDocumentText\("subtotalTotalLabel", "Subtotal", "Subtotal"\)/);

  assert.match(app, /const ADDITIONAL_SERVICE_RULES = \[/);
  assert.match(app, /test: \/batucada\//);
  assert.match(app, /test: \/pianista\|pianist\|piano player\//);
  assert.match(app, /\/pirotecnia fria\|cold spark\//);
  assert.match(app, /function renderAdditionalServicesState\(pkg, selected\)/);
  assert.match(app, /renderAdditionalServicesState\(pkg, selected\);/);
  assert.match(app, /item\.classList\.toggle\("is-hidden", quoted\)/);
  assert.match(app, /elements\.additionalServicesEmpty\.classList\.toggle\("is-hidden", visibleCount !== 0\)/);
  assert.match(app, /"All listed additional services are already included in this quote\."/);
});
