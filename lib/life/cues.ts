import { all } from "../../db/connection";
import type { SourceRefs } from "./context";

// Normalize common precipitation phrases to the same key as the corresponding day.
export const cueKey = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/下([雨雪])天?/gu,"$1天");
export type AssociationHit = {id:string;body:string;content_version:number;association_id:number;evidence:string};
export async function associated(scopes:string[], current:string, previous="", now=Date.now()) {
  if (!current.trim()) return [];
  // Only cues registered for this audience enter the recognition dictionary.
  const fresh=cueKey(current), both=[fresh,cueKey(previous)];
  const dictionary=await all<{cue:string}>(`SELECT DISTINCT unnest(cue_keys) AS cue FROM memory_associations
    WHERE enabled AND scope=ANY(?::text[])`,scopes);
  const currentKeys=dictionary.filter(r=>fresh.includes(r.cue)).map(r=>r.cue);
  if (!currentKeys.length) return [];
  const keys=dictionary.filter(r=>both.some(text=>text.includes(r.cue))).map(r=>r.cue);
  return all<AssociationHit>(`SELECT m.id,m.body,m.content_version,a.id AS association_id,support.evidence
    FROM memory_associations a JOIN recallable_memories m ON m.id=a.target_memory_id
    CROSS JOIN LATERAL (SELECT jsonb_object_agg(e.source_id,e.source_version) AS evidence,
      bool_or(e.direct) AS direct,count(DISTINCT nullif(e.experience,'')) AS experiences
      FROM memory_association_sources e JOIN sources s ON s.id=e.source_id AND s.version=e.source_version
      WHERE e.association_id=a.id AND s.status='active' AND scope_allows(a.scope,s.scope)) support
    WHERE a.enabled AND a.target_version=m.content_version AND a.scope=ANY($1::text[]) AND m.scope=ANY($1::text[]) AND (m.expires IS NULL OR m.expires>$2)
      AND a.cue_keys <@ $3::text[] AND a.cue_keys && $4::text[]
      AND (support.direct OR support.experiences>=2)
    ORDER BY support.direct DESC,cardinality(a.cue_keys) DESC,a.id LIMIT 48`,
    scopes,now,keys,currentKeys);
}
export function associationRefs(hit: AssociationHit): SourceRefs {
  return {...JSON.parse(hit.evidence),["memory:"+hit.id]:hit.content_version};
}
