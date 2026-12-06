import { stmt } from "./connection";

export type Memory = {
  id: string;
  made: number;
  occurred_at?: Date;
  observed_at?: Date;
  content_version?: number;
  time_basis?: string;
  scope: string;
  kind: string;
  body: string;
  source: string;
  evidence: string;
  due: number | null;
  resolved: number;
  topic?: string | null;
  quote?: string | null;
  closed_by?: string | null;
  hidden?: number;
  category?: string | null;
  expires?: number | null;
  details?: string | null;
};

export function memory(
  m: Partial<Memory> & Pick<Memory, "scope" | "kind" | "body">,
  now: number,
) {
  const row: Memory = {
    id: crypto.randomUUID(),
    made: now,
    source: "",
    evidence: "[]",
    due: null,
    resolved: 0,
    ...m,
  };
  return {
    row,
    write: stmt(
      "INSERT INTO memories(id,made,scope,kind,body,source,evidence,due,resolved,topic,quote,closed_by,category,expires,details) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      row.id,
      row.made,
      row.scope,
      row.kind,
      row.body,
      row.source,
      row.evidence,
      row.due,
      row.resolved,
      row.topic ?? null, row.quote ?? null, row.closed_by ?? null,
      row.category ?? null, row.expires ?? null, row.details ?? null,
    ),
  };
}
