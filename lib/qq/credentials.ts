import { qqErrors } from "../../config/texts/errors.ts";
import { links } from "../../config/links.ts";
import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { db, one, stmt } from "../../db/connection";

export async function qqConfig() {
  const row = await one<{ value: string }>(
    "SELECT value FROM channel_state WHERE id='qq-config'",
  );
  if (row) {
    const { openSecret } = await import("../vault");
    return JSON.parse(await openSecret(row.value)) as {
      appId: string;
      secret: string;
    };
  }
  return { appId: env.WHALE_QQBOT_APPID ?? "", secret: env.WHALE_QQBOT_APPSECRET ?? "" };
}
export async function configureQQ(appId: string, secret: string) {
  if (!/^\d{5,20}$/.test(appId) || secret.length < 12 || secret.length > 256)
    throw Error(qqErrors.format);
  const { seal } = await import("../vault");
  const value = await seal(JSON.stringify({ appId, secret }));
  await stmt(
    "INSERT INTO channel_state VALUES('qq-config',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
    value,
  ).run();
  access = undefined;
  refreshing.delete(db());
  revision++;
}
export async function hasQQ() {
  const config = await qqConfig();
  return !!(config.appId && config.secret);
}

let revision = 0;
let access: { token: string; until: number; key: string } | undefined;
// Only completed values can be shared beyond the lifetime of a Worker request.
const refreshing = new WeakMap<ReturnType<typeof db>, { key: string; version: number; request: Promise<string> }>();
export async function qqToken(): Promise<string> {
  const version = revision;
  const { appId, secret } = await qqConfig();
  if (version !== revision) return qqToken();
  if (!appId || !secret) throw Error(qqErrors.credentials);
  const key = createHash("sha256").update(JSON.stringify([appId, secret])).digest("hex");
  if (access?.key === key && access.until > Date.now())
    return access.token;
  const pool = db();
  const inFlight = refreshing.get(pool);
  // Another request can save the same credentials while this token is in flight.
  // A superseded refresh must not end up waiting on its own promise.
  if (inFlight?.key === key && inFlight.version === version) return inFlight.request;
  const request: Promise<string> = requestToken(appId, secret).then(result => {
    if (version !== revision || refreshing.get(pool)?.request !== request) return qqToken();
    access = { ...result, key };
    return result.token;
  }).finally(() => {
    if (refreshing.get(pool)?.request === request) refreshing.delete(pool);
  });
  refreshing.set(pool, { key, version, request });
  return request;
}

async function requestToken(appId: string, secret: string) {
  const r = await fetch(links.defaults.qqToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId, clientSecret: secret }),
    signal: AbortSignal.timeout(9000),
  });
  const b = await r.json<{ access_token?: string; expires_in?: string | number }>();
  if (!r.ok || typeof b.access_token !== "string" || !b.access_token) throw Error(qqErrors.invalidCredentials);
  return {
    token: b.access_token,
    until: Date.now() + (Number(b.expires_in) - 60) * 1000,
  };
}
