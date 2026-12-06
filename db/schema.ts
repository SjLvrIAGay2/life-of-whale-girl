import { sql } from "drizzle-orm";
import { primaryKey, check, numeric, bigint, bigserial, boolean, customType, index, integer, jsonb, pgTable, timestamp, uuid, vector, text, uniqueIndex } from "drizzle-orm/pg-core";

const millis = (name: string) => bigint(name, {mode: "number"});
const serial = (name: string) => bigserial(name, {mode: "number"});
const bytes = customType<{data: Buffer}>({dataType: () => "bytea"});
const instant = (name: string) => timestamp(name, {withTimezone: true});
const fts = customType<{data: string}>({dataType: () => "tsvector"});

export const resident = pgTable("resident", {
  id: text("id").primaryKey(),
  state: jsonb("state").notNull(),
  revision: integer("revision").notNull(),
  lease: text("lease"),
  leaseUntil: millis("lease_until").notNull().default(0),
  budgetDay: text("budget_day").notNull().default(""),
  calls: integer("calls").notNull().default(0),
});
export const memories = pgTable(
  "memories",
  {
    id: text("id").primaryKey(),
    made: millis("made").notNull(),
    scope: text("scope").notNull(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    source: text("source").notNull(),
    evidence: jsonb("evidence").notNull(),
    due: millis("due"),
    resolved: integer("resolved").notNull().default(0),
    topic: text("topic"),
    quote: text("quote"),
    closedBy: text("closed_by"),
    hidden: integer("hidden").notNull().default(0),
    category: text("category"),
    expires: millis("expires"),
    details: jsonb("details"),
    ordinal: serial("ordinal"),
    occurredAt: instant("occurred_at").notNull(),
    observedAt: instant("observed_at").notNull(),
    recordedAt: instant("recorded_at").notNull().defaultNow(),
    timeBasis: text("time_basis").notNull().default("record"),
    contentVersion: integer("content_version").notNull().default(1),
    searchDocument: fts("search_document").notNull(),
    tokenizerVersion: integer("tokenizer_version").notNull().default(1),
  },
  (t) => [index("memory_by_scope").on(t.scope, t.made), index("memory_occurred").on(t.scope,t.occurredAt,t.id),
    index("memory_observed").on(t.scope,t.observedAt,t.id), index("memory_words").using("gin",t.searchDocument),
    index("memory_due").on(t.scope,t.due).where(sql`kind='promise' AND resolved=0 AND hidden=0`), index("memory_topic").on(t.scope,t.kind,t.topic,t.made)],
);
export const posts = pgTable("daily_posts", {
  day: text("day").primaryKey(),
  resident: text("resident").notNull(),
  made: millis("made").notNull(),
  body: text("body").notNull(),
  evidence: jsonb("evidence").notNull(),
  sources: jsonb("sources").notNull(),
  ordinal: millis("ordinal").notNull().default(0),
});
export const drawings = pgTable("drawings", {
  id: text("id").primaryKey(),
  made: millis("made").notNull(),
  scope: text("scope").notNull(),
  title: text("title").notNull(),
  svg: text("svg").notNull(),
  png: bytes("png"),
  ordinal: millis("ordinal").notNull().default(0),
});
export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    peer: text("peer").notNull(),
    made: millis("made").notNull(),
    side: text("side").notNull(),
    body: text("body").notNull(),
    art: text("art"),
    replyTo: text("reply_to"),
    voice: integer("voice").notNull().default(0),
    batchId: text("batch_id"),
    seq: integer("seq").notNull().default(1),
    handledAt: millis("handled_at"),
    reviewed: integer("reviewed").notNull().default(0),
    imageCount: integer("image_count").notNull().default(0),
    qqIndex: text("qq_index"),
    quotedRef: text("quoted_ref"),
    quotedText: text("quoted_text"),
    withheld: integer("withheld").notNull().default(0),
    withdrawn: integer("withdrawn").notNull().default(0),
    ordinal: serial("ordinal"),
    platformAt: instant("platform_at"),
  },
  (t) => [
    index("peer_messages").on(t.peer, t.made),
    uniqueIndex("messages_reply_part").on(t.replyTo, t.seq),
    index("messages_unread").on(t.side, t.handledAt, t.peer, t.made),
    index("messages_batch").on(t.batchId, t.seq),
    index("messages_qq_index").on(t.peer, t.qqIndex),
  ],
);
export const settings = pgTable(
  "agent_versions",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    made: millis("made").notNull(),
    value: text("value").notNull(),
    parent: text("parent"),
    ordinal: serial("ordinal"),
  },
  (t) => [index("version_by_name").on(t.name, t.made)],
);
export const channels = pgTable("channel_state", {
  id: text("id").primaryKey(),
  value: text("value").notNull(),
  ordinal: serial("ordinal"),
});
export const deliveries = pgTable("deliveries", {
  id: text("id").primaryKey(),
  state: text("state").notNull(),
  attempt: integer("attempt").notNull(),
  nextTry: millis("next_try").notNull().default(0),
  token: text("token"),
});

export const memoryRules = pgTable("memory_rules", {
  id: text("id").primaryKey(), scope: text("scope").notNull(), topic: text("topic").notNull(),
  mode: text("mode").notNull(), made: millis("made").notNull(), terms: jsonb("terms").notNull(),
}, t => [index("rules_by_scope").on(t.scope,t.topic)]);
export const attachments = pgTable("chat_images", {
  id: text("id").primaryKey(), message: text("message").notNull().references(()=>messages.id,{onDelete:"cascade"}),
  part: integer("part").notNull(), quoted: integer("quoted").notNull().default(0),
  mime: text("mime").notNull(), bytes: bytes("bytes").notNull(),
}, t=>[uniqueIndex("images_by_message").on(t.message,t.quoted,t.part)]);
export const works = pgTable("works", {
  id: text("id").primaryKey(), scope: text("scope").notNull(), title: text("title").notNull(),
  kind: text("kind").notNull(), state: text("state").notNull(), made: millis("made").notNull(),
  updated: millis("updated").notNull(), next: text("next").notNull(),
  ordinal: serial("ordinal"),
}, t=>[index("works_by_scope").on(t.scope,t.updated)]);
export const workSteps = pgTable("work_steps", {
  id: text("id").primaryKey(), work: text("work").notNull().references(()=>works.id,{onDelete:"cascade"}),
  made: millis("made").notNull(), body: text("body").notNull(), evidence: text("evidence"),
  art: text("art"), url: text("url"), level: text("level"),
  ordinal: millis("ordinal").notNull().default(0),
}, t=>[index("steps_by_work").on(t.work,t.made)]);
export const artJobs = pgTable("art_jobs", {
  id: text("id").primaryKey(), scope: text("scope").notNull(), peer: text("peer"), origin: text("origin"),
  work: text("work"), idea: text("idea").notNull(), style: text("style").notNull(), reference: text("reference"),
  state: text("state").notNull(), made: millis("made").notNull(), due: millis("due").notNull(),
  attempts: integer("attempts").notNull().default(0), lease: text("lease"), art: text("art"), detail: text("detail"),
  promiseId: text("promise_id"),
  ordinal: serial("ordinal"),
}, t=>[index("art_jobs_due").on(t.state,t.due)]);
export const replyTurns = pgTable("reply_turns", {
  id: text("id").primaryKey(), scope: text("scope").notNull(), made: millis("made").notNull(),
  status: text("status").notNull(), details: jsonb("details").notNull(),
  ordinal: serial("ordinal"),
}, t=>[index("turns_by_time").on(t.made)]);
export const usage = pgTable("model_usage", {
  id: text("id").primaryKey(), made: millis("made").notNull(), task: text("task").notNull(), model: text("model").notNull(),
  status: text("status").notNull(), elapsed: integer("elapsed").notNull(),
  input: integer("input"), output: integer("output"), cost: text("cost"),
}, t=>[index("usage_by_time").on(t.made,t.task)]);

export const playSaves = pgTable("play_saves", {
  id: text("id").primaryKey(), kind: text("kind").notNull(), updated: millis("updated").notNull(), position: jsonb("position").notNull(),
  ordinal: serial("ordinal"),
});
export const activities = pgTable("activities", {
  id: text("id").primaryKey(), made: millis("made").notNull(), until: millis("until").notNull(),
  visibility: text("visibility").notNull(), detail: jsonb("detail").notNull(),
  ordinal: millis("ordinal").notNull().default(0),
}, t => [index("activities_by_time").on(t.made)]);
export const siteEditions = pgTable("site_editions", {
  id: text("id").primaryKey(), parent: text("parent"), made: millis("made").notNull(), document: jsonb("document").notNull(),
  ordinal: serial("ordinal"),
});

export const cabinTypes = pgTable("cabin_types", {
  id: text("id").primaryKey(), definition: jsonb("definition").notNull(),
});
export const cabinNames = pgTable("cabin_names",{id:text("id").primaryKey(),target:text("target")});
export const cabinCounters = pgTable("cabin_counters",{type:text("type").primaryKey(),value:numeric("value").notNull()},t=>[check("cabin_counters_value_check",sql`${t.value}>=0`)]);
export const cabinRoles = pgTable("cabin_roles",{role:text("role").primaryKey(),item:text("item").notNull().unique()});
export const cabinSlots = pgTable("cabin_slots",{parent:text("parent").notNull(),slot:integer("slot").notNull(),child:text("child")},t=>[primaryKey({columns:[t.parent,t.slot]})]);
export const cabinItems = pgTable("cabin_items", {
  id: text("id").primaryKey(), type: text("type").notNull(), body: jsonb("body").notNull(),
  source: text("source"), sourceId: text("source_id"), ordinal: serial("ordinal"),version:millis("version").notNull().default(1),
},t=>[uniqueIndex("cabin_source").on(t.source,t.sourceId).where(sql`${t.source} IS NOT NULL`)]);
export const cabinRequests = pgTable("cabin_requests", {
  fingerprintVersion:integer("fingerprint_version").notNull().default(1),
  id: text("id").primaryKey(), fingerprint: text("fingerprint").notNull(), outcome: jsonb("outcome").notNull(),
});
export const cabinPreviews = pgTable("cabin_previews", {
  id: text("id").primaryKey(), item: text("item").notNull(), action: text("action").notNull(),
  base: text("base"), behavior: text("behavior").notNull(), args: jsonb("args").notNull(),
});

export const lifeSessions = pgTable("life_sessions", {
  id: text("id").primaryKey(), opened: millis("opened").notNull(), persona: text("persona").notNull(),
  ended: millis("ended"), reason: text("reason"), handoff: jsonb("handoff"),
  memoryCursor: millis("memory_cursor").notNull().default(0), recycled: millis("recycled"),
  ordinal: serial("ordinal"),
  coverage: text("coverage").notNull().default("complete"),
}, t=>[uniqueIndex("life_one_awake").on(sql`(1)`).where(sql`${t.ended} IS NULL`)]);
export const lifeLog = pgTable("life_log", {
  seq: serial("seq").primaryKey(), session: text("session").notNull().references(()=>lifeSessions.id),
  at: millis("at").notNull(), kind: text("kind").notNull(), scope: text("scope").notNull(), data: jsonb("data").notNull(),
}, t=>[index("life_history").on(t.session,t.seq),uniqueIndex("life_decision").on(t.session,sql`((${t.data}->>'turn')::integer)`).where(sql`${t.kind}='turn' AND ${t.data} ? 'turn'`)]);
export const lifeEvents = pgTable("life_events", {
  id: text("id").primaryKey(), kind: text("kind").notNull(), ref: text("ref").notNull(), scope: text("scope").notNull(),
  at: millis("at").notNull(), detail: text("detail").notNull().default(""), noticed: millis("noticed"), session: text("session"),
  ordinal: serial("ordinal"),
  device:text("device"), installation:text("installation"),heard:millis("heard"),
}, t=>[index("life_unnoticed").on(t.noticed,t.at),index("life_event_target").on(t.kind,t.ref,t.at)]);
export const lifeBookmarks = pgTable("life_bookmarks", {
  id: text("id").primaryKey(), scope: text("scope").notNull(), title: text("title").notNull(), source: text("source").notNull(),
  question: text("question").notNull(), position: integer("position").notNull().default(0), continuation: text("continuation"), level: text("level").notNull(),
  site:text("site"),materialId:text("material_id"),videoPart:integer("video_part"),evidence:jsonb("evidence").notNull().default({}),
  ordinal: serial("ordinal"),
});
export const lifePassages = pgTable("life_passages", {
  book: text("book").notNull().references(()=>lifeBookmarks.id), part: integer("part").notNull(),
  body: text("body").notNull(), duration: integer("duration").notNull(),
}, t=>[primaryKey({columns:[t.book,t.part]}),check("life_positive_duration",sql`${t.duration}>0`)]);
export const lifeSerial = pgTable("life_serial", {
  prefix: text("prefix").primaryKey(), value: integer("value").notNull(),
});

export const sources = pgTable("sources", {
  id: text("id").primaryKey(), scope: text("scope").notNull(),
  version: integer("version").notNull().default(1), status: text("status").notNull().default("active"),
});
export const memorySources = pgTable("memory_sources", {
  memory: text("memory_id").notNull().references(() => memories.id, {onDelete:"cascade"}),
  source: text("source_id").notNull().references(() => sources.id),
  version: integer("source_version").notNull(),
}, t => [primaryKey({columns:[t.memory,t.source]}), index("memory_source_reverse").on(t.source,t.memory)]);
export const embeddings = pgTable("memory_embeddings", {
  memory: text("memory_id").notNull().references(() => memories.id,{onDelete:"cascade"}),
  model: text("model_id").notNull(), embedding: vector("embedding",{dimensions:512}).notNull(),
  digest: text("body_digest").notNull(), version: integer("content_version").notNull(),
}, t => [primaryKey({columns:[t.memory,t.model]})]);

export const frames = pgTable("life_context_frames", {
  seq: serial("frame_no").primaryKey(), session: text("session_id").notNull().references(() => lifeSessions.id),
  kind: text("kind").notNull(), scope: text("scope").notNull(), at: millis("at").notNull(),
  turn: integer("turn_no").notNull(), attempt: integer("attempt_no").notNull(),
  payload: jsonb("payload").notNull(), refs: jsonb("refs").notNull().default({}),
}, t=>[index("frames_by_session").on(t.session,t.seq)]);
export const snapshots = pgTable("life_context_snapshots", {
  session: text("session_id").primaryKey().references(() => lifeSessions.id),
  opened: millis("opened").notNull(), ended: millis("ended").notNull(), reason: text("reason").notNull(),
  lastSeq: millis("last_seq").notNull(), requests: integer("request_count").notNull(),
  parts: integer("part_count").notNull(), format: integer("format_version").notNull().default(1),
  coverage: text("coverage").notNull(), revision: integer("revision").notNull().default(1),
  checksum: text("checksum").notNull(),
});
export const snapshotParts = pgTable("life_context_snapshot_parts", {
  session: text("session_id").notNull().references(() => snapshots.session), part: millis("part_no").notNull(),
  kind: text("kind").notNull(), scope: text("scope").notNull(), at: millis("at").notNull(),
  turn: integer("turn_no").notNull(), attempt: integer("attempt_no").notNull(),
  payload: jsonb("payload").notNull(), refs: jsonb("refs").notNull(), checksum:text("checksum").notNull(),
}, t=>[primaryKey({columns:[t.session,t.part]})]);
export const contextSources = pgTable("life_context_sources", {
  session: text("session_id").notNull().references(() => lifeSessions.id),
  frame: millis("frame_no").notNull(), source:text("source_id").notNull().references(()=>sources.id),
  version: integer("source_version").notNull(),
}, t=>[primaryKey({columns:[t.session,t.frame,t.source]}),index("context_reverse").on(t.source,t.session,t.frame)]);

export const associations = pgTable("memory_associations", {
  id: serial("id").primaryKey(), scope: text("scope").notNull(), kind:text("kind").notNull(),
  cues:text("cue_keys").array().notNull(), target:text("target_memory_id").notNull().references(()=>memories.id),
  targetVersion:integer("target_version").notNull().default(1),
  enabled:boolean("enabled").notNull().default(false),
}, t=>[check("association_has_cues",sql`cardinality(cue_keys)>0`),
  uniqueIndex("association_identity").on(t.scope,t.kind,t.cues,t.target),index("association_cues").using("gin",t.cues)]);
export const associationSources = pgTable("memory_association_sources", {
  association:millis("association_id").notNull().references(()=>associations.id,{onDelete:"cascade"}),
  source:text("source_id").notNull().references(()=>sources.id), version:integer("source_version").notNull(),
  experience:text("experience").notNull(), quote:text("quote").notNull(), offset:integer("quote_offset").notNull(),
  direct:boolean("direct").notNull(),targetQuote:text("target_quote").notNull(),targetOffset:integer("target_offset").notNull(),
}, t=>[primaryKey({columns:[t.association,t.experience,t.source]}),index("association_source_reverse").on(t.source,t.association)]);
export const tasks = pgTable("memory_tasks", {
  id:text("id").primaryKey(), kind:text("kind").notNull(), session:text("session_id"), scope:text("scope").notNull(),
  progress:millis("progress").notNull().default(0), status:text("status").notNull().default("ready"),
  token:text("token"), sleep:text("sleep_id"), leaseUntil:instant("lease_until"), attempts:integer("attempts").notNull().default(0),
  objectId:text("object_id"),inputVersion:integer("input_version"),algorithm:text("algorithm"),
  result:jsonb("result"), created:instant("created").notNull().defaultNow(),
}, t=>[index("memory_task_queue").on(t.kind,t.status,t.leaseUntil,t.created),index("task_by_object").on(t.objectId,t.inputVersion,t.algorithm)]);
export const sleepReviewBudget = pgTable("sleep_review_budget",{
  sleepId:text("sleep_id").primaryKey(),calls:integer("calls").notNull(),tokens:integer("tokens").notNull(),
});
export const outgoingSources = pgTable("outgoing_sources",{
  message:text("message_id").notNull().references(()=>messages.id),source:text("source_id").notNull().references(()=>sources.id),
  version:integer("source_version").notNull(),
},t=>[primaryKey({columns:[t.message,t.source]}),index("outgoing_reverse").on(t.source,t.message)]);
export const saveImports=pgTable("save_imports",{
  digest:text("digest").primaryKey(),boundary:jsonb("boundary").notNull(),manifest:jsonb("manifest").notNull(),
});
export const importReview=pgTable("import_review",{
  memory:text("memory_id").primaryKey().references(()=>memories.id),reason:text("reason").notNull(),
});
export const whaleStore=pgTable("whale_store",{
  singleton:boolean("singleton").primaryKey().default(true),id:uuid("id").notNull().defaultRandom(),
  position:millis("position").notNull().default(0),
},t=>[check("one_store",sql`${t.singleton}`)]);
export const whaleChanges=pgTable("whale_changes",{
  position:millis("position").primaryKey(),relation:text("relation").notNull(), key:jsonb("key").notNull(),
});
export const streamPositions = pgTable("publish_positions", {
  stream:text("stream").primaryKey(), position:millis("position").notNull(),
});
