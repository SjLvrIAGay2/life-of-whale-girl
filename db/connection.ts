import { env, waitUntil } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import pg, { type PoolClient, type QueryResultRow } from "pg";

type Connections = { pool?: pg.Pool; pending: Promise<unknown>[] };
const resident: Connections = { pending: [] };
const request = new AsyncLocalStorage<Connections>();
const active = new AsyncLocalStorage<PoolClient>();

// Worker sockets belong to one fetch event. The self-hosted process keeps its
// long-lived pool, while a Worker drains its own deferred work before closing.
export function withRequestDatabase<T>(work: () => Promise<T>) {
  const context: Connections = { pending: [] };
  return request.run(context, async () => {
    try {
      return await work();
    } finally {
      if (context.pool || context.pending.length) waitUntil(finishRequest(context));
    }
  });
}
async function finishRequest(context: Connections) {
  while (context.pending.length) await Promise.allSettled(context.pending.splice(0));
  await closeDatabase();
}
export function background(task: Promise<unknown>) {
  request.getStore()?.pending.push(task);
  waitUntil(task);
}
export function db() {
  const context = request.getStore() ?? resident;
  if (!context.pool) {
    if (!env.WHALE_DATABASE_URL) throw Error("缺少 WHALE_DATABASE_URL");
    context.pool = new pg.Pool({
      connectionString: env.WHALE_DATABASE_URL,
      application_name: context === resident ? "whale-resident" : "whale-worker",
      max: context === resident ? 10 : 3,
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
    const pool = context.pool;
    pool.on("error", () => {
      // workerd may report the underlying stream cancellation after pool.end() resolved.
      if (!pool.ended) console.error("PostgreSQL 空闲连接已断开");
    });
  }
  return context.pool;
}
export async function closeDatabase() {
  const context = request.getStore() ?? resident;
  const pool = context.pool;
  context.pool = undefined;
  await pool?.end();
}

export async function transaction<T>(work: () => Promise<T>, readOnly = false): Promise<T> {
  if (active.getStore()) return work();
  const client = await db().connect();
  try {
    return await runTransaction(client, work, readOnly);
  } finally {
    client.release();
  }
}

// Wait for the previous exporter before taking the repeatable-read snapshot.
// Acquiring the lock inside that transaction would pin a stale database view.
export async function lockedSnapshot<T>(lock: number, work: () => Promise<T>): Promise<T> {
  if (active.getStore()) throw Error("导出快照需要独立事务");
  const client = await db().connect();
  let unlocked = false;
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [lock]);
    const value = await runTransaction(client, work, true);
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [lock]);
    unlocked = true;
    return value;
  } finally {
    // Discard a failed session so its locks cannot leak to the next pool user.
    client.release(!unlocked);
  }
}

async function runTransaction<T>(client: PoolClient, work: () => Promise<T>, readOnly: boolean): Promise<T> {
  try {
    await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
    if (!readOnly) await client.query("SELECT pg_advisory_xact_lock(74680102)");
    const result = await active.run(client, work);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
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
