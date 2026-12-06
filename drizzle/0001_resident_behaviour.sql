-- Published positions are allocated under a row lock held until commit. Imports supply the
-- original position. Updates to already published rows receive a new position.
CREATE FUNCTION assign_publish_position() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allocated bigint;
BEGIN
  INSERT INTO publish_positions AS p(stream,position) VALUES(TG_TABLE_NAME,greatest(1,NEW.ordinal))
    ON CONFLICT(stream) DO UPDATE SET position=CASE
      WHEN TG_OP='INSERT' AND NEW.ordinal>0 THEN greatest(p.position,NEW.ordinal) ELSE p.position+1 END
    RETURNING position INTO allocated;
  IF TG_OP<>'INSERT' OR NEW.ordinal=0 THEN NEW.ordinal:=allocated; END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['daily_posts','drawings','work_steps','activities'] LOOP
    EXECUTE format('CREATE TRIGGER publish_position BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION assign_publish_position()',t);
    EXECUTE format('CREATE UNIQUE INDEX ON %I(ordinal)',t);
  END LOOP;
END $$;

-- Channel settings may be opaque strings as well as JSON documents.
CREATE FUNCTION whale_json(value text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN RETURN value::jsonb; EXCEPTION WHEN invalid_text_representation THEN RETURN NULL; END $$;

CREATE FUNCTION canonical_scope(s text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT 'chat:'||c.value FROM channel_state c
    WHERE s LIKE 'chat:qq-%' AND c.id='friend/'||substr(s,6) AND c.value LIKE 'web-%'
    AND NOT EXISTS(SELECT 1 FROM channel_state d WHERE d.id LIKE 'friend/qq-%' AND d.value=c.value AND d.id<>c.id)),s)
$$;
CREATE FUNCTION scope_allows(view_scope text, source_scope text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT source_scope IN ('body','public') OR canonical_scope(view_scope)=canonical_scope(source_scope)
$$;

CREATE FUNCTION cabin_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text := TG_ARGV[0]; item_type text := kind;
BEGIN
  IF current_setting('whale.importing',true)='on' THEN RETURN NEW; END IF;
  IF kind='game' THEN item_type:=CASE WHEN NEW.kind='gomoku' THEN 'board' ELSE 'puzzle' END; END IF;
  INSERT INTO cabin_items(id,type,body,source,source_id)
    VALUES(kind||'/'||NEW.id,item_type,coalesce((SELECT jsonb_build_object('initial',definition)
      FROM cabin_types WHERE id=item_type),'{}'),kind,NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER cabin_work AFTER INSERT ON works FOR EACH ROW EXECUTE FUNCTION cabin_link('work');
CREATE TRIGGER cabin_picture AFTER INSERT ON drawings FOR EACH ROW EXECUTE FUNCTION cabin_link('picture');
CREATE TRIGGER cabin_game AFTER INSERT ON play_saves FOR EACH ROW EXECUTE FUNCTION cabin_link('game');

CREATE FUNCTION sync_plan_promise() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memories SET category=NEW.category,evidence=NEW.evidence,due=NEW.due,quote=NEW.quote,
    resolved=CASE WHEN NEW.category IN ('done','interrupted') THEN 1 ELSE 0 END,
    closed_by=CASE WHEN NEW.category IN ('done','interrupted') THEN NEW.id END
    WHERE kind='promise' AND scope='self' AND details->>'planId'=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER sync_plan AFTER UPDATE OF category,evidence,due,quote ON memories FOR EACH ROW
  WHEN (NEW.kind='day_plan' AND NEW.scope IN ('public','self')) EXECUTE FUNCTION sync_plan_promise();

CREATE FUNCTION memory_tokens(input text) RETURNS SETOF text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN run ~ '[㐀-鿿]' COLLATE "C" THEN substr(run,i,2) ELSE run END
  FROM (SELECT lower(hit[1]) AS run,n FROM regexp_matches(input COLLATE "C",'[㐀-鿿]+|[a-zA-Z0-9_]+','g')
    WITH ORDINALITY AS r(hit,n)) runs
  CROSS JOIN LATERAL generate_series(1,CASE WHEN run ~ '[㐀-鿿]' COLLATE "C" THEN greatest(1,length(run)-1) ELSE 1 END) i
  ORDER BY n,i
$$;
CREATE FUNCTION prepare_memory() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE msg messages;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT * INTO msg FROM messages WHERE id=NEW.source AND scope_allows(NEW.scope,'chat:'||peer);
    NEW.observed_at:=coalesce(NEW.observed_at,to_timestamp((CASE WHEN NEW.details->>'session' IS NOT NULL THEN NEW.made ELSE coalesce(msg.handled_at,NEW.made) END)/1000.0));
    NEW.occurred_at:=coalesce(NEW.occurred_at,msg.platform_at,to_timestamp(coalesce(msg.made,NEW.made)/1000.0));
    NEW.time_basis:=CASE WHEN msg.platform_at IS NOT NULL THEN 'platform' WHEN msg.side='in' THEN 'received'
      WHEN msg.id IS NOT NULL THEN 'action' ELSE NEW.time_basis END;
  ELSIF (NEW.body,NEW.quote,NEW.scope,NEW.evidence,NEW.source,NEW.hidden,NEW.details) IS DISTINCT FROM
        (OLD.body,OLD.quote,OLD.scope,OLD.evidence,OLD.source,OLD.hidden,OLD.details) THEN
    NEW.content_version:=OLD.content_version+1;
  END IF;
  NEW.search_document:=to_tsvector('simple',coalesce((SELECT string_agg(t,' ') FROM memory_tokens(
    concat_ws(' ',NEW.body,NEW.quote,NEW.topic,NEW.source)) t),''));
  RETURN NEW;
END $$;
CREATE TRIGGER memory_index BEFORE INSERT OR UPDATE ON memories FOR EACH ROW EXECUTE FUNCTION prepare_memory();

CREATE FUNCTION message_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE state text := CASE WHEN NEW.withdrawn=1 THEN 'withdrawn' WHEN NEW.withheld=1 THEN 'withheld' ELSE 'active' END;
BEGIN
  INSERT INTO sources AS s(id,scope,status) VALUES('message:'||NEW.id,'chat:'||NEW.peer,state)
  ON CONFLICT(id) DO UPDATE SET version=s.version+1,status=excluded.status,scope=excluded.scope
  WHERE (s.scope,s.status) IS DISTINCT FROM (excluded.scope,excluded.status)
     OR (TG_OP='UPDATE' AND (OLD.body,OLD.quoted_text) IS DISTINCT FROM (NEW.body,NEW.quoted_text));
  IF current_setting('whale.importing',true) IS DISTINCT FROM 'on' AND TG_OP='INSERT' AND NEW.side='in' AND NEW.peer LIKE 'qq-%' AND NEW.handled_at IS NULL THEN
    INSERT INTO life_events(id,kind,ref,scope,at,detail) VALUES('mail/'||NEW.id,'mail',NEW.id,'chat:'||NEW.peer,NEW.made,
      coalesce(((extract(epoch FROM NEW.platform_at)*1000)::bigint)::text,'')) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER message_source AFTER INSERT OR UPDATE OF body,quoted_text,withdrawn,withheld,peer ON messages
  FOR EACH ROW EXECUTE FUNCTION message_source();

CREATE FUNCTION object_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE audience text; visibility text:='active'; data jsonb;
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE sources SET status='withheld',version=version+1 WHERE id=TG_ARGV[0]||':'||OLD.id;
    RETURN OLD;
  END IF;
  data:=to_jsonb(NEW);
  IF TG_ARGV[0]='delivery' THEN SELECT 'chat:'||peer INTO audience FROM messages WHERE id=NEW.id;
  ELSIF TG_ARGV[0]='step' THEN SELECT scope INTO audience FROM works WHERE id=data->>'work';
  ELSE audience:=data->>'scope'; END IF;
  IF audience IS NULL THEN RETURN NEW; END IF;
  IF data->>'state' IN ('hidden','cancelled') THEN visibility:='withheld'; END IF;
  INSERT INTO sources AS s(id,scope,status) VALUES(TG_ARGV[0]||':'||NEW.id,audience,visibility)
    ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,status=excluded.status,version=s.version+1
    WHERE (s.scope,s.status) IS DISTINCT FROM (excluded.scope,excluded.status)
       OR (TG_ARGV[0]='step' AND TG_OP='UPDATE' AND data->>'body' IS DISTINCT FROM to_jsonb(OLD)->>'body');
  RETURN NEW;
END $$;
CREATE TRIGGER event_source AFTER INSERT OR UPDATE OF scope OR DELETE ON life_events FOR EACH ROW EXECUTE FUNCTION object_source('event');
CREATE TRIGGER drawing_source AFTER INSERT OR UPDATE OF scope OR DELETE ON drawings FOR EACH ROW EXECUTE FUNCTION object_source('drawing');
CREATE TRIGGER work_source AFTER INSERT OR UPDATE OF scope,state OR DELETE ON works FOR EACH ROW EXECUTE FUNCTION object_source('work');
CREATE TRIGGER book_source AFTER INSERT OR UPDATE OF scope OR DELETE ON life_bookmarks FOR EACH ROW EXECUTE FUNCTION object_source('book');
CREATE TRIGGER job_source AFTER INSERT OR UPDATE OF scope,state OR DELETE ON art_jobs FOR EACH ROW EXECUTE FUNCTION object_source('job');
CREATE TRIGGER step_source AFTER INSERT OR UPDATE OF work,body OR DELETE ON work_steps FOR EACH ROW EXECUTE FUNCTION object_source('step');
CREATE TRIGGER delivery_source AFTER INSERT OR DELETE ON deliveries FOR EACH ROW EXECUTE FUNCTION object_source('delivery');

CREATE FUNCTION source_candidate(ref text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT id FROM sources WHERE id=ANY(ARRAY[ref,'message:'||ref,'message:'||regexp_replace(ref,'^chat-(in|out)-',''),
    'log:'||ref,'event:'||ref,'memory:'||ref,'drawing:'||regexp_replace(ref,'^/picture/',''),'work:'||ref,'book:'||ref,'job:'||ref,'step:'||ref,'delivery:'||ref])
  ORDER BY CASE WHEN id=ref THEN -1 WHEN id LIKE 'message:%' THEN 0 WHEN id LIKE 'log:%' THEN 1 ELSE 2 END,id LIMIT 1
$$;
CREATE FUNCTION resolve_source(ref text, owner_scope text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT id FROM sources WHERE id=source_candidate(ref) AND scope_allows(owner_scope,scope)
$$;
CREATE FUNCTION normalize_association_cues() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.cue_keys:=ARRAY(SELECT DISTINCT btrim(k) COLLATE "C" FROM unnest(NEW.cue_keys) k
    WHERE k IS NOT NULL AND btrim(k)<>'' ORDER BY 1);
  IF cardinality(NEW.cue_keys)=0 THEN RAISE EXCEPTION '联想缺少必需线索'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER association_cues BEFORE INSERT OR UPDATE OF cue_keys ON memory_associations
  FOR EACH ROW EXECUTE FUNCTION normalize_association_cues();
CREATE FUNCTION link_memory() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent text; new_version integer := NEW.content_version;
BEGIN
  INSERT INTO sources AS s(id,scope,version,status) VALUES('memory:'||NEW.id,NEW.scope,new_version,
    CASE WHEN NEW.hidden=1 THEN 'withheld' ELSE 'active' END)
    ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,version=excluded.version,status=excluded.status
    WHERE (s.version,s.scope,s.status) IS DISTINCT FROM (excluded.version,excluded.scope,excluded.status);
  IF TG_OP='INSERT' OR (NEW.source,NEW.evidence,NEW.scope) IS DISTINCT FROM (OLD.source,OLD.evidence,OLD.scope) THEN
    DELETE FROM memory_sources WHERE memory_id=NEW.id;
    FOR parent IN SELECT DISTINCT source_candidate(v) FROM (
        SELECT NEW.source AS v UNION SELECT jsonb_array_elements_text(NEW.evidence)) refs WHERE v<>'' LOOP
      IF parent IS NULL THEN CONTINUE; END IF;
      IF parent='memory:'||NEW.id OR EXISTS(WITH RECURSIVE ancestry(id) AS (SELECT parent UNION
        SELECT m.source_id FROM ancestry a JOIN memory_sources m ON 'memory:'||m.memory_id=a.id)
        SELECT 1 FROM ancestry WHERE id='memory:'||NEW.id) THEN RAISE EXCEPTION 'cyclic memory provenance'; END IF;
      INSERT INTO memory_sources SELECT NEW.id,id,version FROM sources WHERE id=parent;
    END LOOP;
  END IF;
  IF NEW.hidden=0 AND (EXISTS(SELECT 1 FROM memory_sources ms JOIN sources s ON s.id=ms.source_id WHERE ms.memory_id=NEW.id
    AND (s.status<>'active' OR s.version<>ms.source_version OR NOT scope_allows(NEW.scope,s.scope)))
    OR EXISTS(SELECT 1 FROM (SELECT NEW.source v UNION SELECT jsonb_array_elements_text(NEW.evidence)) r
      WHERE v ~ '^(message|log|memory|drawing|work|event|book|job|step|delivery):' AND source_candidate(v) IS NULL)) THEN
    UPDATE memories SET hidden=1 WHERE id=NEW.id;
    RETURN NEW;
  END IF;
  IF TG_OP='INSERT' OR OLD.content_version<>new_version THEN
    DELETE FROM memory_embeddings WHERE memory_id=NEW.id;
    UPDATE memory_tasks SET status='stale',token=NULL,lease_until=NULL WHERE kind='embed' AND object_id=NEW.id AND input_version<>new_version;
    IF NEW.hidden=0 AND NEW.kind NOT IN ('access','working','profile','habit_sample','source_quote') THEN
      INSERT INTO memory_tasks(id,kind,scope,object_id,input_version,algorithm) VALUES('encode/'||NEW.id||'/'||new_version||'/bge-small-zh-v1.5-75c43b0-int8-cls','embed',NEW.scope,NEW.id,new_version,'bge-small-zh-v1.5-75c43b0-int8-cls') ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_sources_changed AFTER INSERT OR UPDATE ON memories FOR EACH ROW EXECUTE FUNCTION link_memory();

CREATE VIEW available_memories AS SELECT m.* FROM memories m WHERE m.hidden=0 AND NOT EXISTS(
  SELECT 1 FROM memory_sources ms JOIN sources s ON s.id=ms.source_id WHERE ms.memory_id=m.id
    AND (s.status<>'active' OR s.version<>ms.source_version OR NOT scope_allows(m.scope,s.scope)));
CREATE VIEW recallable_memories AS SELECT * FROM available_memories WHERE kind NOT IN ('profile','habit_sample','source_quote','historical')
  AND (kind NOT IN ('promise','followup','occasion') OR resolved=0);

CREATE FUNCTION refs_current(refs jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS(SELECT 1 FROM jsonb_each_text(refs) r LEFT JOIN sources s ON s.id=r.key
    WHERE s.id IS NULL OR s.status<>'active' OR s.version<>r.value::integer)
$$;
CREATE FUNCTION require_sources(refs jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM s.id FROM sources s JOIN jsonb_object_keys(refs) k ON s.id=k ORDER BY s.id FOR SHARE OF s;
  IF NOT refs_current(refs) THEN RAISE EXCEPTION '记忆出处已改变'; END IF;
END $$;
CREATE FUNCTION append_frame(sid text, typ text, audience text, stamp bigint, turn_id integer, attempt integer,
                             body jsonb, evidence jsonb) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE frame bigint;
BEGIN
  PERFORM id FROM life_sessions WHERE id=sid AND ended IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '清醒会话已经结束'; END IF;
  PERFORM require_sources(evidence);
  INSERT INTO life_context_frames(session_id,kind,scope,at,turn_no,attempt_no,payload,refs)
    VALUES(sid,typ,audience,stamp,turn_id,attempt,body,evidence) RETURNING frame_no INTO frame;
  INSERT INTO life_context_sources SELECT sid,frame,key,value::integer FROM jsonb_each_text(evidence);
  RETURN frame;
END $$;
CREATE FUNCTION opening_frame() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ended IS NULL AND NEW.coverage='complete' THEN
    PERFORM append_frame(NEW.id,'opening','body',NEW.opened,0,0,jsonb_build_object('persona',NEW.persona),'{}');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER session_open AFTER INSERT ON life_sessions FOR EACH ROW EXECUTE FUNCTION opening_frame();
CREATE FUNCTION log_frame() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d jsonb := NEW.data;
  audience text := coalesce(d->>'resultScope',NEW.scope);
  ref text := resolve_source(d#>>'{memory,source}',audience);
  refs jsonb := coalesce(d->'refs','{}');
BEGIN
  INSERT INTO sources(id,scope) VALUES('log:life/'||NEW.session||'/'||NEW.seq,audience);
  IF ref IS NOT NULL THEN refs:=refs||jsonb_build_object(ref,(SELECT version FROM sources WHERE id=ref)); END IF;
  -- Historical fragments are captured explicitly by the package importer.
  IF current_setting('whale.importing',true) IS DISTINCT FROM 'on' AND EXISTS(SELECT 1 FROM life_sessions WHERE id=NEW.session AND ended IS NULL) THEN
    PERFORM append_frame(NEW.session,'log',audience,NEW.at,coalesce((d->>'turn')::int,0),coalesce((d->>'attempt')::int,0),
      jsonb_build_object('seq',NEW.seq,'kind',NEW.kind,'scope',NEW.scope,'data',d),refs||coalesce(d->'callRefs','{}'));
    -- Record only the page actually opened. The sleep archiver reuses the same business ID.
    IF d->>'name'='open_letter' AND d->>'perception'='true' AND ref LIKE 'message:%' THEN
      INSERT INTO memories(id,made,scope,kind,body,source,evidence,details)
      VALUES(d#>>'{memory,id}',NEW.at,audience,'conversation',d->>'text',d#>>'{memory,source}',
        jsonb_build_array('life/'||NEW.session||'/'||NEW.seq)||
        coalesce((SELECT jsonb_agg(k ORDER BY k) FROM jsonb_object_keys(refs) k),'[]'),
        jsonb_build_object('session',NEW.session,'sequence',NEW.seq)) ON CONFLICT(id) DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER log_capture AFTER INSERT ON life_log FOR EACH ROW EXECUTE FUNCTION log_frame();
CREATE INDEX observed_letter_pages ON life_log ((data#>>'{memory,source}'),seq DESC) WHERE data->>'name'='open_letter';

CREATE FUNCTION block_digest(typ text, audience text, stamp bigint, turn_id integer, attempt integer, body jsonb, refs jsonb)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(typ,audience,stamp,turn_id,attempt,body,refs)::text,'UTF8')),'hex')
$$;
CREATE FUNCTION snapshot_digest(sid text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(part_no||':'||checksum,',' ORDER BY part_no),''),'UTF8')),'hex')
    FROM life_context_snapshot_parts WHERE session_id=sid
$$;
CREATE FUNCTION seal_context(sid text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s life_sessions; last_log bigint; expected integer; copied integer;
BEGIN
  SELECT * INTO STRICT s FROM life_sessions WHERE id=sid FOR UPDATE;
  IF s.ended IS NULL THEN RAISE EXCEPTION '会话尚未入睡'; END IF;
  SELECT coalesce(max(seq),0) INTO last_log FROM life_log WHERE session=sid;
  IF EXISTS(SELECT 1 FROM life_context_snapshots WHERE session_id=sid) THEN
    IF EXISTS(SELECT 1 FROM life_context_snapshots h WHERE session_id=sid AND h.last_seq=last_log
      AND h.part_count=(SELECT count(*) FROM life_context_snapshot_parts WHERE session_id=sid)
      AND h.checksum=snapshot_digest(sid))
      AND NOT EXISTS(SELECT 1 FROM life_context_snapshot_parts WHERE session_id=sid
        AND checksum<>block_digest(kind,scope,at,turn_no,attempt_no,payload,refs)) THEN RETURN;
    END IF;
    RAISE EXCEPTION '原有快照与封存边界或校验值不符';
  END IF;
  INSERT INTO life_context_snapshots(session_id,opened,ended,reason,last_seq,request_count,part_count,coverage,checksum)
    SELECT sid,s.opened,s.ended,coalesce(s.reason,'historical'),last_log,count(*) FILTER(WHERE kind='request'),count(*),s.coverage,''
    FROM life_context_frames WHERE session_id=sid RETURNING part_count INTO expected;
  INSERT INTO life_context_snapshot_parts(session_id,part_no,kind,scope,at,turn_no,attempt_no,payload,refs,checksum)
    SELECT session_id,frame_no,kind,scope,at,turn_no,attempt_no,payload,refs,block_digest(kind,scope,at,turn_no,attempt_no,payload,refs)
    FROM life_context_frames WHERE session_id=sid ORDER BY frame_no;
  GET DIAGNOSTICS copied=ROW_COUNT;
  IF copied<>expected THEN RAISE EXCEPTION '快照块数量不符'; END IF;
  UPDATE life_context_snapshots SET checksum=snapshot_digest(sid) WHERE session_id=sid;
  INSERT INTO memory_tasks(id,kind,session_id,scope) VALUES('archive/'||sid,'archive',sid,'self') ON CONFLICT DO NOTHING;
  INSERT INTO memory_tasks(id,kind,session_id,scope)
    SELECT DISTINCT 'associate/v1/'||sid||'/'||scope,'associate',sid,scope
    FROM life_context_snapshot_parts WHERE session_id=sid AND kind='log' AND scope<>'body' ON CONFLICT DO NOTHING;
END $$;
CREATE FUNCTION redact_receipt(d jsonb, source_id text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE kept jsonb; replacement text := '〔来源已撤回或更正〕';
BEGIN
  IF coalesce(d->'callRefs','{}') ? source_id THEN d:=jsonb_set(d,'{args}','{}'); END IF;
  IF NOT (coalesce(d->'refs','{}') ? source_id) AND d->'refs'<>'{}' AND NOT d ? 'fragments' THEN
    RETURN d||jsonb_build_object('callRefs',coalesce(d->'callRefs','{}')-source_id);
  END IF;
  d:=d-'perceivedText'-'perception';
  IF d ? 'fragments' THEN
    SELECT coalesce(jsonb_agg(v ORDER BY n),'[]') INTO kept FROM jsonb_array_elements(d->'fragments') WITH ORDINALITY f(v,n)
      WHERE NOT coalesce(v->'refs','{}') ? source_id;
    SELECT coalesce(string_agg(v->>'text',E'\n' ORDER BY n),replacement) INTO replacement
      FROM jsonb_array_elements(kept) WITH ORDINALITY f(v,n);
    d:=jsonb_set(d,'{fragments}',kept);
  ELSE
    d:=d-'memory';
  END IF;
  RETURN d||jsonb_build_object('text',replacement,'refs',coalesce(d->'refs','{}')-source_id,
    'callRefs',coalesce(d->'callRefs','{}')-source_id,'redacted',true);
END $$;
CREATE FUNCTION redact_frame(typ text, body jsonb, source_id text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE item jsonb; msgs jsonb := '[]'; i integer := 0; kept jsonb; remaining text;
BEGIN
  IF typ='log' THEN RETURN jsonb_set(body,'{data}',redact_receipt(body->'data',source_id)); END IF;
  IF typ='request' THEN
    FOR item IN SELECT jsonb_array_elements(body#>'{body,messages}') LOOP
      IF (body->'messageRefs'->i) ? source_id THEN
        IF item ? 'tool_calls' THEN
          item:=jsonb_set(item,'{tool_calls,0,function,arguments}','"{}"');
        ELSIF jsonb_typeof(body->'messageFragments'->i)='array' THEN
          SELECT coalesce(jsonb_agg(v ORDER BY n),'[]'),coalesce(string_agg(v->>'text',E'\n' ORDER BY n),'〔来源已撤回或更正〕')
            INTO kept,remaining FROM jsonb_array_elements(body->'messageFragments'->i) WITH ORDINALITY f(v,n)
            WHERE NOT (v->'refs' ? source_id);
          body:=jsonb_set(body,ARRAY['messageFragments',i::text],kept);
          item:=jsonb_set(item,'{content}',to_jsonb(remaining));
        ELSE item:=jsonb_set(item,'{content}','"〔来源已撤回或更正〕"'); END IF;
      END IF;
      msgs:=msgs||jsonb_build_array(item); i:=i+1;
    END LOOP;
    RETURN jsonb_set(body,'{body,messages}',msgs);
  END IF;
  RETURN jsonb_build_object('redacted',true,'text','〔来源已撤回或更正〕');
END $$;
CREATE FUNCTION project_context_part(typ text,body jsonb,evidence jsonb,view_scope text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE ref text;
BEGIN
  IF view_scope IS NULL THEN RETURN body; END IF;
  FOR ref IN SELECT k FROM jsonb_object_keys(evidence) k LEFT JOIN sources s ON s.id=k
    WHERE s.id IS NULL OR NOT scope_allows(view_scope,s.scope) LOOP
    body:=redact_frame(typ,body,ref);
  END LOOP;
  IF typ='request' THEN RETURN body-'messageRefs'-'messageFragments'; END IF;
  IF typ='log' THEN RETURN jsonb_set(body,'{data}',(body->'data')-'callRefs'-'refs'-'fragments'); END IF;
  RETURN body;
END $$;
CREATE FUNCTION retract_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f record; body jsonb; touched text[] := '{}'; sid text;
BEGIN
  IF (OLD.status,OLD.version) IS NOT DISTINCT FROM (NEW.status,NEW.version) THEN RETURN NEW; END IF;
  -- A version change invalidates the stored use of the previous version, including indirect summaries.
  UPDATE memories m SET hidden=1 WHERE m.hidden=0 AND EXISTS(SELECT 1 FROM memory_sources x WHERE x.memory_id=m.id
    AND x.source_id=NEW.id AND (x.source_version<>NEW.version OR NEW.status<>'active'));
  UPDATE messages m SET withheld=1 WHERE m.withheld=0 AND EXISTS(SELECT 1 FROM outgoing_sources x WHERE x.message_id=m.id
    AND x.source_id=NEW.id AND (x.source_version<>NEW.version OR NEW.status<>'active'));
  UPDATE memory_associations a SET enabled=EXISTS(SELECT 1 FROM memory_association_sources e JOIN sources s ON s.id=e.source_id
    WHERE e.association_id=a.id GROUP BY e.association_id HAVING
      bool_or(e.direct AND s.status='active' AND s.version=e.source_version) OR
      count(DISTINCT nullif(e.experience,'')) FILTER(WHERE s.status='active' AND s.version=e.source_version)>=2)
    WHERE a.id IN (SELECT association_id FROM memory_association_sources WHERE source_id=NEW.id);
  UPDATE memory_association_sources SET quote='' WHERE source_id=NEW.id;
  IF NEW.id LIKE 'memory:%' THEN
    DELETE FROM memory_association_sources e USING memory_associations a
      WHERE a.id=e.association_id AND 'memory:'||a.target_memory_id=NEW.id AND a.target_version<>NEW.version;
    UPDATE memory_associations SET enabled=false WHERE 'memory:'||target_memory_id=NEW.id AND target_version<>NEW.version;
  END IF;
  IF NEW.id LIKE 'message:%' AND NEW.status<>'active' THEN
    UPDATE sources SET status='withheld',version=version+1 WHERE id='historical:'||canonical_scope(NEW.scope) AND status='active';
  END IF;
  FOR f IN SELECT x.session_id,x.frame_no,coalesce(p.kind,c.kind) AS kind,coalesce(p.payload,c.payload) AS payload
    FROM life_context_sources x LEFT JOIN life_context_snapshot_parts p ON (p.session_id,p.part_no)=(x.session_id,x.frame_no)
    LEFT JOIN life_context_frames c ON c.frame_no=x.frame_no WHERE x.source_id=NEW.id ORDER BY x.session_id,x.frame_no LOOP
    PERFORM id FROM life_sessions WHERE id=f.session_id FOR UPDATE;
    SELECT payload INTO body FROM life_context_snapshot_parts WHERE (session_id,part_no)=(f.session_id,f.frame_no);
    IF NOT FOUND THEN SELECT payload INTO body FROM life_context_frames WHERE frame_no=f.frame_no; END IF;
    body:=redact_frame(f.kind,body,NEW.id);
    UPDATE life_context_frames SET payload=body,refs=refs-NEW.id WHERE frame_no=f.frame_no;
    UPDATE life_context_snapshot_parts SET payload=body,refs=refs-NEW.id,
      checksum=block_digest(kind,scope,at,turn_no,attempt_no,body,refs-NEW.id) WHERE session_id=f.session_id AND part_no=f.frame_no;
    IF FOUND AND NOT f.session_id=ANY(touched) THEN touched:=array_append(touched,f.session_id); END IF;
    IF f.kind='handoff' THEN UPDATE life_sessions SET handoff=body WHERE id=f.session_id; END IF;
    IF f.kind='log' THEN
      UPDATE resident SET state=state-'lastAction'-'lastActionScope'-'lastResult'
        WHERE (state#>>'{life,id}'=f.session_id OR state->>'sleepId'=f.session_id)
        AND state#>>'{lastAction,made}'=(SELECT at::text FROM life_log WHERE seq=(body->>'seq')::bigint);
      UPDATE life_log SET data=body->'data' WHERE seq=(body->>'seq')::bigint;
      UPDATE sources SET status='withheld',version=version+1 WHERE id='log:life/'||f.session_id||'/'||(body->>'seq') AND status='active';
    END IF;
  END LOOP;
  DELETE FROM life_context_sources WHERE source_id=NEW.id AND (source_version<>NEW.version OR NEW.status<>'active');
  FOREACH sid IN ARRAY touched LOOP
    UPDATE life_context_snapshots SET revision=revision+1,checksum=snapshot_digest(sid) WHERE session_id=sid;
    UPDATE memory_tasks SET progress=0,status='ready',token=NULL,lease_until=NULL WHERE kind='associate' AND session_id=sid;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER retract_source AFTER UPDATE OF status,version ON sources FOR EACH ROW EXECUTE FUNCTION retract_source();

-- Retain only keys in the online change journal. A recovery delta takes the last image of each
-- changed row under the same exported MVCC snapshot as its watermark.
INSERT INTO whale_store DEFAULT VALUES;
CREATE FUNCTION whale_write_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM pg_advisory_xact_lock(74680102); RETURN NULL; END $$;
CREATE FUNCTION journal_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE key jsonb := '{}'; field text; pos bigint; image jsonb;
BEGIN
  IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  image:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  FOREACH field IN ARRAY TG_ARGV LOOP key:=key||jsonb_build_object(field,image->field); END LOOP;
  UPDATE whale_store SET position=position+1 RETURNING position INTO pos;
  INSERT INTO whale_changes VALUES(pos,TG_TABLE_NAME,key);
  RETURN NULL;
END $$;
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.relname AS name,string_agg(quote_literal(a.attname),',' ORDER BY k.n) AS keys
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace ns ON ns.oid=c.relnamespace
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum
    WHERE ns.nspname=current_schema() AND i.indisprimary AND c.relname NOT IN ('whale_store','whale_changes','whale_migrations')
    GROUP BY c.relname LOOP
    EXECUTE format('CREATE TRIGGER lock_business_write BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION whale_write_lock()',r.name);
    EXECUTE format('CREATE TRIGGER journal_business_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION journal_change(%s)',r.name,r.keys);
  END LOOP;
END $$;
