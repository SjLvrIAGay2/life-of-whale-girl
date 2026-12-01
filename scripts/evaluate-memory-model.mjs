import assert from "node:assert/strict";
import test from "node:test";
import { choose, lifeFixture, lin } from "../tests/life-fixture.mjs";

// All friends, letters and target events in this evaluation are fictitious.
const cases=[
  {id:"ferry",target:"在渡口分橘子糖",letter:"下雨天撑蓝伞，就想起那次在渡口分橘子糖",cues:["雨天","蓝伞"]},
  {id:"lighthouse",target:"窗框选了铜色",letter:"看到靛青灯塔，我就想起上次窗框选了铜色",cues:["靛青灯塔"]},
  {id:"bookshop",target:"在书亭把旧书交给店主",letter:"今天路过书亭，刚好听到铁铃。",cues:[]},
];
const reference=process.argv.includes("--reference");
if (!reference && !process.env.WHALE_DEEPSEEK_API_KEY) throw Error("实际模型评估需要 WHALE_DEEPSEEK_API_KEY");

test("使用标注的虚构来信评估本次睡眠实际启用的联想",async t=>{
  const transport=globalThis.fetch.bind(globalThis), f=await lifeFixture(t,"23:00:00");
  const responseMs=[];
  const scope="chat:"+lin, start=Date.now();
  await f.api.query("INSERT INTO channel_state VALUES(?,'paired')",["friend/"+lin]);
  for (const [i,c] of cases.entries()) {
    await f.api.query("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES(?,?,?,'event',?,'','[]')",
      [c.id,start-(i+1)*7*86400000,scope,c.target]);
    await f.receive(c.id,c.letter);
    f.actions.push(choose("open_letter",{id:c.id}));
    await f.step(start+2000*i);
  }
  f.actions.push(choose("try_sleep"));
  await f.step(start+8000);
  await f.step(start+195000);
  assert.equal((await f.state()).mode,"asleep");
  if (reference) {
    f.reviewer.reply=body=>{
      const data=JSON.parse(body.messages.at(-1).content);
      return {relations:cases.flatMap(c=>{
        const part=data.fragments.find(p=>p.text===c.letter);
        return !part || !c.cues.length || !data.memories.some(m=>m.id===c.id)?[]:[{
          kind:"association",cues:c.cues,target:c.id,evidence:[{id:part.id,quote:c.letter},{id:c.id,quote:c.target}]}];
      })};
    };
  } else {
    f.api.env.WHALE_DEEPSEEK_API_KEY=process.env.WHALE_DEEPSEEK_API_KEY;
    f.reviewer.transport=async (url,init)=>{
      const start=performance.now();
      const response=await transport(url,init);
      const bytes=await response.arrayBuffer();
      responseMs.push(Math.round(performance.now()-start));
      return new Response(bytes,{status:response.status,headers:response.headers});
    };
  }
  for(let pass=0;pass<20 && await f.api.reviewSleeping();pass++) {}
  const relations=await f.rows("SELECT cue_keys,target_memory_id FROM memory_associations WHERE enabled ORDER BY target_memory_id,cue_keys");
  const key=(id,cues)=>id+"/"+[...cues].sort().join("+");
  const labels=new Set(cases.filter(c=>c.cues.length).map(c=>key(c.id,c.cues)));
  const found=new Set(relations.map(r=>key(r.target_memory_id,r.cue_keys)));
  const hits=[...found].filter(k=>labels.has(k)).length;
  console.log(JSON.stringify({provider:reference?"reference":f.reviews[0]?.model,calls:f.reviews.length,responseMs,
    expected:[...labels],enabled:[...found],precision:found.size?hits/found.size:null,recall:hits/labels.size}));
  assert.ok(f.reviews.length>0);
  if (reference) assert.equal(hits,labels.size);
});
