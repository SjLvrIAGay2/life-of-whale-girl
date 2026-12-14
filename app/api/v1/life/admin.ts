import { numbers } from "../../../../config/numbers";
import embedding from "../../../../config/operator/embedding.json";
import { env } from "cloudflare:workers";
import { all, one } from "../../../../db/connection";
import { house } from "../../../../db/resident";
import { diagnostics, memoryLatencies } from "../../../../lib/telemetry";
import { hasQQ } from "../../../../lib/qq/credentials";
import { json } from "../../../../lib/security";

// The working desk only needs service timestamps and counts. Keep the full
// private diagnostics (state, memories and traces) out of its initial request.
export async function serviceStatus() {
  const [records, counts, qq] = await Promise.all([
    all<{ id: string; value: string }>(
      "SELECT id,value FROM channel_state WHERE id IN ('health/mirror','health/backup','clock-health','qq-ready')",
    ),
    one<{ friends: number; unconfirmed: number }>(`SELECT
      (SELECT count(*) FROM channel_state WHERE id LIKE 'friend/qq-%') AS friends,
      (SELECT count(*) FROM deliveries WHERE state='unknown') AS unconfirmed`),
    hasQQ().catch(() => null),
  ]);
  const values = new Map(records.map(row => [row.id, row.value]));
  function service(key: string) {
    const raw = values.get(key);
    if (!raw) return null;
    try {
      const record = JSON.parse(raw);
      if (!Number.isFinite(record.time)) return null;
      return {
        time: Number(record.time),
        failed: record.status === "error",
        position: Number.isSafeInteger(record.position) ? Number(record.position) : undefined,
        revision: Number.isSafeInteger(record.revision) ? Number(record.revision) : undefined,
      };
    } catch { return null; }
  }
  return {
    mirror: service("health/mirror"), backup: service("health/backup"), clock: service("clock-health"),
    qq, ready: Number(values.get("qq-ready")) || null,
    friends: counts?.friends ?? 0, unconfirmed: counts?.unconfirmed ?? 0,
  };
}
export type ServiceStatus = Awaited<ReturnType<typeof serviceStatus>>;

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
      "SELECT id,kind,body,made,scope,source FROM available_memories WHERE scope IN ('self','public') AND (expires IS NULL OR expires>?) ORDER BY made DESC LIMIT 60",Date.now(),
    ),
    qqReady: await one("SELECT value FROM channel_state WHERE id='qq-ready'"),
    bridge: await one(
      "SELECT value FROM channel_state WHERE id='bridge-health'",
    ),
    clock: await one(
      "SELECT value FROM channel_state WHERE id='clock-health'",
    ),
    model: !!env.WHALE_DEEPSEEK_API_KEY,
    memoryLatencies:memoryLatencies(),
    memoryHealth: await one(`WITH eligible AS (SELECT id,content_version FROM available_memories WHERE
      kind NOT IN ('access','working','profile','habit_sample','source_quote') AND (expires IS NULL OR expires>?))
      SELECT (SELECT count(*) FROM eligible) AS eligible,
        (SELECT count(*) FROM eligible m JOIN memory_embeddings e ON m.id=e.memory_id AND m.content_version=e.content_version WHERE e.model_id=?) AS encoded,
        (SELECT count(*) FROM life_sessions l WHERE l.ended IS NOT NULL AND NOT EXISTS(SELECT 1 FROM life_context_snapshots s WHERE s.session_id=l.id)) AS missing_snapshots,
        (SELECT sum(part_count) FROM life_context_snapshots) AS snapshot_parts,
        pg_total_relation_size('life_context_snapshot_parts') AS snapshot_bytes,
        (SELECT count(*) FROM life_log l JOIN life_sessions s ON s.id=l.session WHERE s.ended IS NOT NULL AND l.seq>s.memory_cursor) AS archive_backlog,
        (SELECT count(*) FROM memory_tasks WHERE status IN ('ready','leased')) AS pending,
        (SELECT min(created) FROM memory_tasks WHERE status IN ('ready','leased')) AS oldest_task,
        (SELECT count(*) FROM memories WHERE kind IN ('thought','working','access') AND made<? AND NOT EXISTS(
          SELECT 1 FROM memory_sources ms WHERE ms.source_id='memory:'||memories.id)) AS retention_candidates`,
      Date.now(),env.WHALE_MEMORY_EMBED?.model??embedding.model,Date.now()-86400000*numbers.read(state.config).memoryTopicDays),
    diagnostics:await diagnostics(),
    tools:(await all<{value:string}>("SELECT value FROM channel_state WHERE id LIKE 'mcp/%' ORDER BY id")).map(row=>JSON.parse(row.value)),
  });
}
