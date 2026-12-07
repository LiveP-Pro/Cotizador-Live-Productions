"use strict";
const assert = require("node:assert/strict");
async function reviewedPayload(h, payload, mode = "replace_selected") {
  const body = { ...payload, mode }; delete body.planFingerprint;
  const response = await h.dispatch("POST", "/api/cuadros-equipo/importar-servicios/plan", body);
  assert.equal(response.statusCode, 200, response.body.toString());
  assert.equal(typeof response.json().fingerprint, "string");
  return { ...body, planFingerprint: response.json().fingerprint };
}
module.exports = { reviewedPayload };
