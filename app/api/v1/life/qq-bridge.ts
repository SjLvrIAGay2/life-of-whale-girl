import { apiErrors } from "../../../../config/texts/errors.ts";
import { links } from "../../../../config/links.ts";
import { createHash } from "node:crypto";
import { one, stmt } from "../../../../db/connection";
import { nextReads, finishRead } from "../../../../lib/media-bridge";
import { hasQQ, qqToken } from "../../../../lib/qq/credentials";
import { confirmQQDelivery } from "../../../../lib/qq/delivery";
import { acceptQQ } from "../../../../lib/qq/inbox";
import { input, json, same } from "../../../../lib/security";

export async function qqBridge(req: Request) {
  const key = req.headers.get("x-whale-bridge") ?? "",
    stored = await one<{ value: string }>(
      "SELECT value FROM channel_state WHERE id='bridge-key'",
    );
  if (
    !stored ||
    !same(createHash("sha256").update(key).digest("hex"), stored.value)
  )
    return json({ error: apiErrors.bridgeCredentials }, 401);
  const b = await input(req, 88000);
  if (b.action === "ready") {
    await stmt(
      "INSERT INTO channel_state VALUES('qq-ready',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      String(Date.now()),
    ).run();
    return json({ ok: true });
  }
  if (b.action === "reads") return json({ jobs: await nextReads() });
  if (b.action === "read-result") {
    await finishRead(b.id, b.created, b.observation);
    return json({ ok: true });
  }
  if (b.action === "gateway") {
    await stmt(
      "INSERT INTO channel_state VALUES('bridge-health',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      String(Date.now()),
    ).run();
  }
  if (b.action === "gateway") {
    if (!(await hasQQ())) return json({ status: "unconfigured" }, 409);
    const token = await qqToken();
    const r = await fetch(links.defaults.qqGateway, {
      headers: { Authorization: "QQBot " + token },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return json({ error: apiErrors.qqGateway }, 502);
    const { url } = await r.json<{ url: string }>();
    return json({ url, token });
  }
  if (b.action === "delivery-receipt") {
    const confirmed=await confirmQQDelivery(b.id,b.peer,b.platformId);
    return json({confirmed},confirmed?200:409);
  }
  if (b.action === "event") {
    await acceptQQ(b.event);
    return json({ ok: true });
  }
  return json({ error: apiErrors.unknownOperation }, 400);
}
