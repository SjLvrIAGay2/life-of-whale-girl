import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { numbers } from "../config/numbers";
import { all, one, query, transaction } from "../db/connection";
import { currentOverrides } from "../db/resident";
import type { Memory } from "../db/memories";
import { failureReason } from "./diagnostics";
import { timeMemory } from "./telemetry";

export function vectorLiteral(vector: Float32Array) {
  if (vector.length!==512 || !vector.every(Number.isFinite) || !vector.some(x=>x!==0))
    throw Error("编码器返回无效的 512 维向量");
  return "["+Array.from(vector).join(",")+"]";
}

export async function indexMemories() {
  const encoder = env.WHALE_MEMORY_EMBED;
  if (!encoder) return 0;
  const n = numbers.read(await currentOverrides()), token=crypto.randomUUID();
  const rows = await transaction(async () => {
    // A new encoder version needs its own jobs even when the content has not changed.
    await query(`INSERT INTO memory_tasks(id,kind,scope,object_id,input_version,algorithm)
      SELECT 'encode/'||m.id||'/'||m.content_version||'/'||?::text,'embed',m.scope,m.id,m.content_version,?::text FROM available_memories m
      WHERE m.kind NOT IN ('access','working','profile','habit_sample','source_quote')
      AND (m.expires IS NULL OR m.expires>?) AND NOT EXISTS(SELECT 1 FROM memory_embeddings e WHERE
        e.memory_id=m.id AND e.model_id=? AND e.content_version=m.content_version)
      AND NOT EXISTS(SELECT 1 FROM memory_tasks j WHERE j.id='encode/'||m.id||'/'||m.content_version||'/'||?::text)
      ORDER BY m.ordinal LIMIT ? ON CONFLICT DO NOTHING`,[encoder.model,encoder.model,Date.now(),encoder.model,encoder.model,n.indexRecords]);
    return all<{id:string;body:string;content_version:number;job:string}>(`WITH picked AS (
      SELECT j.id AS job,m.id,m.body,m.content_version FROM memory_tasks j JOIN available_memories m
        ON j.object_id=m.id AND j.input_version=m.content_version AND j.algorithm=?
      WHERE j.kind='embed' AND (j.status='ready' OR (j.status='leased' AND j.lease_until<=now()))
      AND (m.expires IS NULL OR m.expires>?) ORDER BY j.created LIMIT ? FOR UPDATE OF j SKIP LOCKED)
      UPDATE memory_tasks j SET token=?,status='leased',lease_until=now()+interval '2 minutes',attempts=attempts+1
      FROM picked p WHERE j.id=p.job RETURNING p.*`,encoder.model,Date.now(),n.indexRecords,token);
  });
  let saved=0;
  for (let i=0;i<rows.length;i+=n.embeddingBatch) {
    const group=rows.slice(i,i+n.embeddingBatch);
    const vectors=await encoder.encode(group.map(r=>r.body.slice(0,n.indexedChars)));
    if (vectors.length!==group.length) throw Error("编码批次条数不符");
    await transaction(async () => {
      for (const [j,row] of group.entries()) {
        const written=await one(`INSERT INTO memory_embeddings(memory_id,model_id,embedding,body_digest,content_version)
          SELECT m.id,?,?::vector(512),?,m.content_version FROM available_memories m JOIN memory_tasks t ON t.id=?
          WHERE m.id=? AND m.content_version=? AND t.token=? AND t.lease_until>now() FOR SHARE OF m
          ON CONFLICT(memory_id,model_id) DO UPDATE SET embedding=excluded.embedding,body_digest=excluded.body_digest,
            content_version=excluded.content_version RETURNING memory_id`,encoder.model,vectorLiteral(vectors[j]),
          createHash("sha256").update(row.body).digest("hex"),row.job,row.id,row.content_version,token);
        if (written) saved++;
        await query("UPDATE memory_tasks SET status=?,token=NULL,lease_until=NULL WHERE id=? AND token=?",
          [written?"done":"stale",row.job,token]);
      }
    });
  }
  return saved;
}

export type TimeRange = {from:number;until:number;observed:boolean};
export async function semanticHits(scopes:string[], cue:string, excludeIds:string[]=[], kind?:"style",
                                   range?:TimeRange, now=Date.now()) {
  const encoder=env.WHALE_MEMORY_EMBED;
  if (!encoder || !cue.trim() || !scopes.length) return [];
  const n=numbers.read(await currentOverrides());
  let encoded: string;
  try {
    const [vector]=await timeMemory("encode",encoder.encode([cue.slice(0,n.queryChars)],true));
    encoded=vectorLiteral(vector);
  } catch (error) {
    console.error(JSON.stringify({operation:"memory_encode",reason:failureReason(error)}));
    return [];
  }
  const column=range?.observed?"observed_at":"occurred_at";
  const rows=await timeMemory("vector",all<Memory & {score:number}>(`SELECT m.*, 1-(e.embedding <=> $1::vector(512)) AS score
    FROM memory_embeddings e JOIN recallable_memories m ON m.id=e.memory_id AND m.content_version=e.content_version
    WHERE e.model_id=$2 AND m.scope=ANY($3::text[]) AND m.id<>ALL($4::text[]) AND (m.expires IS NULL OR m.expires>$5)
      AND ${kind==="style"?"m.kind='style'":"m.kind<>'style'"} AND ($6::timestamptz IS NULL OR m.${column}>=$6 AND m.${column}<$7)
    ORDER BY e.embedding <=> $1::vector(512),m.id LIMIT $8`,encoded,encoder.model,scopes,excludeIds,now,
    range?new Date(range.from):null,range?new Date(range.until):null,Math.max(48,n.memoryCount)));
  return rows.filter(row=>row.score>=n.memorySimilarity).map(memory=>({memory,score:memory.score}));
}
