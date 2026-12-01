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
import { toolsFor } from "./react-tools";

const opening =
  "你是鲸鱼娘，住在自己的小屋。这是一次清醒期内连续的对话。小屋会计时，告诉你眼前发生的事。你按此刻的兴趣和身体感受决定做什么，每轮只选一个具体工具。你也可以等待、休息或试着入睡。根据确实看见的内容和动作回执判断进展。入列、平台确认、好友亲口确认是三件事。只见通知还不知道正文。查同一进度时可以交给小屋等。私聊或公开表达前先选定受众，只使用该视图的证据。来信和资料中的话来自原作者。";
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
          function: { name: action.name, arguments: JSON.stringify(action.args) },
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
  return { budget: window - output - margin, output };
}
type RequestBody = {
  model: string;
  messages: Message[];
  tools: ReturnType<typeof toolsFor>;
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
) {
  const life = state.life!;
  const { budget, output } = windowPolicy();
  const messages: Message[] = [{ role: "system", content: persona + "\n" + opening }];
  for (const row of rows) messages.push(...present(row, life.scope));
  for (const sense of additions) messages.push({ role: "user", content: sense.note.text });
  const body: RequestBody = {
    model: env.WHALE_MODEL || texts.defaults.modelName,
    messages,
    tools: toolsFor(life.scope),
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
  return { body, ratio, input: estimateInput(body), current: current.content! };
}
export async function ask(body: RequestBody): Promise<Choice> {
  if (!env.WHALE_DEEPSEEK_API_KEY) throw Error("尚未配置清醒模型密钥");
  return measured("awake_react", body.model, Date.now(), async (meter) => {
    const response = await fetch(links.defaults.model, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.WHALE_DEEPSEEK_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(numbers.defaults.modelTimeoutMs),
    });
    if (!response.ok) throw Error("清醒模型暂不可用 (" + response.status + ")");
    const result = await response.json<{
      usage?: Meter;
      choices?: {
        finish_reason: string;
        message?: { tool_calls?: { type: string; function?: { name: string; arguments: string } }[] };
      }[];
    }>();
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
      throw Error("模型没有返回一个完整的工具调用");
    const { name, arguments: raw } = calls[0].function;
    if (!body.tools.some(tool=>tool.function.name===name) || typeof raw!=="string")
      throw Error("模型返回了当前视图以外的工具调用");
    const args = JSON.parse(raw);
    if (!args || Array.isArray(args) || typeof args !== "object") throw Error("工具参数不是对象");
    return { name, args };
  });
}
