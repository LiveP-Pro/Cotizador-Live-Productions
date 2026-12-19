import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../server.js";

test("Luxury se puede incrustar desde el admin del mismo origen sin permitir otros dominios", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "luxury-embed-test-"));
  const { server } = await createApp({ dataFile: join(directory, "database.json") });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${baseUrl}/index.html`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
  const csp = response.headers.get("content-security-policy") || "";
  assert.match(csp, /frame-ancestors 'self'/);
  assert.doesNotMatch(csp, /frame-ancestors \*/);
});

test("Luxury no muestra el login durante la carga inicial con sesion activa", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /<main id="login-view" class="login-view" hidden>/);
  assert.match(html, /id="boot-view"/);
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /if \(boot\) boot\.hidden = true;/);
  assert.match(app, /\$\("#login-view"\)\.hidden = false;/);
  assert.match(app, /window\.self !== window\.top/);
  assert.match(app, /live:integration-auth-required/);
});
