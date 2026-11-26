import { env } from "cloudflare:workers";
import { all, one } from "../../../../db/connection";
import { house } from "../../../../db/resident";
import { diagnostics } from "../../../../lib/telemetry";
import { hasQQ } from "../../../../lib/qq/credentials";
import { json } from "../../../../lib/security";

export async function adminSnapshot() {
  const { state, revision } = await house();
  return json({
    state,
    revision,
    qq: await hasQQ(),
    friends: (
      await all<{ n: number }>(
        "SELECT count(*) n FROM channel_state WHERE id LIKE 'friend/qq-%'",
      )
    )[0].n,
    proposals: (
      await all<{ value: string }>(
        "SELECT value FROM channel_state WHERE id LIKE 'proposal/%' LIMIT 20",
      )
    ).map((x) => JSON.parse(x.value)),
    versions: await all(
      "SELECT id,name,made,parent FROM agent_versions ORDER BY made DESC LIMIT 25",
    ),
    memories: await all(
      "SELECT id,kind,body,made,scope,source FROM memories WHERE scope IN ('self','public') ORDER BY made DESC LIMIT 60",
    ),
    qqReady: await one("SELECT value FROM channel_state WHERE id='qq-ready'"),
    bridge: await one(
      "SELECT value FROM channel_state WHERE id='bridge-health'",
    ),
    clock: await one(
      "SELECT value FROM channel_state WHERE id='clock-health'",
    ),
    model: !!env.WHALE_DEEPSEEK_API_KEY,
    diagnostics:await diagnostics(),
    tools:(await all<{value:string}>("SELECT value FROM channel_state WHERE id LIKE 'mcp/%' ORDER BY id")).map(row=>JSON.parse(row.value)),
  });
}
