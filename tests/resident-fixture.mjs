import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

import pg from "pg";
import { randomUUID } from "node:crypto";
export async function bundleResident(dir, entry) {
  const bundle = join(dir, "fixture.mjs");
  await cp("node_modules/silk-wasm", join(dir, "node_modules/silk-wasm"), { recursive: true });
  await build({
    ...entry,
    outfile: bundle, platform: "node", target: "node24", format: "esm", bundle: true,
    external: ["silk-wasm"],
    alias: { "cloudflare:workers": resolve("runtime/bindings.mjs") },
    loader: { ".md": "text", ".webp": "dataurl", ".png": "dataurl", ".wasm": "binary" },
    banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' },
  });
  return bundle;
}

export async function testDatabase(t, beforeDrop) {
  if (!process.env.WHALE_TEST_DATABASE_URL) throw Error("请配置 WHALE_TEST_DATABASE_URL，测试角色需要 CREATEDB");
  const admin = new pg.Client(process.env.WHALE_TEST_DATABASE_URL);
  await admin.connect();
  const name = "whale_test_" + randomUUID().replaceAll("-", "");
  await admin.query('CREATE DATABASE "' + name + '" TEMPLATE template0');
  t.after(async () => {
    try { await beforeDrop?.(); await admin.query('DROP DATABASE "' + name + '" WITH (FORCE)'); }
    finally { await admin.end(); }
  });
  const url = new URL(process.env.WHALE_TEST_DATABASE_URL);
  url.pathname = "/" + name;
  return url.href;
}

export async function residentFixture(t, exports) {
  let api;
  const url = await testDatabase(t,()=>api?.closeDatabase());
  const dir = await mkdtemp(join(tmpdir(), "whale-resident-"));
  t.after(async () => { await rm(dir,{recursive:true,force:true}); });
  const bundle = await bundleResident(dir, {
    stdin: { resolveDir: process.cwd(), contents: `
      export { env } from "./runtime/bindings.mjs";
      export { one, all, batch, query, stmt, closeDatabase } from "./db/connection";
      export { migrateSchema } from "./runtime/resident/migrations.mjs";
      ` + exports },
  });
  let generation = 0;
  async function reopen() {
    await api?.closeDatabase();
    api = await import(pathToFileURL(bundle).href + "?generation=" + ++generation);
    api.env.WHALE_DATABASE_URL = url;
    const sql = {
      exec: api.query,
      prepare: text => ({
        get: (...args) => api.one(text,...args).then(row => row ?? undefined),
        all: (...args) => api.all(text,...args),
        run: (...args) => api.stmt(text,...args).run(),
      }),
    };
    return { ...api, sql, reopen, url };
  }
  const result = await reopen();
  await api.migrateSchema(pathToFileURL(resolve("drizzle") + "/"));
  return result;
}
