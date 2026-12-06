-- Run in the original archive shell after stopping writers. Redirect stdout to rows.jsonl.
.bail on
.headers off
.mode list
BEGIN;
SELECT json_object('table','activities','rows',json_group_array(json_object(
  'id',"id", 'made',"made", 'until',"until", 'visibility',"visibility", 'detail',"detail", 'ordinal',rowid))) FROM "activities";
SELECT json_object('table','art_jobs','rows',json_group_array(json_object(
  'id',"id", 'scope',"scope", 'peer',"peer", 'origin',"origin", 'work',"work", 'idea',"idea", 'style',"style", 'reference',"reference", 'state',"state", 'made',"made", 'due',"due", 'attempts',"attempts", 'lease',"lease", 'art',"art", 'detail',"detail", 'promise_id',"promise_id", 'ordinal',rowid))) FROM "art_jobs";
SELECT json_object('table','chat_images','rows',json_group_array(json_object(
  'id',"id", 'message',"message", 'part',"part", 'quoted',"quoted", 'mime',"mime", 'bytes',CASE WHEN "bytes" IS NOT NULL THEN hex("bytes") END))) FROM "chat_images";
SELECT json_object('table','cabin_items','rows',json_group_array(json_object(
  'id',"id", 'type',"type", 'body',"body", 'source',"source", 'source_id',"source_id", 'ordinal',rowid))) FROM "cabin_items";
SELECT json_object('table','cabin_previews','rows',json_group_array(json_object(
  'id',"id", 'item',"item", 'action',"action", 'base',"base", 'behavior',"behavior", 'args',"args"))) FROM "cabin_previews";
SELECT json_object('table','cabin_requests','rows',json_group_array(json_object(
  'id',"id", 'fingerprint',"fingerprint", 'outcome',"outcome"))) FROM "cabin_requests";
SELECT json_object('table','cabin_types','rows',json_group_array(json_object(
  'id',"id", 'definition',"definition"))) FROM "cabin_types";
SELECT json_object('table','channel_state','rows',json_group_array(json_object(
  'id',"id", 'value',"value", 'ordinal',rowid))) FROM "channel_state";
SELECT json_object('table','deliveries','rows',json_group_array(json_object(
  'id',"id", 'state',"state", 'attempt',"attempt", 'next_try',"next_try", 'token',"token"))) FROM "deliveries";
SELECT json_object('table','drawings','rows',json_group_array(json_object(
  'id',"id", 'made',"made", 'scope',"scope", 'title',"title", 'svg',"svg", 'png',CASE WHEN "png" IS NOT NULL THEN hex("png") END, 'ordinal',rowid))) FROM "drawings";
SELECT json_object('table','life_bookmarks','rows',json_group_array(json_object(
  'id',"id", 'scope',"scope", 'title',"title", 'source',"source", 'question',"question", 'position',"position", 'continuation',"continuation", 'level',"level", 'ordinal',rowid))) FROM "life_bookmarks";
SELECT json_object('table','life_events','rows',json_group_array(json_object(
  'id',"id", 'kind',"kind", 'ref',"ref", 'scope',"scope", 'at',"at", 'detail',"detail", 'noticed',"noticed", 'session',"session", 'ordinal',rowid))) FROM "life_events";
SELECT json_object('table','life_log','rows',json_group_array(json_object(
  'seq',"seq", 'session',"session", 'at',"at", 'kind',"kind", 'scope',"scope", 'data',"data"))) FROM "life_log";
SELECT json_object('table','life_passages','rows',json_group_array(json_object(
  'book',"book", 'part',"part", 'body',"body", 'duration',"duration"))) FROM "life_passages";
SELECT json_object('table','life_serial','rows',json_group_array(json_object(
  'prefix',"prefix", 'value',"value"))) FROM "life_serial";
SELECT json_object('table','life_sessions','rows',json_group_array(json_object(
  'id',"id", 'opened',"opened", 'persona',"persona", 'ended',"ended", 'reason',"reason", 'handoff',"handoff", 'memory_cursor',"memory_cursor", 'recycled',"recycled", 'ordinal',rowid))) FROM "life_sessions";
SELECT json_object('table','memories','rows',json_group_array(json_object(
  'id',"id", 'made',"made", 'scope',"scope", 'kind',"kind", 'body',"body", 'source',"source", 'evidence',"evidence", 'due',"due", 'resolved',"resolved", 'topic',"topic", 'quote',"quote", 'closed_by',"closed_by", 'hidden',"hidden", 'category',"category", 'expires',"expires", 'details',"details", 'ordinal',rowid))) FROM "memories";
SELECT json_object('table','memory_rules','rows',json_group_array(json_object(
  'id',"id", 'scope',"scope", 'topic',"topic", 'mode',"mode", 'made',"made", 'terms',"terms"))) FROM "memory_rules";
SELECT json_object('table','memory_vectors','rows',json_group_array(json_object(
  'id',"id", 'model',"model", 'vector',CASE WHEN "vector" IS NOT NULL THEN hex("vector") END))) FROM "memory_vectors";
SELECT json_object('table','messages','rows',json_group_array(json_object(
  'id',"id", 'peer',"peer", 'made',"made", 'side',"side", 'body',"body", 'art',"art", 'reply_to',"reply_to", 'voice',"voice", 'batch_id',"batch_id", 'seq',"seq", 'handled_at',"handled_at", 'reviewed',"reviewed", 'image_count',"image_count", 'qq_index',"qq_index", 'quoted_ref',"quoted_ref", 'quoted_text',"quoted_text", 'withheld',"withheld", 'withdrawn',"withdrawn", 'ordinal',rowid))) FROM "messages";
SELECT json_object('table','play_saves','rows',json_group_array(json_object(
  'id',"id", 'kind',"kind", 'updated',"updated", 'position',"position", 'ordinal',rowid))) FROM "play_saves";
SELECT json_object('table','daily_posts','rows',json_group_array(json_object(
  'day',"day", 'resident',"resident", 'made',"made", 'body',"body", 'evidence',"evidence", 'sources',"sources", 'ordinal',rowid))) FROM "daily_posts";
SELECT json_object('table','reply_turns','rows',json_group_array(json_object(
  'id',"id", 'scope',"scope", 'made',"made", 'status',"status", 'details',"details", 'ordinal',rowid))) FROM "reply_turns";
SELECT json_object('table','resident','rows',json_group_array(json_object(
  'id',"id", 'state',"state", 'revision',"revision", 'lease',"lease", 'lease_until',"lease_until", 'budget_day',"budget_day", 'calls',"calls"))) FROM "resident";
SELECT json_object('table','agent_versions','rows',json_group_array(json_object(
  'id',"id", 'name',"name", 'made',"made", 'value',"value", 'parent',"parent", 'ordinal',rowid))) FROM "agent_versions";
SELECT json_object('table','site_editions','rows',json_group_array(json_object(
  'id',"id", 'parent',"parent", 'made',"made", 'document',"document", 'ordinal',rowid))) FROM "site_editions";
SELECT json_object('table','model_usage','rows',json_group_array(json_object(
  'id',"id", 'made',"made", 'task',"task", 'model',"model", 'status',"status", 'elapsed',"elapsed", 'input',"input", 'output',"output", 'cost',"cost"))) FROM "model_usage";
SELECT json_object('table','work_steps','rows',json_group_array(json_object(
  'id',"id", 'work',"work", 'made',"made", 'body',"body", 'evidence',"evidence", 'art',"art", 'url',"url", 'level',"level", 'ordinal',rowid))) FROM "work_steps";
SELECT json_object('table','works','rows',json_group_array(json_object(
  'id',"id", 'scope',"scope", 'title',"title", 'kind',"kind", 'state',"state", 'made',"made", 'updated',"updated", 'next',"next", 'ordinal',rowid))) FROM "works";
COMMIT;
