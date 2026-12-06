import { env } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import pg, { type PoolClient, type QueryResultRow } from "pg";

let pool: pg.Pool | undefined;
const active = new AsyncLocalStorage<PoolClient>();

export function db() {
  if (!pool) {
    if (!env.WHALE_DATABASE_URL) throw Error("缺少 WHALE_DATABASE_URL");
    pool = new pg.Pool({
      connectionString: env.WHALE_DATABASE_URL,
      application_name: "whale-resident",
      connectionTimeoutMillis: 5000,
      types: { getTypeParser(oid, format) {
        // Existing records expose epoch milliseconds, counts and serialized JSON to callers.
        if (format !== "binary") {
          if (oid === 20 || oid === 1700) return Number;
          if (oid === 114 || oid === 3802) return (value: string) => value;
        }
        return pg.types.getTypeParser(oid, format);
      } },
    });
    pool.on("error", () => console.error("PostgreSQL 空闲连接已断开"));
  }
  return pool;
}
export async function closeDatabase() {
  await pool?.end();
  pool = undefined;
}

export async function transaction<T>(work: () => Promise<T>, readOnly = false): Promise<T> {
  if (active.getStore()) return work();
  const client = await db().connect();
  try {
    await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    if (!readOnly) await client.query("SELECT pg_advisory_xact_lock(74680102)");
    const result = await active.run(client, work);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// SQL fragments used by business queries compose positional parameters left to right.
// Quoted punctuation (including a literal '?') is part of the SQL, never a parameter.
function parameters(sql: string) {
  let n = 0;
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\?/g, token => token === "?" ? "$" + ++n : token);
}
export function query(sql: string, args: unknown[] = []): Promise<pg.QueryResult<QueryResultRow>> {
  const execute = () =>
    (active.getStore() ?? db()).query<QueryResultRow>(args.length ? parameters(sql) : sql, args);
  if (!/^\s*INSERT\s+INTO\s+(works|drawings|play_saves)\b/i.test(sql)) return execute();
  return transaction(async () => {
    const result = await execute();
    if (result.rowCount) {
      const { expandLinkedContents } = await import("../lib/cabin-store");
      await expandLinkedContents();
    }
    return result;
  });
}
export async function all<T = Record<string, unknown>>(sql: string, ...args: unknown[]): Promise<T[]> {
  return (await query(sql, args)).rows as T[];
}
export async function one<T = Record<string, unknown>>(sql: string, ...args: unknown[]): Promise<T | null> {
  return (await all<T>(sql, ...args))[0] ?? null;
}
export function stmt(sql: string, ...args: unknown[]) {
  return { async run() { return { changes: (await query(sql, args)).rowCount ?? 0 }; } };
}
export type Statement = ReturnType<typeof stmt>;
export function batch(statements: Statement[]) {
  return transaction(async () => {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  });
}
