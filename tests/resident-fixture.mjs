import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

// Bundle the same entry points and SQLite binding that the self-hosted process uses.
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

export async function residentFixture(t, exports) {
  const dir = await mkdtemp(join(tmpdir(), "whale-resident-"));
  let sqlite;
  t.after(async () => {
    sqlite?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const bundle = await bundleResident(dir, {
    stdin: { resolveDir: process.cwd(), contents: 'export { env, sqlite } from "./runtime/bindings.mjs";\n' + exports },
  });
  let generation=0;
  async function reopen() {
    sqlite?.close();
    const previousDB=process.env.WHALE_DB;
    try {
      process.env.WHALE_DB=join(dir,"data","resident.sqlite");
      const api=await import(pathToFileURL(bundle).href+"?generation="+(++generation));
      sqlite=api.sqlite;
      return {...api,reopen};
    } finally {
      if (previousDB===undefined) delete process.env.WHALE_DB;
      else process.env.WHALE_DB=previousDB;
    }
  }
  const api=await reopen();
  for (const file of (await readdir("drizzle")).filter(n => n.endsWith(".sql")).sort()) {
    sqlite.exec(await readFile(join("drizzle", file), "utf8"));
  }
  return api;
}
