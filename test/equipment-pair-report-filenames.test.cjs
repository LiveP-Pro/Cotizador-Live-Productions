"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { reportFilename } = require("../equipment-planner.js");
const events = [{ id: "from-1", name: "Origen / A", place: "Sede <A>", date: "2026-12-08" }, { id: "to-2", name: "Destino B", date: "2026-12-10", setupAt: "2026-12-09T06:00" }, { id: "to-3", name: "Destino B", setupAt: "2026-12-09T06:00" }];
test("cada ruta y cada tipo tiene nombre PDF distinto con fecha de montaje y texto seguro", () => {
  const names = new Set();
  for (const toEventId of ["to-2", "to-3"]) for (const kind of ["transfer", "unused", "used", "completion"]) {
    const name = reportFilename({ mode: kind === "completion" ? "completion" : "transfer", transferReportView: ["unused", "used"].includes(kind) ? kind : "", events, transferReportPair: { fromEventId: "from-1", toEventId } });
    assert.match(name, /2026-12-08/); assert.match(name, /2026-12-09/); assert.doesNotMatch(name, /2026-12-10|[\\/<>:"|?*\u0000-\u001f\u007f]/);
    assert.match(name, /\.pdf$/); names.add(name);
  }
  assert.equal(names.size, 8); assert.equal(reportFilename({ mode: "rent", events }), "");
});
test("la fecha de salida corresponde al evento aunque su montaje ocurriera el día anterior", () => {
  const name = reportFilename({ mode: "transfer", events: [{ id: "origen", setupAt: "2026-12-08T06:00", startAt: "2026-12-09T12:00" }, { id: "destino", setupAt: "2026-12-10T06:00", startAt: "2026-12-11T12:00" }], transferReportPair: { fromEventId: "origen", toEventId: "destino" } });
  assert.match(name, /2026-12-09/); assert.match(name, /2026-12-10/); assert.doesNotMatch(name, /2026-12-08|2026-12-11/);
});
