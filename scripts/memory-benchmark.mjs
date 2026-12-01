// Run only against disposable databases created by the integration fixture.
import { cpus, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { localEmbedding } from "../runtime/embedding.mjs";
import { residentFixture } from "../tests/resident-fixture.mjs";

const sizes=process.argv.slice(2).map(Number);
if (!sizes.length) sizes.push(10000,100000);
if (sizes.some(n=>!Number.isSafeInteger(n) || n<100)) throw Error("样本规模须为大于等于 100 的整数");
const encoder=localEmbedding(process.env.WHALE_EMBED_DIR);
if (!encoder) throw Error("性能对照需要 WHALE_EMBED_DIR 中的真实本地编码器");
const elapsed=now=>Math.round((performance.now()-now)*100)/100;
const p=(times,q)=>[...times].sort((a,b)=>a-b)[Math.ceil(times.length*q)-1];
const vectors=v=>"["+Array.from(v).join(",")+"]";
const cue="草图 靛青灯塔", now=Date.parse("2026-12-01T12:00:00+08:00");
try {
  const start=performance.now(),[v]=await encoder.encode([cue],true);
  const coldEncoding=elapsed(start), encoded=[];
  for(let i=0;i<12;i++) {const start=performance.now();await encoder.encode([cue],true);encoded.push(elapsed(start));}
  const samples=await encoder.encode(["草图中用浅蓝色画了海边的小屋","好友和我在渡口分橘子糖","昨天把灯塔的窗框漆成铜色","整理了山坡上的旧书亭"]);
  console.log(JSON.stringify({cpu:cpus()[0].model,cores:cpus().length,ramGiB:Math.round(totalmem()/2**30),
    model:encoder.model,coldEncoderMs:coldEncoding,warmEncoderP50:p(encoded,.5),warmEncoderP95:p(encoded,.95)}));
  for(const size of sizes) {
    const cleanup=[];
    try {
      const a=await residentFixture({after:f=>cleanup.push(f)},'export { recall } from "./lib/life/memory-recall";');
      const setup=performance.now();
      await a.query("CREATE TABLE bench_vectors(id int PRIMARY KEY,v real[] NOT NULL)");
      for(const [i,x] of samples.entries()) await a.query("INSERT INTO bench_vectors VALUES(?,?::real[])",[i,Array.from(x)]);
      // Synthetic distribution with a 1% private audience. Vary two coordinates to give
      // repeated subjects distinct distances while preserving the encoder's 512-dimensional space.
      for(let lo=1;lo<=size;lo+=500) {
        await a.query(`INSERT INTO memories(id,made,scope,kind,body,source,evidence)
          SELECT 'm'||g,$1::bigint+g,CASE WHEN g%100=0 THEN 'chat:small' ELSE 'public' END,'event',
          CASE WHEN g=7 THEN '旧日草图 靛青灯塔' ELSE CASE g%4 WHEN 0 THEN '小屋草图' WHEN 1 THEN '渡口分糖' WHEN 2 THEN '灯塔窗框' ELSE '旧书亭' END END||g,'','[]'
          FROM generate_series($2::int,$3::int)g`,[now,lo,Math.min(size,lo+499)]);
        await a.query(`INSERT INTO memory_embeddings(memory_id,model_id,embedding,body_digest,content_version)
          SELECT m.id,$1,(ARRAY[b.v[1]+(g::real/$4)*0.02,b.v[2]+sin(g)*0.01]||b.v[3:512])::vector,
          encode(sha256(convert_to(m.body,'UTF8')),'hex'),m.content_version
          FROM generate_series($2::int,$3::int)g JOIN bench_vectors b ON b.id=g%4 JOIN memories m ON m.id='m'||g`,
          [encoder.model,lo,Math.min(size,lo+499),size]);
      }
      await a.query("ANALYZE");
      const setupMs=elapsed(setup),sql=`SELECT e.memory_id FROM memory_embeddings e JOIN recallable_memories m ON m.id=e.memory_id
        AND m.content_version=e.content_version WHERE m.scope=$1 AND e.model_id=$2 AND (m.expires IS NULL OR m.expires>$3)
        ORDER BY e.embedding <=> $4::vector(512) LIMIT 12`;
      async function measure(scope) {
        const args=[scope,encoder.model,now,vectors(v)];
        const times=[];let ids;
        for(let i=0;i<21;i++) {const start=performance.now();ids=(await a.all(sql,...args)).map(x=>x.memory_id);times.push(elapsed(start));}
        const plan=(await a.all("EXPLAIN (ANALYZE,FORMAT JSON) "+sql,...args))[0]["QUERY PLAN"];
        return {ids,firstMs:times[0],p50:p(times.slice(1),.5),p95:p(times.slice(1),.95),
          plan:[...new Set([...plan.matchAll(/"Node Type":\s*"([^"]+)"/g)].map(m=>m[1]))]};
      }
      const exact={},approx={};
      for(const scope of ["public","chat:small"]) exact[scope]=await measure(scope);
      a.env.WHALE_MEMORY_EMBED=encoder;
      async function recallTool() {
        const times=[];let results;
        for(let i=0;i<12;i++) {const start=performance.now();results=await a.recall(["public"],cue,now,[],true,cue,4);times.push(elapsed(start));}
        return {expected:"m7",hitAt4:results.some(m=>m.id==="m7"),firstMs:times[0],p50:p(times.slice(1),.5),p95:p(times.slice(1),.95)};
      }
      const exactTool=await recallTool();
      const indexStart=performance.now();
      await a.query("CREATE INDEX bench_hnsw ON memory_embeddings USING hnsw(embedding vector_cosine_ops)");
      const buildMs=elapsed(indexStart);
      for(const scope of Object.keys(exact)) {
        const r=await measure(scope); approx[scope]={...r,recallAt12:r.ids.filter(id=>exact[scope].ids.includes(id)).length/12};
      }
      console.log(JSON.stringify({size,setupMs,exact,approx,buildMs,indexBytes:(await a.one("SELECT pg_relation_size('bench_hnsw') n")).n,
        exactTool,approxTool:await recallTool()}));
    } finally {for(const done of cleanup) await done();}
  }
} finally {encoder.close();}
