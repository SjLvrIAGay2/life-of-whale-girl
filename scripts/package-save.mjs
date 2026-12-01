import { readFile, writeFile } from "node:fs/promises";
import { packageSave } from "../runtime/save-package.mjs";

const [input,output]=process.argv.slice(2);
if (!input || !output) throw Error("用法：node scripts/package-save.mjs rows.jsonl archive.json");
const tables={};
for (const line of (await readFile(input,"utf8")).split(/\r?\n/).filter(Boolean)) {
  const {table,rows}=JSON.parse(line);
  if (Object.hasOwn(tables,table)) throw Error("数据包表重复");
  tables[table]=rows;
}
await writeFile(output,JSON.stringify(packageSave(tables)),{flag:"wx",mode:0o600});
