"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { DatabaseSync } = require("node:sqlite");
const { hashPassword } = require("../live-users.cjs");

const root = path.resolve(__dirname, "..");
const password = "Synthetic-quotes-123";

function request(origin, pathname, { method = "GET", cookie = "", body } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? null : JSON.stringify(body);
    const req = http.request(new URL(pathname, origin), {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(encoded ? {
        "content-type": "application/json", "content-length": Buffer.byteLength(encoded)
      } : {}) }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* static files are not JSON */ }
        resolve({ status: response.statusCode, body: json, text, headers: response.headers,
          cookie: response.headers["set-cookie"]?.[0]?.split(";")[0] || "" });
      });
      response.on("error", reject);
    });
    req.on("error", reject);
    if (encoded) req.write(encoded);
    req.end();
  });
}

async function startRoot(directory) {
  const launcher = `
    const http = require("node:http");
    const original = http.createServer;
    http.createServer = (...args) => {
      const server = original(...args);
      server.on("listening", () => process.send({ port: server.address().port }));
      return server;
    };
    require(${JSON.stringify(path.join(root, "server.js"))});
  `;
  const child = spawn(process.execPath, ["--no-warnings", "-e", launcher], {
    cwd: root,
    env: {
      PATH: process.env.PATH, NODE_ENV: "test", HOST: "127.0.0.1", PORT: "0",
      COTIZADOR_DATA_DIR: directory, EQUIPMENT_PDF_DIR: path.join(directory, "equipment-pdfs"),
      WAREHOUSE_INITIAL_STATE_PATH: path.join(directory, "unused-initial.json"),
      DISABLE_PDF_WARMUP: "1"
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  let closePromise;
  const close = () => closePromise ||= (async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await exited; } finally { clearTimeout(timeout); }
  })();
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Synthetic server did not start: ${output}`)), 15000);
      child.once("message", (message) => { clearTimeout(timer); resolve(message.port); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Synthetic server exited ${code}: ${output}`)); });
    });
    return { origin: `http://127.0.0.1:${port}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function seedQuotes(directory, count) {
  const db = new DatabaseSync(path.join(directory, "cotizaciones.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const insert = db.prepare(`
      INSERT INTO quotes (
        quote_number, quote_code, quote_date, event_date, client_name, client_phone,
        event_place, package_name, service_name, total, file_name, pdf_path, quote_data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let index = 1; index <= count; index += 1) {
      const number = String(10000 + index);
      const data = { quoteNumber: number, clientName: `Cliente ${index}`, total: index * 100 };
      insert.run(
        number, `${number}-14-12-2026`, "2026-12-14", "2026-12-20",
        `Cliente ${index}`, "5555-0000", "Lugar", "DJ", "DJ", index * 100,
        `Coti-${number}.pdf`, `/data/cotizaciones-generadas/Coti-${number}.pdf`, JSON.stringify(data)
      );
    }
  } finally {
    db.close();
  }
}

test("api/cotizaciones admite all=1 y full=1 para sincronizar todo el historial", { timeout: 60000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "server-quotes-all-"));
  let server;
  t.after(async () => {
    if (server) await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const legacyAdmin = {
    username: "SyntheticOriginal",
    password: hashPassword(password),
    sessionSecret: "synthetic-quotes-all-session-secret-with-no-production-use"
  };
  fs.writeFileSync(path.join(directory, "cotizador-auth.json"), JSON.stringify(legacyAdmin), { mode: 0o600 });

  server = await startRoot(directory);
  seedQuotes(directory, 85);

  const login = await request(server.origin, "/api/login", {
    method: "POST", body: { username: legacyAdmin.username, password }
  });
  assert.equal(login.status, 200);
  const cookie = login.cookie;

  const withoutAuth = await request(server.origin, "/api/cotizaciones?all=1");
  assert.equal(withoutAuth.status, 401);

  const defaults = await request(server.origin, "/api/cotizaciones", { cookie });
  assert.equal(defaults.status, 200);
  assert.equal(defaults.body.records.length, 80);
  assert.equal(Object.hasOwn(defaults.body.records[0], "quoteData"), false);

  const all = await request(server.origin, "/api/cotizaciones?all=1", { cookie });
  assert.equal(all.status, 200);
  assert.equal(all.body.records.length, 85);
  assert.equal(Object.hasOwn(all.body.records[0], "quoteData"), false);

  const full = await request(server.origin, "/api/cotizaciones?all=1&full=1", { cookie });
  assert.equal(full.status, 200);
  assert.equal(full.body.records.length, 85);
  for (const record of full.body.records) {
    assert.equal(typeof record.quoteData, "object");
    assert.equal(record.quoteData.quoteNumber, record.quoteNumber);
  }

  const filtered = await request(server.origin, "/api/cotizaciones?all=1&search=10085", { cookie });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.records.length, 1);
  assert.equal(filtered.body.records[0].quoteNumber, "10085");
});
