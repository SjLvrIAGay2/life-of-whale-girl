import { qqErrors } from "../../config/texts/errors.ts";
import { links } from "../../config/links.ts";
import { env } from "cloudflare:workers";
import { one, stmt } from "../../db/connection";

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
}
export async function hasQQ() {
  const config = await qqConfig();
  return !!(config.appId && config.secret);
}

let access: { token: string; until: number; appId: string } | undefined;
export async function qqToken() {
  const { appId, secret } = await qqConfig();
  if (!secret) throw Error(qqErrors.credentials);
  if (access && access.appId === appId && access.until > Date.now())
    return access.token;
  const r = await fetch(links.defaults.qqToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appId, clientSecret: secret }),
    signal: AbortSignal.timeout(9000),
  });
  const b = (await r.json()) as any;
  if (!r.ok || !b.access_token) throw Error(qqErrors.invalidCredentials);
  access = {
    token: b.access_token,
    appId,
    until: Date.now() + (Number(b.expires_in) - 60) * 1000,
  };
  return access.token;
}
