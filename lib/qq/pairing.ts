import { numbers } from "../../config/numbers.ts";
import { qqHelp } from "../../config/tool-guides/qq";
import { env } from "cloudflare:workers";
import { createHash, randomBytes } from "node:crypto";
import { background, batch, one, stmt } from "../../db/connection";
import { deliverQQ } from "./delivery";

export async function issuePair() {
  const code = randomBytes(12).toString("base64url"),
    digest = createHash("sha256").update(code).digest("hex");
  await batch([
    stmt(
      "DELETE FROM channel_state WHERE id LIKE 'qq-pair/%' AND (whale_json(value)#>>'{until}')::bigint<?",
      Date.now(),
    ),
    stmt(
      "INSERT INTO channel_state VALUES(?,?)",
      "qq-pair/" + digest,
      JSON.stringify({ until: Date.now() + numbers.defaults.pairLifetimeMs }),
    ),
  ]);
  return code;
}

export async function pairFriend(peer: string, id: string, code: string) {
  const digest = createHash("sha256")
    .update(code)
    .digest("hex");
  const pairKey = "qq-pair/" + digest,
    pair = await one<{ value: string }>(
      "SELECT value FROM channel_state WHERE id=?",
      pairKey,
    );
  if (pair) {
    const p = JSON.parse(pair.value);
    if ((!p.target || p.target === "paired") && p.until > Date.now()) {
      const at=Date.now();
      await batch([
        stmt(`INSERT INTO messages(id,peer,made,side,body,handled_at,reviewed)
          SELECT ?,?,?,'in','QQ 配对',?,1 WHERE EXISTS(SELECT 1 FROM channel_state WHERE id=? AND value=?) ON CONFLICT DO NOTHING`,
          "qq:"+id,peer,at,at,pairKey,pair.value),
        stmt(`INSERT INTO messages(id,peer,made,side,body,reply_to,batch_id)
          SELECT ?,?,?,'out',?,?,? WHERE EXISTS(SELECT 1 FROM channel_state WHERE id=? AND value=?) ON CONFLICT DO NOTHING`,
          "pair-help-"+id,peer,at,qqHelp,"qq:"+id,"pair-help-"+id,pairKey,pair.value),
        stmt(
          "INSERT INTO channel_state SELECT ?,'paired' WHERE EXISTS(SELECT 1 FROM channel_state WHERE id=? AND value=?) ON CONFLICT DO NOTHING",
          "friend/" + peer, pairKey, pair.value,
        ),
        stmt(
          "DELETE FROM channel_state WHERE id=? AND value=?",
          pairKey,
          pair.value,
        ),
      ]);
      if(env.WHALE_SELF_HOSTED!=="1") background(deliverQQ());
    }
  }
}
