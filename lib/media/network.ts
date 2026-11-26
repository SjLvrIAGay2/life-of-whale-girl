import { services } from "../../config/operator/services.ts";
import { numbers } from "../../config/numbers.ts";
import type { Network } from "./reading.ts";

const userAgent = services.mediaUserAgent;
export function plain(value: unknown, max = 450) {
  return String(value ?? "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(
      /&(?:nbsp|amp|lt|gt|quot|#39);/g,
      (v) =>
        ({
          "&amp;": "&",
          "&lt;": "<",
          "&gt;": ">",
          "&quot;": '"',
          "&#39;": "'",
        })[v] ?? " ",
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
export async function read(
  url: URL,
  net: Network,
  headers: Record<string, string> = {},
) {
  const options: RequestInit = {
    headers: { "User-Agent": userAgent, ...headers },
    signal: AbortSignal.timeout(numbers.defaults.mediaTimeoutMs),
    redirect: "manual",
  };
  const r = await (net.request ?? fetch)(url, options);
  if (!r.ok) {
    throw Error(
      r.status === 412 || r.status === 429
        ? "rate_limited"
        : "upstream_" + r.status,
    );
  }
  const reader = r.body?.getReader();
  if (!reader) throw Error("empty_response");
  const decoder = new TextDecoder();
  let n = 0,
    s = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    n += chunk.value.length;
    if (n > numbers.defaults.mediaMaxBytes) {
      await reader.cancel();
      throw Error("too_large");
    }
    s += decoder.decode(chunk.value, { stream: true });
  }
  return s + decoder.decode();
}
