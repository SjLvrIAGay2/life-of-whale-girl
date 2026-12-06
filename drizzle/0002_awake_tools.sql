CREATE TABLE cabin_names (id text PRIMARY KEY, target text);
CREATE TABLE cabin_counters (type text PRIMARY KEY, value numeric NOT NULL CHECK(value>=0));
CREATE TABLE cabin_roles (role text PRIMARY KEY, item text NOT NULL UNIQUE);
CREATE TABLE cabin_slots (parent text NOT NULL, slot int NOT NULL, child text, PRIMARY KEY(parent,slot));
DO $$
DECLARE duplicates record;
BEGIN
  SELECT source,source_id,array_agg(id ORDER BY ordinal) AS items INTO duplicates FROM cabin_items
    WHERE source IS NOT NULL GROUP BY source,source_id HAVING count(*)>1 LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'conflicting cabin source %/% on items %',duplicates.source,duplicates.source_id,duplicates.items; END IF;
END $$;
CREATE UNIQUE INDEX cabin_source ON cabin_items(source,source_id) WHERE source IS NOT NULL;
ALTER TABLE cabin_items ADD COLUMN version bigint NOT NULL DEFAULT 1;
ALTER TABLE cabin_requests ADD COLUMN fingerprint_version integer NOT NULL DEFAULT 1;
ALTER TABLE life_events ADD COLUMN device text, ADD COLUMN installation text, ADD COLUMN heard bigint;
ALTER TABLE life_bookmarks ADD COLUMN site text, ADD COLUMN material_id text, ADD COLUMN video_part integer, ADD COLUMN evidence jsonb NOT NULL DEFAULT '{}';
CREATE UNIQUE INDEX life_decision ON life_log(session, ((data->>'turn')::integer)) WHERE kind='turn' AND data ? 'turn';

-- A legacy store can contain linked rows before the first resident row exists.
INSERT INTO cabin_names SELECT id,NULL FROM cabin_items;
INSERT INTO cabin_counters
  SELECT m[1],max(m[2]::numeric) FROM cabin_names
  CROSS JOIN LATERAL regexp_match(id,'^([a-z][a-z0-9_-]{0,47})-([1-9][0-9]*)$') m WHERE m[1] IS NOT NULL GROUP BY m[1];

-- The same reservation survives deletion. Names include aliases of other types.
CREATE FUNCTION cabin_allocate(kind text, expected text DEFAULT NULL) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n numeric; candidate text;
BEGIN
  IF kind !~ '^[a-z][a-z0-9_-]{0,47}$' OR kind IN ('constructor','toString','valueOf') THEN
    RAISE EXCEPTION 'invalid cabin type %',kind;
  END IF;
  INSERT INTO cabin_counters VALUES(kind,0) ON CONFLICT DO NOTHING;
  SELECT value INTO n FROM cabin_counters WHERE type=kind FOR UPDATE;
  LOOP
    n:=n+1; candidate:=kind||'-'||n::text;
    INSERT INTO cabin_names VALUES(candidate,candidate) ON CONFLICT DO NOTHING;
    EXIT WHEN FOUND;
  END LOOP;
  IF expected IS NOT NULL AND expected<>candidate THEN RAISE EXCEPTION '物件编号已变化，请重新选择'; END IF;
  UPDATE cabin_counters SET value=n WHERE type=kind;
  RETURN candidate;
END $$;

CREATE OR REPLACE FUNCTION cabin_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text:=TG_ARGV[0]; item_type text:=kind; instance text;
BEGIN
  IF current_setting('whale.importing',true)='on' OR EXISTS(
    SELECT 1 FROM cabin_items WHERE source=kind AND source_id=NEW.id) THEN RETURN NEW; END IF;
  IF kind='game' THEN item_type:=CASE WHEN NEW.kind='gomoku' THEN 'board' ELSE 'puzzle' END; END IF;
  instance:=cabin_allocate(item_type);
  INSERT INTO cabin_items(id,type,body,source,source_id) VALUES(instance,item_type,
    coalesce((SELECT jsonb_build_object('initial',definition) FROM cabin_types WHERE id=item_type),'{}'),kind,NEW.id);
  RETURN NEW;
END $$;
CREATE FUNCTION cabin_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.version:=OLD.version+1; RETURN NEW; END $$;
CREATE TRIGGER cabin_version BEFORE UPDATE OF body,type,source,source_id ON cabin_items FOR EACH ROW
  WHEN ((OLD.body,OLD.type,OLD.source,OLD.source_id) IS DISTINCT FROM (NEW.body,NEW.type,NEW.source,NEW.source_id))
  EXECUTE FUNCTION cabin_version();

CREATE FUNCTION cabin_mail_device() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='mail' AND current_setting('whale.importing',true) IS DISTINCT FROM 'on' THEN
    SELECT item INTO NEW.device FROM cabin_roles WHERE role='phone';
    SELECT id INTO NEW.installation FROM cabin_items WHERE body#>>'{at,parent}'=NEW.device
      AND body#>>'{at,region}'='apps' AND type='qq' ORDER BY ordinal LIMIT 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cabin_mail_device BEFORE INSERT ON life_events FOR EACH ROW EXECUTE FUNCTION cabin_mail_device();

-- Structured tool bindings are internal. A retracted source also invalidates its option set.
ALTER FUNCTION redact_frame(text,jsonb,text) RENAME TO redact_frame_v1;
CREATE FUNCTION redact_frame(typ text,body jsonb,source_id text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT redact_frame_v1(typ,body-'bindings',source_id)
$$;
ALTER FUNCTION redact_receipt(jsonb,text) RENAME TO redact_receipt_v1;
CREATE FUNCTION redact_receipt(d jsonb,source_id text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT redact_receipt_v1(d-'candidates'-'modelArgs',source_id)
$$;
ALTER FUNCTION project_context_part(text,jsonb,jsonb,text) RENAME TO project_context_part_v1;
CREATE FUNCTION project_context_part(typ text,body jsonb,evidence jsonb,view_scope text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT project_context_part_v1(typ,CASE WHEN view_scope IS NULL THEN body
    WHEN typ='log' THEN jsonb_set(body,'{data}',(body->'data')-'candidates')
    ELSE body-'bindings' END,evidence,view_scope)
$$;

DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT * FROM (VALUES ('cabin_names','''id'''),('cabin_counters','''type'''),
    ('cabin_roles','''role'''),('cabin_slots','''parent'',''slot''')) AS t(name,keys) LOOP
    EXECUTE format('CREATE TRIGGER lock_business_write BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION whale_write_lock()',r.name);
    EXECUTE format('CREATE TRIGGER journal_business_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION journal_change(%s)',r.name,r.keys);
  END LOOP;
END $$;

CREATE VIEW visible_drawings AS SELECT d.* FROM drawings d WHERE NOT EXISTS (SELECT 1 FROM work_steps s JOIN works owner ON owner.id=s.work
    WHERE s.art=d.id AND (owner.state='hidden' OR (s.level IS DISTINCT FROM 'reference' AND owner.scope<>d.scope)))
    AND NOT EXISTS (SELECT 1 FROM art_jobs j JOIN works owner ON owner.id=j.work WHERE j.art=d.id AND owner.state='hidden')
    AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.source='/picture/'||d.id AND m.hidden=1);

-- Drop the invalid page and everything reached through it, also on background devices.
CREATE FUNCTION cabin_forget_pages() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pages jsonb; entry record; invalid bigint; changed boolean:=false;
BEGIN
  SELECT state->'appPages' INTO pages FROM resident WHERE id='whale' AND state ? 'appPages' FOR UPDATE;
  IF pages IS NULL THEN RETURN NEW; END IF;
  FOR entry IN SELECT * FROM jsonb_each(pages) LOOP
    SELECT min(n) INTO invalid FROM jsonb_array_elements(entry.value) WITH ORDINALITY p(page,n)
    WHERE (page->'refs') ? NEW.id AND (NEW.status<>'active' OR (page->'refs'->>NEW.id)::int<>NEW.version);
    IF invalid IS NOT NULL THEN
      changed:=true;
      IF invalid=1 THEN pages:=pages-entry.key;
      ELSE pages:=jsonb_set(pages,ARRAY[entry.key],(SELECT jsonb_agg(page ORDER BY n)
        FROM jsonb_array_elements(entry.value) WITH ORDINALITY p(page,n) WHERE n<invalid)); END IF;
    END IF;
  END LOOP;
  IF changed THEN UPDATE resident SET state=jsonb_set(state,'{appPages}',pages),revision=revision+1 WHERE id='whale'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cabin_forget_pages AFTER UPDATE OF version,status ON sources FOR EACH ROW
WHEN (OLD.version IS DISTINCT FROM NEW.version OR OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION cabin_forget_pages();
