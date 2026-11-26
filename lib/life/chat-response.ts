import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { numbers } from "../../config/numbers";
import { chatInstructions, chatTimingReview } from "../chat-instructions";
import { reviewSleepReply } from "../chat-grounding";
import { createHash } from "node:crypto";
import { chatContacts, identityFor, interactionContext, relatedPeers } from "../conversation";
import { chatContext, chatMemoryText, chatRecallCue, fitChatPrompt } from "../chat-context";
import { chatExpressionGuide } from "../expression-learning";
import { dayOf, residentId } from "../../content/initial";
import { one, stmt } from "../../db/connection";
import type { ChatLine } from "../../db/messages";
import type { Setting } from "../../db/settings";
import { isBiliAccountRead, type Observation } from "../media/reading";
import { sharedLink } from "../media/shared-link";
import { readWithDesk as readMedia } from "../media-bridge";
import { think } from "../model";
import { actionProblem } from "../diagnostics";
import { communitySticker, referenceChoices, stickerChoices } from "../community-art";
import { cardContext, commitmentWrites, friendCard, profileWrites, type SourceLine } from "../friend-memory";
import { shanghaiDate } from "../promise-timing";
import { contactPreferences, voicePreference } from "../contact-preferences";
import { turnImages } from "../chat-images";
import { avoidedTerms, mentionsAvoided, ruleVersion } from "../memory-control";
import { relationshipMood, sharedEntries, sharedWrites } from "../shared-memory";
import { artForConversation, editWork, newWork, workList, workStep } from "../works";
import { endActivity } from "../activities";
import { trace } from "../telemetry";
import { setAlarm, sleepContext } from "../sleep";
import { receiptForModel } from "../action-result";
import { readingOutcome } from "../../content/activity";
import { currentRest, restContext } from "../rest";
import { clip, siteScope, scopeFor, type Turn, remember } from "./turn";
import { currentMood } from "./mood";
import { mediaSchema, actionSchema } from "./action-schema";
import { recall, remembered } from "./memory-recall";
import { persona } from "./settings";
import { queuePainting } from "./painting-queue";
import { applySleepInteraction } from "./bedroom";
import { mediaAccess, perceive } from "./reading";

function markInboxRead(t: Turn, scope: string, inbox: ChatLine[]) {
  for (const m of inbox) {
    t.writes.push(stmt("UPDATE messages SET handled_at=? WHERE id=? AND handled_at IS NULL", t.now, m.id));
    remember(t, scope, "conversation", chatMemoryText(m), { id: "chat-in-" + m.id, made: m.made });
  }
}
export async function respond(
  t: Turn,
  peer: string,
  inbox: ChatLine[],
  defs: Setting[],
  idea = "",
  reminder = false,
) {
  if (!peer.startsWith("qq-")) return { status: "unavailable" };
  const current=t.state.currentActivity;
  const sharedDetail=(t.state.sharing??"detail")==="detail";
  const detailAllowed=async (id?:string)=>!!id && sharedDetail && !!await one("SELECT id FROM activities WHERE id=? AND visibility='detail'",id);
  const interruptedActivity=await detailAllowed(current)?t.state.activity:undefined;
  const interruptedRest=interruptedActivity ? restContext(await currentRest(t.state,t.now),t.state,t.now) : undefined;
  if(t.state.mode==="awake") {
    endActivity(t);
    t.state.activity=t.state.inBed?texts.read(t.state.config).inBed:texts.read(t.state.config).atHome;
  }
  const identity = await identityFor(peer),
    peers = await relatedPeers(identity),
    scope = scopeFor(identity);
  const last = inbox.at(-1);
  const epoch=await ruleVersion(scope);
  const inputIds=JSON.stringify(inbox.map(line=>line.id));
  const activeInputs="SELECT count(*) AS n FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND side='in' AND withheld=0 AND handled_at IS NULL";
  if(last && (await one<{n:number}>(activeInputs,inputIds))?.n!==inbox.length) return {status:"collecting"};
  const began=Date.now();
  const [chat, card, owner,prefs,images,sharedMemory,works,avoid,interactions] = await Promise.all([
    chatContext(peers, inbox,t.state,t.now), friendCard(scope,t.now),
    one<{ value: string }>("SELECT value FROM channel_state WHERE id='owner-peer'"),
    contactPreferences(identity,t.now),turnImages(inbox),sharedEntries(scope,t.now),workList(scope),avoidedTerms(scope),interactionContext(inbox),
  ]);
  const receipt=receiptForModel(t.state).lastAction;
  const ownScope=(tag?:string)=>tag===scope || (tag===siteScope && sharedDetail);
  let lastAction=ownScope(t.state.lastActionScope)?receipt:undefined;
  if(lastAction?.ref && ["read","play","rest","sleep","draw","room","reflect","share"].includes(lastAction.action) && !await detailAllowed(lastAction.ref)) lastAction=undefined;
  const attention=ownScope(t.state.attentionScope) && (!t.state.attentionActivity || await detailAllowed(t.state.attentionActivity))?t.state.attention:undefined;
  const cue = last ? chatRecallCue(chat) : idea || attention || "";
  const latest = last ? chat.unread.map(part=>part.text || "").join("\n") : cue;
  const styleCue = [latest,...chat.unread.map(part=>part.quote?.text)].filter(Boolean).join("\n");
  const [recalled,expressionGuide] = await Promise.all([
    recall([scope,siteScope],cue,t.now,chat.recentMemoryIds,!!last,latest),
    chatExpressionGuide(scope,peers,styleCue,cue,avoid,numbers.read(t.state.config)),
  ]);
  const context = recalled.filter(m=>!mentionsAvoided(m.body,avoid));
  const art=(await artForConversation(scope,peers,cue,context)).filter(a=>!mentionsAvoided(JSON.stringify(a),avoid));
  const shared = [...inbox].reverse().map(line => ({ line, link: sharedLink(line.body) })).find(item => item.link);
  let reading: Observation | undefined;
  if (shared?.link) {
    reading = await readMedia(shared.link, mediaAccess(t.state));
    if(reading.resolved) shared.link={...shared.link,...reading.resolved};
    if(shared.link.source==="bili" && shared.link.page && shared.link.page>1)
      for(const item of reading.items) {const url=new URL(item.url);url.searchParams.set("p",String(shared.link.page));item.url=url.href;}
    for (const item of reading.items.slice(0, 1))
      {
      const observation=remember(
        t,
        scope,
        "observation",
        reading.level + " · " + item.title + "\n" + item.body,
        { source: item.url,category:reading.level,evidence: JSON.stringify(["chat-in-" + shared.line.id]) },
      );
      if(reading.status==="ok" && !mentionsAvoided(item.title+" "+item.body,avoid)) {
        const id="book-"+createHash("sha256").update(scope+"\n"+item.url).digest("hex").slice(0,36);
        const work=newWork(scope,item.title,"reading","接着聊这篇",t.now,id);
        t.writes.push(work.write,workStep(id,scope,t.now,item.body||item.title,
          {url:item.url,level:reading.level,evidence:observation.id},observation.id),
          stmt("UPDATE works SET updated=? WHERE id=? AND scope=?",t.now,id,scope));
      }
      }
  }
  const chatFeeling=await relationshipMood(scope,t.now);
  const inferenceStart=Date.now();
  const prompt = {
      intent: last ? "接话" : "主动",
      friendCard:cardContext(card), expressionGuide,
      preferences:prefs,sharedMemories:sharedMemory.map(m=>({id:m.id,kind:m.kind,date:dayOf(m.made),topic:m.body,
        decisions:m.kind==="episode" && m.details?JSON.parse(m.details):undefined,due:m.due?shanghaiDate(m.due):undefined})),
      works:works.map(w=>({id:w.id,title:w.title,next:w.next,state:w.state,drawingState:w.drawingState,latest:w.steps[0]?.body.slice(0,240)})),
      episodeSources:chat.recentSources.map((l,i)=>({source:i+1,speaker:l.side==="in"?"好友":"鲸鱼娘",quote:l.body.slice(0,100)})),
      visuals:images.map(({url,...info})=>info),
      idea: last ? undefined : idea,
      self: persona(defs),
      relationship: identity === owner?.value ? "主人" : "好友",
      relationshipMood:chatFeeling,
      mood: currentMood(t.state,t.now).label,moodState:{label:currentMood(t.state,t.now).label,strength:currentMood(t.state,t.now).strength},
      time: shanghaiDate(t.now), sleep: await sleepContext(t.state, t.now, scope),
      receivedAt: last ? shanghaiDate(last.made) : undefined,
      interactions:interactions.length?interactions:undefined,
      activity: interruptedActivity,
      rest: interruptedRest,
      lastAction:mentionsAvoided(JSON.stringify(lastAction??null),avoid)?undefined:lastAction,
      attention: attention && !mentionsAvoided(attention,avoid)?attention:undefined,
      sharedLink: reading && { request:shared?.link, level: reading.level, status: reading.status,
        items: reading.items.filter(i=>!mentionsAvoided(i.title+" "+i.body,avoid)).slice(0, 1).map(item => ({ id:item.id, title: item.title, body: clip(item.body, 900), url: item.url })) },
      context: remembered(context).map(m => ({
        ...m, text: clip(m.text, 320),
        speaker: m.id.startsWith("chat-in-") ? "好友" : m.id.startsWith("chat-out-") ? "鲸鱼娘" : undefined,
      })),
      channel: "QQ",
      incomingVoice: !!last?.voice,
      art,
      stickers: stickerChoices,
      references: referenceChoices,
      recent: chat.recent,
      unread: chat.unread,
  };
  let response=await think(chatInstructions(prompt),fitChatPrompt(prompt,numbers.read(t.state.config).chatContextChars),t.now,"chat",images.length?images.map(i=>i.url):undefined,images.length?"chat_vision":"chat");
  if(last && response.decision!=="silent" && response.action==="read" && !mentionsAvoided(JSON.stringify(response.media??{}),avoid)) {
    const request=mediaSchema.safeParse(response.media);
    const result=request.success && !isBiliAccountRead(request.data) ? await perceive(t,request.data,scope) : undefined;
    const toolResult=result && request.success ? {status:result.status,summary:readingOutcome({...request.data,...result}),level:result.level,coverage:result.coverage,nextPage:result.nextPage,nextOffset:result.nextOffset,atEnd:result.atEnd,
      items:result.items.filter(i=>!mentionsAvoided(i.title+" "+i.body,avoid)).slice(0,6).map(i=>({...i,body:clip(i.body,3000)})),
      comments:result.comments?.filter(c=>!mentionsAvoided(c.text,avoid)).slice(0,16),filteredCount:result.filteredCount} :
      {status:"unavailable_in_chat",summary:request.success ? "账号里的私人列表只供自己翻阅。" : actionProblem(request.error)};
    const replyPrompt={...prompt,toolResult};
    response=await think(chatInstructions(replyPrompt),fitChatPrompt(replyPrompt,numbers.read(t.state.config).chatContextChars),t.now,"chat",
      images.length?images.map(i=>i.url):undefined,"chat_read_reply");
    delete response.action;
  }
  response=await reviewSleepReply(chat.unread,response,input=>
    think(chatTimingReview,JSON.stringify(input),t.now,"chat",undefined,"chat_timing_review"));
  if(await ruleVersion(scope)!==epoch) return {status:"collecting"};
  if(!last && !(await chatContacts(t.now+Math.max(0,Date.now()-began),reminder?identity:undefined)).some(c=>c.identity===identity && c.peer===peer))
    return {status:"deferred"};
  t.writes.push(stmt("UPDATE resident SET revision=CASE WHEN (SELECT count(*) FROM memory_rules WHERE scope=?)=? AND ("+activeInputs+")=? THEN revision ELSE NULL END WHERE id=?",
    scope,epoch,inputIds,inbox.length,residentId));
  if(interactions.length) t.now+=Math.max(0,Date.now()-began);
  const sleepInteraction=interactions.length ? await applySleepInteraction(t,defs,response.sleepAction) : undefined;
  markInboxRead(t, scope, inbox);
  t.writes.push(...profileWrites(scope,response.profile,inbox));
  for(const note of Array.isArray(response.visualNotes)?response.visualNotes.slice(0,6):[]) {
    const visual=images[Number(note?.image)-1],body=clip(note?.description,350);
    if(visual && body && !mentionsAvoided(body,avoid))
      remember(t,scope,"observation",body,{category:"chat_image",evidence:JSON.stringify(["chat-in-"+inbox[visual.message-1].id])});
  }
  const info={intent:last?"reply":reminder?"reminder":"opener",channel:"QQ",grounding:response.grounding,
    persona:defs.find(v=>v.name==="persona")?.id??"initial",memories:context.map(m=>m.id),
    history:{turns:chat.recent.length,messages:chat.recent.reduce((count,turn)=>count+turn.messages.length,0),from:chat.recent[0]?.time},
    incoming:inbox.length,inputs:inbox.map(l=>l.id),images:images.length,pause:last?t.now-last.made:null,sleepInteraction,
    contextMs:inferenceStart-began,modelMs:Date.now()-inferenceStart};
  if (response.decision === "silent" || mentionsAvoided(JSON.stringify([response.messages,response.text,response.draw,response.work]),avoid)) {
    t.writes.push(...commitmentWrites(scope,response,card.promises,inbox,[],t.now,[]),...sharedWrites(scope,response,inbox,t.now,sharedMemory,[],chat.recentSources),
      trace(scope,t.now,"silent",info));
    return { status: "read" };
  }
  if(last && response.action==="alarm") {
    const command=actionSchema.shape.alarm.safeParse(response.alarm);
    try {
      if(!command.success || !command.data) throw Error(lifeErrors.alarmTime);
      const summary=setAlarm(t.state,command.data,t.now);
      remember(t,scope,"event",summary,{evidence:JSON.stringify(["chat-in-"+last.id])});
      response.messages=[summary];
    } catch(error) { response.messages=["闹钟没有改动。"+(error instanceof Error?error.message:"请再告诉我一次时间。")]; }
  } else if(last && /闹钟/.test(last.body) && /(?:闹钟.{0,8}(?:已[经]?|设好|定好|关掉)|已经.{0,10}(?:设好|定好|设了|定了).{0,8}闹钟)/.test(JSON.stringify(response.messages??response.text))) {
    response.messages=["这次还没有改闹钟。你希望它在上海时间几点响？"];
  }
  const parts: string[] = (Array.isArray(response.messages) ? response.messages : [response.text])
    .map((part: unknown) => clip(part, 1400)).filter(Boolean);
  if (parts.length > 4) parts.splice(3, parts.length - 3, clip(parts.slice(3).join("\n"), 1400));
  let media: string | null = null;
  const format=voicePreference(prefs,t.now);
  const voice = !!parts.length && format!=="text" && (format==="voice" || response.voice===true || (response.voice!==false && !!last?.voice && !response.reuse && !clip(response.draw)));
  if(voice && parts.length>1 && parts.join("\n").length<=1400) parts.splice(0,parts.length,parts.join("\n"));
  let job:string|undefined;
  if (response.reuse && (art.some((a) => a.id === response.reuse) || communitySticker(response.reuse)))
    media = response.reuse;
  else if (clip(response.draw)) {
    const commitment=card.promises.find(p=>p.id===response.drawFor && /画|绘|头像|插图/.test(p.body));
    const mark=t.writes.length;
    try {
      job=(await queuePainting(t,scope,clip(response.draw,260),defs.find(v=>v.name==="style")?.value??"",clip(response.reference,45),peer,last?.id,clip(response.work?.id,100),commitment?.id)).id;
      for(let i=parts.length-1;i>=0;i--) if(/画好[了啦]|画完[了啦]|刚画[的好完]|这[张幅]是我.*画|画给你看了/.test(parts[i])) parts.splice(i,1);
      if(!parts.length) parts.push("我来画，画好了给你看。");
    } catch(error) {
      t.writes.length=mark;
      parts.splice(0,parts.length,"这次没有排入画稿。"+actionProblem(error));
      delete response.work;
      delete response.promise;
    }
  }
  if(voice && media && parts.length) parts.push("");
  if (!parts.length) {
    if (!media) throw Error(lifeErrors.chatDecision);
    parts.push("");
  }
  const batch = crypto.randomUUID();
  const sentAt = Math.max(t.now, last?.made ?? 0);
  const sent:SourceLine[]=[];
  parts.forEach((text, i) => {
    const end = i === parts.length - 1;
    const id = i === 0 ? batch : crypto.randomUUID();
    sent.push({id,body:text,side:"out",made:sentAt,peer});
    t.writes.push(stmt(
      "INSERT INTO messages(id,peer,made,side,body,art,reply_to,voice,batch_id,seq) VALUES(?,?,?,'out',?,?,?,?,?,?)",
      id, peer, sentAt, text, end ? media : null, last?.id ?? null, voice && !!text && !(end && media) ? 1 : 0, batch, i + 1,
    ));
  });
  t.writes.push(...commitmentWrites(scope,response,card.promises,inbox,sent,t.now,t.newMem,job),
    ...sharedWrites(scope,response,inbox,t.now,sharedMemory,sent,chat.recentSources),
    ...await editWork(scope,job?null:response.work,t.now,t.newMem,inbox.map(l=>"chat-in-"+l.id)),
    trace(scope,t.now,"queued",{...info,parts:parts.length,voice,art:media,job},batch));
  return { status: "queued", id: batch };
}
