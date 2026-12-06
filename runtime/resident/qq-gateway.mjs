import { links } from "../../config/links.ts";
import { stmt } from "../../db/connection";
import { qqToken } from "../../lib/qq/credentials";
import { acceptQQ } from "../../lib/qq/inbox";
import { healthRecord } from "./health.mjs";

export async function handleGateway(payload, after) {
  if (payload.action === "gateway") {
    const token = await qqToken();
    const r = await fetch(links.defaults.qqGateway, {
      headers: { Authorization: "QQBot " + token },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw Error("QQ gateway " + r.status);
    await healthRecord("qq_gateway",{status:"ok"});
    return { url: (await r.json()).url, token };
  }
  if (payload.action === "ready") {
    await stmt(
      "INSERT INTO channel_state VALUES('qq-ready',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      String(Date.now()),
    ).run();
    return {};
  }
  if (payload.action === "event") {
    await acceptQQ(payload.event);
    after(0);
    return {};
  }
}
