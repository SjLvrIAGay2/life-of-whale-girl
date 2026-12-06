import { apiErrors } from "../../../../config/texts/errors.ts";
import { waitUntil } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { one, stmt } from "../../../../db/connection";
import { processPainting } from "../../../../lib/life/painting-queue";
import { reviewSleeping } from "../../../../lib/life/associations";
import { recycleSleep } from "../../../../lib/life/sleep-archive";
import { tick } from "../../../../lib/life/tick";
import { deliverQQ } from "../../../../lib/qq/delivery";
import { json, operator, serviceClock, same } from "../../../../lib/security";

export async function clockRequest(req: Request) {
  const dynamicKey = req.headers.get("x-whale-clock") ?? "";
  const stored = dynamicKey
    ? await one<{ value: string }>(
        "SELECT value FROM channel_state WHERE id='clock-key'",
      )
    : null;
  const ok =
    operator(req) ||
    serviceClock(req) ||
    (stored &&
      same(
        stored.value,
        createHash("sha256").update(dynamicKey).digest("hex"),
      ));
  if (!ok) return json({ error: apiErrors.schedulerCredentials }, 401);
  const result = await tick().finally(() => waitUntil(deliverQQ()));
  waitUntil(recycleSleep().then(()=>reviewSleeping()));
  waitUntil(processPainting().then(()=>deliverQQ()));
  await stmt(
    "INSERT INTO channel_state VALUES('clock-health',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
    JSON.stringify({ time: Date.now(), status: result.status }),
  ).run();
  return json(result);
}
