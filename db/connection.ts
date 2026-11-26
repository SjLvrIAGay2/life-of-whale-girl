import { env } from "cloudflare:workers";

export function db() {
  if (!env.DB) throw new Error("缺少 D1 连接");
  return env.DB;
}
export async function all<T>(sql: string, ...args: unknown[]) {
  return (
    await db()
      .prepare(sql)
      .bind(...args)
      .all<T>()
  ).results;
}
export function one<T>(sql: string, ...args: unknown[]) {
  return db()
    .prepare(sql)
    .bind(...args)
    .first<T>();
}
export function stmt(sql: string, ...args: unknown[]) {
  return db()
    .prepare(sql)
    .bind(...args);
}
