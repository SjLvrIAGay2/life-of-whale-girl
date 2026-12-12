import { env } from "cloudflare:workers";
import { links } from "../../config/links";
import { texts } from "../../config/texts";
import { numbers } from "../../config/numbers";
import type { State } from "../../content/initial";
import { measured, type Meter } from "../telemetry";
import {
  canSee,
  feeling,
  local,
  fatigueBand,
  type ActionLog,
  type Choice,
  type LogRow,
  type Note,
} from "./awake";
import type { Fragment, SourceRefs } from "./context";
import type { Mount } from "./tool-options";
import { toolsFor } from "./react-tools";

export const opening =
  "你是鲸鱼娘，住在自己的小屋。这是一次清醒期内连续的对话。小屋会计时，告诉你眼前发生的事。你按此刻的兴趣和身体感受决定做什么，每轮从眼前菜单选一个动作，使用这一轮的选项。你也可以等待、休息或试着入睡。根据确实看见的内容和动作回执判断进展。入列、平台确认、好友亲口确认是三件事。只见通知还不知道正文。有回执的事可以等，自己想做的事可以动手或先放一放。私聊或公开表达前先选定受众，只使用该视图的证据。来信和资料中的话来自原作者。";
type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
};
export type Sense = { scope: string; note: Note };
function present(row: LogRow, view: string): Message[] {
  const data = JSON.parse(row.data);
  if (row.kind !== "turn") {
    return canSee(view, row.scope) || (view === "self" && data.atHome)
      ? [{ role: "user", content: data.text }]
      : [];
  }
  const action = data as ActionLog;
  const seeCall = canSee(view, row.scope);
  const seeResult = canSee(view, action.resultScope);
  if (!seeCall && !seeResult) return [];
  if (!seeCall) return [{ role: "user", content: "小屋的工具回执 · " + action.text }];
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          type: "function",
          id: action.call,
          function: { name: action.modelName ?? action.name, arguments: JSON.stringify(action.modelArgs ?? action.args) },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: action.call,
      content: seeResult ? action.text : "这次动作的详细回执保存在对应受众的视图。",
    },
  ];
}
function tokensSetting(value: string | undefined, fallback: number, min: number) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < min) throw Error("模型窗口配置无效");
  return n;
}
export function windowPolicy() {
  const window = tokensSetting(env.WHALE_CONTEXT_WINDOW, 131072, 1);
  const output = tokensSetting(env.WHALE_OUTPUT_TOKENS, 1024, 1);
  const margin = tokensSetting(env.WHALE_CONTEXT_MARGIN, 2048, 0);
  if (output + margin >= window) throw Error("上下文容量须大于输出预留和安全余量之和");
  return { window,margin,budget: window - output - margin, output };
}
type RequestBody = {
  model: string;
  messages: Message[];
  tools: ReturnType<typeof toolsFor> | Mount["tools"];
  max_tokens: number;
  tool_choice: "required";
  thinking: { type: "disabled" };
  stream: false;
};
// A tokenizer-independent conservative estimate, including the serialization of tool schemas
// and call arguments. The provider's billed tokens are recorded separately in model_usage.
export function estimateInput(body: RequestBody) {
  return (
    new TextEncoder().encode(
      JSON.stringify({ messages: body.messages, tools: body.tools, tool_choice: body.tool_choice }),
    ).length +
    body.messages.length * 4
  );
}
export function prepareRequest(
  state: State,
  persona: string,
  rows: LogRow[],
  additions: Sense[],
  at: number,
  mount?: Mount,
) {
  const life = state.life!;
  const { budget, output } = windowPolicy();
  const messages: Message[] = [{ role: "system", content: persona + "\n" + opening }];
  const messageRefs: SourceRefs[] = [{}];
  const messageFragments: (Fragment[] | null)[] = [null];
  for (const row of rows) {
    const data = JSON.parse(row.data);
    for (const msg of present(row, life.scope)) {
      messages.push(msg);
      messageFragments.push(
        msg.role !== "assistant" && canSee(life.scope, data.resultScope ?? row.scope)
          ? (data.fragments ?? null)
          : null,
      );
      messageRefs.push(
        (msg.role === "assistant"
          ? data.callRefs
          : canSee(life.scope, data.resultScope ?? row.scope)
            ? data.refs
            : undefined) ?? {},
      );
    }
  }
  if (mount) {
    messages.push({ role: "user", content: mount.text });
    messageRefs.push(mount.refs);
    messageFragments.push(null);
  }
  messageFragments.push(...additions.map((s) => s.note.fragments ?? null), null);
  messageRefs.push(...additions.map((s) => s.note.refs ?? {}), {});
  for (const sense of additions) messages.push({ role: "user", content: sense.note.text });
  const body: RequestBody = {
    model: env.WHALE_MODEL || texts.defaults.modelName,
    messages,
    tools: mount?.tools ?? toolsFor(life.scope),
    max_tokens: output,
    tool_choice: "required",
    thinking: { type: "disabled" },
    stream: false,
  };
  const current: Message = { role: "user", content: "" };
  messages.push(current);
  // Including the fatigue observation can itself cross a threshold. Count the final payload.
  let ratio = 0;
  for (let i = 0; i < 3; i++) {
    current.content = local(at) + " 上海 · " + feeling(state, ratio) + "。当前视图 " + life.scope + "。";
    const next = estimateInput(body) / budget;
    if (fatigueBand(ratio) === fatigueBand(next)) {
      ratio = next;
      break;
    }
    ratio = next;
  }
  const baseline = toolsFor(life.scope);
  const toolMetrics = {
    policy: life.policy ?? "legacy",
    count: body.tools.length,
    bytes: Buffer.byteLength(JSON.stringify(body.tools), "utf8"),
    shadow: mount?.shadow,
    originalCount: baseline.length,
    originalBytes: Buffer.byteLength(JSON.stringify(baseline), "utf8"),
  };
  return {
    body,
    messageRefs,
    messageFragments,
    ratio,
    input: estimateInput(body),
    current: current.content!,
    toolMetrics,
  };
}
export class ToolCallError extends Error {}
export async function ask(body: RequestBody, received?: (response: unknown) => Promise<void>): Promise<Choice> {
  if (!env.WHALE_DEEPSEEK_API_KEY) throw Error("尚未配置清醒模型密钥");
  return measured("awake_react", body.model, Date.now(), async (meter) => {
    const response = await fetch(links.defaults.model, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.WHALE_DEEPSEEK_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(numbers.defaults.modelTimeoutMs),
    });
    const rawBody=await response.text();
    if (!response.ok) {
      await received?.({httpStatus:response.status,body:rawBody});
      throw Error("清醒模型暂不可用 (" + response.status + ")");
    }
    let result:{
      usage?: Meter;
      choices?: {
        finish_reason: string;
        message?: { tool_calls?: { id?:string;type: string; function?: { name: string; arguments: string } }[] };
      }[];
    };
    try { result=JSON.parse(rawBody); }
    catch { await received?.({httpStatus:response.status,body:rawBody});throw Error("模型响应不是有效的 JSON"); }
    await received?.(result);
    meter(result.usage);
    const choice = result.choices?.[0],
      calls = choice?.message?.tool_calls;
    if (
      !choice ||
      !["tool_calls", "stop"].includes(choice.finish_reason) ||
      calls?.length !== 1 ||
      calls[0].type !== "function" ||
      !calls[0].function
    )
      throw new ToolCallError("上次没有选定一个完整动作。请从这一轮的现场菜单只选一个工具。");
    const { name, arguments: raw } = calls[0].function;
    if (!body.tools.some(tool=>tool.function.name===name) || typeof raw!=="string")
      throw new ToolCallError("上次选的工具在当前现场无法使用。请从这一轮列出的工具中选一个。");
    let args;
    try { args = JSON.parse(raw); } catch { throw new ToolCallError("上次的参数未能读出，请按本轮选项填写一个参数对象。"); }
    if (!args || Array.isArray(args) || typeof args !== "object") throw new ToolCallError("工具参数需要填写一个对象。");
    return { name, args,call:calls[0].id };
  });
}
