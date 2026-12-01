import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";
import { lifeFixture, choose, lin, other, time } from "./life-fixture.mjs";

const tools=`
export { recall } from "./lib/life/memory-recall";
export { semanticHits,indexMemories } from "./lib/semantic-memory";
export { correctMemory, withdrawMessage } from "./lib/memory-control";
export { associated } from "./lib/life/cues";
`;
const day=86400000;
test("读信窗口按时间与好友隔离，单线索、同句组合和主动翻阅使用已感知的页",async t=>{
  const f=await lifeFixture(t),scope="chat:"+lin;
  await f.api.query("INSERT INTO channel_state VALUES(?,'paired'),(?,'paired')",["friend/"+lin,"friend/"+other]);
  await f.api.query("INSERT INTO messages(id,peer,made,side,body,handled_at) VALUES('evidence',?,?,'in','既有原话',?)",[lin,Date.now()-day,Date.now()-day]);
  for (const [target,body,cues] of [["ferry","渡口分糖",["雨天","蓝伞"]],["frame","窗框是铜色",["靛青灯塔"]]]) {
    await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES(?,?,?,'event',?,'','[]')",[target,Date.now()-day,scope,body]);
    const a=await f.api.one("INSERT INTO memory_associations(scope,kind,cue_keys,target_memory_id,enabled) VALUES(?,'association',?,?,true) RETURNING id",scope,cues,target);
    await f.api.query("INSERT INTO memory_association_sources VALUES(?,'message:evidence',1,'message:evidence','既有原话',0,true,?,0)",[a.id,body]);
  }
  const start=Date.now();
  const run=async(sec,name,args={})=>{f.actions.push(choose(name,args));return f.step(start+sec*1000);};
  async function open(sec,id,body,peer=lin,page=1) {
    f.set(start+sec*1000);await f.receive(id,body,peer);
    await run(sec,"open_letter",{id,page});
  }
  const hints=async id=>(await f.one("SELECT count(*) n FROM life_log WHERE data->>'hintTarget'=?",id)).n;
  await open(0,"rain","下雨了");
  await open(2,"rain-again","今天也是雨天");
  f.set(start+4000);await f.receive("unopened","雨天我撑蓝伞");
  await run(4,"look");
  await open(607,"umbrella","带了蓝伞");
  await run(609,"focus",{audience:"self"});
  await open(611,"other-rain","这里下雨了",other);
  await run(613,"focus",{audience:"self"});
  await open(615,"umbrella-again","我拿了蓝伞");
  assert.equal(await hints("ferry"),0);
  await open(617,"rain-and-umbrella","今天下雨又带着蓝伞");
  assert.equal(await hints("ferry"),1);
  await run(619,"open_letter",{id:"rain-and-umbrella"});
  assert.equal(await hints("ferry"),1);
  await open(621,"lighthouse","我找到了靛青灯塔");
  await run(623,"look");
  assert.equal(await hints("frame"),1);
  assert.match(JSON.stringify(f.calls.at(-1)),/你想起了：窗框是铜色/);
  await open(625,"pages","没有翻过的紫水晶"+"甲".repeat(725)+"已读的玛瑙石",lin,2);
  await run(627,"recall",{cue:"玛瑙石"});
  await run(629,"chat_history");
  await run(631,"look");
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1)),/紫水晶/);
  assert.match(JSON.stringify(f.calls.at(-1)),/chat-in-qq:pages\/2/);
});
test("7、30、90 天记忆按专名和上海日期找回，缺失向量、异受众与无证据题可区分",async t=>{
  const a=await residentFixture(t,tools),now=Date.parse("2026-12-01T15:00:00+08:00");
  await a.query("INSERT INTO channel_state VALUES('friend/qq-lin','web-lin')");
  for(const n of [7,30,90]) await a.query(`INSERT INTO memories(id,made,scope,kind,body,source,evidence)
    VALUES(?,?,'chat:web-lin','event',?,'','[]')`,["old"+n,now-n*day,"草图 "+({7:"靛青灯塔",30:"紫藤书亭",90:"月桂渡口"}[n])]);
  await a.query(`INSERT INTO memories(id,made,scope,kind,body,source,evidence)
    SELECT 'common'||i,?::bigint+i,'chat:qq-lin','event','草图 '||i ,'','[]' FROM generate_series(1,160) i`,[now]);
  await a.query(`INSERT INTO memories(id,made,scope,kind,body,source,evidence)
    VALUES('wednesday',?,'public','event','刷成铜色','','[]'),('forbidden',?,'chat:other','event','靛青灯塔保密','','[]'),
      ('noon',?,'public','event','整理书架','','[]'),('fortnight',?,'public','event','临摹花瓣','','[]')`,
    [Date.parse("2026-11-25T22:00:00+08:00"),now,Date.parse("2026-11-25T12:01:00+08:00"),now-15*day]);
  for (const [cue,id] of [["草图 靛青灯塔","old7"],["草图 紫藤书亭","old30"],["草图 月桂渡口","old90"],
    ["上周三","wednesday"],["上周三","noon"],["差不多两周前","fortnight"],["十五天前","fortnight"]]) {
    const found=await a.recall(["public","chat:qq-lin"],cue,now,[],true,cue,4);
    assert.ok(found.some(m=>m.id===id),cue);assert.ok(found.every(m=>m.id!=="forbidden"));
  }
  assert.deepEqual(await a.recall(["public","chat:qq-lin"],"霸王龙化石",now,[],true),[]);
  await a.query("INSERT INTO channel_state VALUES('friend/qq-other','web-lin')");
  assert.deepEqual(await a.recall(["chat:qq-other"],"靛青灯塔",now,[],true),[]);
});
test("向量在 PG 当前受众内精确排序，编码中更正不能写回旧向量",async t=>{
  const a=await residentFixture(t,tools);
  const insert=(id,scope)=>a.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES(?,1,?,'event',?,'','[]')",[id,scope,id]);
  await insert("红色","public");await insert("蓝色","chat:alice");await insert("别人的原话","chat:bob");
  const vector=i=>{const v=new Float32Array(512);v[i]=1;return v;};
  a.env.WHALE_MEMORY_EMBED={model:"test512",encode:async texts=>texts.map(s=>vector(s==="红色"?0:1))};
  assert.equal(await a.indexMemories(),3);
  const hits=await a.semanticHits(["public","chat:alice"],"天空");
  assert.deepEqual(hits.map(x=>x.memory.id),["蓝色"]);
  await insert("待编码","public");
  a.env.WHALE_MEMORY_EMBED.encode=async texts=>{
    await a.query("UPDATE memories SET hidden=1 WHERE id='待编码'");return texts.map(()=>vector(1));
  };
  assert.equal(await a.indexMemories(),0);
  assert.equal(await a.one("SELECT 1 FROM memory_embeddings WHERE memory_id='待编码'"),null);
});
test("明确变更保留获准的旧要求，新要求和撤回各按本人的原话生效",async t=>{
  const a=await residentFixture(t,tools),now=Date.parse("2026-12-01T18:00:00+08:00"),peer="qq-lin",scope="chat:"+peer;
  await a.query("INSERT INTO channel_state VALUES('friend/qq-lin','paired')");
  await a.query("INSERT INTO messages(id,peer,made,side,body,handled_at) VALUES('first',?,?,'in','灯塔窗框是蓝色',?),('second',?,?,'in','现在窗框改成铜色',?)",
    [peer,now-7*day,now-7*day,peer,now,now]);
  await a.query("INSERT INTO memories(id,made,scope,kind,body,topic,source,evidence) VALUES('frame',?,?,'episode','灯塔窗框是蓝色','灯塔窗框','first','[\"message:first\"]')",[now-7*day,scope]);
  assert.ok(await a.correctMemory(peer,"frame","changed","现在窗框改成铜色",now,"second"));
  const current=await a.recall([scope],"窗框现在什么颜色",now,[],true);
  assert.ok(current.some(m=>m.body.includes("铜色")));
  assert.ok(current.every(m=>!m.body.includes("蓝色")));
  assert.ok((await a.recall([scope],"七天前 窗框",now,[],true)).some(m=>m.id==="frame"));
  await a.withdrawMessage(peer,"first",now+1000);
  assert.ok((await a.recall([scope],"七天前 窗框",now,[],true)).every(m=>m.id!=="frame"));
  const corrected=current.find(m=>m.category==="corrected");
  assert.ok(await a.correctMemory(peer,corrected.id,"avoid","",now+2000));
  assert.deepEqual(await a.recall([scope],"窗框现在什么颜色",now+3000,[],true),[]);
});
test("真实读信、睡中整理、醒后组合线索和撤回共用出处；快照独立于临时帧",async t=>{
  const f=await lifeFixture(t,"23:00:00"), scope="chat:"+lin, phrase="下雨天撑蓝伞，就想起那次在渡口分橘子糖";
  await f.api.query("INSERT INTO channel_state(id,value) VALUES(?,'paired'),(?,'paired')",["friend/"+lin,"friend/"+other]);
  await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES('ferry',?,?,'event','渡口分橘子糖','','[]'),('secret',?,?,'event','另外一位的机密','','[]')",
    [Date.now()-7*day,scope,Date.now(),"chat:"+other]);
  await f.receive("original",phrase);
  await f.receive("sealed","从来没有拆开的信里内容",other);
  const run=async(name,args,at)=>{f.actions.push(choose(name,args));return f.step(at);};
  const {session}=await run("open_letter",{id:"original"});
  await run("try_sleep",{},"23:00:02");
  assert.equal((await f.step("23:03:04")).status,"asleep");
  await f.api.query("DELETE FROM life_context_frames");
  assert.deepEqual((await f.api.replaySnapshot(session,null)).parts.filter(p=>p.kind==="request").map(p=>p.payload.body),f.calls);
  for (const view of ["public","self","chat:"+other]) assert.doesNotMatch(JSON.stringify(await f.api.replaySnapshot(session,view)),/撑蓝伞/);
  f.reviewer.reply=body=>{
    const input=JSON.parse(body.messages.at(-1).content);
    assert.doesNotMatch(JSON.stringify(input),/另外一位的机密|从来没有拆开的信里内容/);
    const part=input.fragments.find(x=>x.text.includes(phrase));
    if(!part)return {relations:[]};
    assert.ok(input.memories.some(x=>x.id==="ferry"));
    const relation={kind:"association",cues:["雨天","蓝伞"],target:"ferry",evidence:[
      {id:part.id,quote:phrase},{id:"ferry",quote:"渡口分橘子糖"}]};
    return {relations:[relation,{...relation,cues:["蓝伞"],evidence:[{id:part.id,quote:"蓝伞，就想起那次在渡口分橘子糖"},relation.evidence[1]]},
      {...relation,target:"secret"},{...relation,target:"made-up"},
      {...relation,cues:["伪造的线索"]},{...relation,evidence:[{id:part.id,quote:"编的"},{id:"ferry",quote:"渡口分橘子糖"}]}]};
  };
  for(let i=0;i<8 && await f.api.reviewSleeping();i++) {}
  assert.equal((await f.one("SELECT count(*) n FROM memory_associations WHERE enabled")).n,1);
  const wake=(await f.state()).wakeAt;
  await run("focus",{audience:lin},wake);
  f.set(wake+2000);await f.receive("rain","今天下雨了");await run("open_letter",{id:"rain"});
  await run("look",{},wake+4000);
  assert.doesNotMatch(f.calls.at(-1).messages.at(-2).content??"",/你想起了/);
  f.set(wake+6000);await f.receive("umbrella","我带着蓝伞");await run("open_letter",{id:"umbrella"});
  await run("look",{},wake+8000);
  assert.ok(f.calls.at(-1).messages.some(m=>m.content?.includes("你想起了：渡口分橘子糖")));
  await f.api.withdrawMessage(lin,"qq:original");
  assert.equal((await f.one("SELECT count(*) n FROM memory_associations WHERE enabled")).n,0);
  await run("look",{},wake+10000);
  const after=f.calls.at(-1);
  assert.doesNotMatch(JSON.stringify(after),/撑蓝伞|你想起了：渡口分橘子糖/);
  assert.doesNotMatch(JSON.stringify(await f.api.replaySnapshot(session,null)),/撑蓝伞/);
  assert.ok(await f.one("SELECT 1 FROM recallable_memories WHERE id='ferry'"));
});

test("缺少来源、跨受众和循环的派生不能绕过出处核验，撤回后只保留可验证片段",async t=>{
  const f=await lifeFixture(t,"23:00:00");
  await f.api.query("INSERT INTO channel_state VALUES(?,'paired')",["friend/"+lin]);
  const run=async(name,args,at)=>{f.actions.push(choose(name,args));return f.step(at);};
  await f.receive("alpha","要删掉的暗号白纸船");
  const {session}=await run("open_letter",{id:"alpha"});
  f.set("23:00:02");await f.receive("beta","能保留的暗号紫沙漏");
  await run("open_letter",{id:"beta"});
  await run("chat_history",{},"23:00:05");await run("try_sleep",{},"23:00:07");await f.step("23:03:08");
  await f.api.query("DELETE FROM life_context_frames");
  await f.api.query(`INSERT INTO memories(id,made,scope,kind,body,source,evidence)
    VALUES('wrong-audience',1,'public','episode','要删掉的暗号白纸船','qq:alpha','["qq:alpha"]')`);
  assert.equal(await f.one("SELECT 1 FROM recallable_memories WHERE id='wrong-audience'"),undefined);
  await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES('m1',1,'self','event','一','','[]'),('m2',2,'self','episode','二','m1','[]')");
  await assert.rejects(()=>f.api.query("UPDATE memories SET source='m2' WHERE id='m1'"),/cyclic/);
  await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES('missing',1,'self','episode','待核实','message:unknown','[]')");
  assert.equal(await f.one("SELECT 1 FROM available_memories WHERE id='missing'"),undefined);
  await f.api.withdrawMessage(lin,"qq:alpha");
  const replay=await f.api.replaySnapshot(session,null),out=JSON.stringify(replay);
  assert.doesNotMatch(out,/白纸船/);
  assert.match(out,/紫沙漏/);
  assert.ok(replay.parts.some(p=>p.payload?.data?.name==="chat_history" && p.payload.data.text.includes("紫沙漏")));
});

for (const interruption of ["撤回","唤醒"]) test("睡中调用期间"+interruption+"使迟到结果失效",async t=>{
  const f=await lifeFixture(t,"23:00:00"),phrase="看见铁铃，就想起渡口分橘子糖";
  await f.api.query("INSERT INTO channel_state VALUES(?,'paired')",["friend/"+lin]);
  await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES('ferry',?,?,'event','渡口分橘子糖','','[]')",[Date.now()-7*day,"chat:"+lin]);
  const run=async(name,args,at)=>{f.actions.push(choose(name,args));return f.step(at);};
  await f.receive("signal",phrase);
  await run("open_letter",{id:"signal"});
  await run("try_sleep",{},"23:00:02");
  await f.step("23:03:04");
  let interrupted=false;
  f.reviewer.reply=async body=>{
    const data=JSON.parse(body.messages.at(-1).content),part=data.fragments.find(p=>p.text.includes(phrase));
    if (!part) return {relations:[]};
    interrupted=true;
    if (interruption==="撤回") await f.api.withdrawMessage(lin,"qq:signal");
    else await run("look",{},(await f.state()).wakeAt);
    return {relations:[{kind:"association",cues:["铁铃"],target:"ferry",evidence:[{id:part.id,quote:phrase},{id:"ferry",quote:"渡口分橘子糖"}]}]};
  };
  for(let i=0;i<12 && !interrupted;i++) await f.api.reviewSleeping();
  assert.ok(interrupted);
  assert.equal((await f.one("SELECT count(*) n FROM memory_associations")).n,0);
  if (interruption==="唤醒") {
    assert.equal(await f.api.reviewSleeping(),false);
    // Simulate the next night's sleep pressure and let the real clock seal this second session.
    const now=Date.now(), late=now+16*3600000;
    await run("try_sleep",{},late);
    await f.step(late+185000);
    assert.equal((await f.state()).mode,"asleep");
    f.reviewer.reply=body=>{
      const data=JSON.parse(body.messages.at(-1).content),part=data.fragments.find(p=>p.text.includes(phrase));
      return {relations:part?[{kind:"association",cues:["铁铃"],target:"ferry",evidence:[{id:part.id,quote:phrase},{id:"ferry",quote:"渡口分橘子糖"}]}]:[]};
    };
    for(let i=0;i<12 && await f.api.reviewSleeping();i++) {}
    assert.equal((await f.one("SELECT count(*) n FROM memory_association_sources")).n,1);
  }
});

test("跨日作品摘要只引用同一编号的好友原话和已确认回执",async t=>{
  const f=await lifeFixture(t,"23:00:00"),scope="chat:"+lin,target="小林给 R7 选了铜色窗框";
  await f.api.query("INSERT INTO channel_state VALUES(?,'paired')",["friend/"+lin]);
  await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES('draft',?,?,'conversation',?,'','[]')",
    [Date.now()-3*day,scope,target]);
  f.actions.push(choose("focus",{audience:lin}),choose("look"),choose("try_sleep"));
  await f.step();
  await f.api.query("INSERT INTO life_events(id,kind,ref,scope,at,detail) VALUES('delivery/R7/sent','delivery','R7',?,?,'sent')",[scope,Date.now()]);
  await f.step("23:00:02");await f.step("23:00:04");await f.step("23:03:05");
  f.reviewer.reply=body=>{
    const data=JSON.parse(body.messages.at(-1).content),part=data.fragments.find(p=>p.text.includes("平台已确认送达"));
    return {relations:part?[{kind:"progress",cues:["R7"],target:"draft",
      evidence:[{id:part.id,quote:part.text},{id:"draft",quote:target}]}]:[]};
  };
  for(let i=0;i<12 && await f.api.reviewSleeping();i++) {}
  const episode=await f.one("SELECT id,body,details FROM available_memories WHERE category='progress'");
  assert.match(episode.body,/好友原话.*铜色窗框/);
  assert.match(episode.body,/已确认的回执.*R7/);
  assert.ok(JSON.parse(episode.details).from<JSON.parse(episode.details).until);
  assert.deepEqual((await f.rows("SELECT source_id FROM memory_sources WHERE memory_id=? ORDER BY source_id",episode.id)).map(r=>r.source_id),
    ["event:delivery/R7/sent","memory:draft"]);
  await f.api.query("UPDATE memories SET hidden=1 WHERE id='draft'");
  assert.equal(await f.one("SELECT id FROM available_memories WHERE id=?",episode.id),undefined);
});

test("入睡封存中断回滚，按原会话与序号重试并在零次请求下留全开场",async t=>{
  const f=await lifeFixture(t);
  f.api.env.WHALE_CONTEXT_WINDOW="3100";
  await f.api.query(`CREATE FUNCTION fail_seal() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected';END$$;
    CREATE TRIGGER fail_seal BEFORE INSERT ON life_context_snapshot_parts FOR EACH ROW EXECUTE FUNCTION fail_seal()`);
  await assert.rejects(()=>f.step(),/injected/);
  const sid=(await f.state()).life.id;
  assert.equal((await f.one("SELECT count(*) n FROM life_context_snapshots")).n,0);
  assert.equal((await f.one("SELECT ended FROM life_sessions")).ended,null);
  await f.api.query("DROP TRIGGER fail_seal ON life_context_snapshot_parts");
  await f.restart();f.api.env.WHALE_CONTEXT_WINDOW="3100";
  assert.equal((await f.step()).status,"asleep");
  await f.api.query("SELECT seal_context(?)",[sid]);
  const {snapshot,parts}=await f.api.replaySnapshot(sid,null);
  assert.equal(snapshot.request_count,0);assert.equal(snapshot.reason,"overwork");assert.equal(f.calls.length,0);
  assert.ok(parts.some(p=>p.kind==="prompt"));assert.ok(parts.some(p=>p.kind==="not_sent"));
  assert.equal((await f.one("SELECT count(*) n FROM life_log WHERE kind='end'")).n,1);
});
