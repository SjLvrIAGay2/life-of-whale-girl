import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readMedia } from "../lib/media.ts";
import { runQQ } from "../runtime/resident/qq-socket.mjs";
export { runQQ };
import { windowsTransport } from "./bridge-http.mjs";
export async function runBridge({ origin, access, key }, signal) {
  const site = new URL(origin);
  if (site.protocol !== "https:" || !site.hostname.endsWith(".chatgpt.site"))
    throw Error("需要小站的正式 HTTPS 地址");
  const send =
    process.platform === "win32"
      ? windowsTransport(signal)
      : async (body) => {
          const response = await fetch(
            new URL("/api/v1/life/qq-bridge", site.origin),
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "OAI-Sites-Authorization": "Bearer " + access,
                "x-whale-bridge": key,
              },
              redirect: "error",
              body: JSON.stringify(body),
              signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
            },
          );
          if (!response.ok) throw Error("小站状态 " + response.status);
          return response.json();
        };
  const reading = serveReads(send, signal);
  await runQQ(send, signal);
  await reading;
}
async function serveReads(send, signal) {
  while (!signal.aborted) {
    try {
      const { jobs } = await send({ action: "reads" });
      for (const job of jobs) {
        if (job.request.source !== "bili") continue;
        const observation = await readMedia(job.request, {
          overrides: job.overrides,
          biliCookie: process.env.BILI_COOKIE,
        });
        await send({
          action: "read-result",
          id: job.id,
          created: job.created,
          observation,
        });
      }
    } catch {
      /* Retry reads after network interruptions. */
    }
    await delay(6000, undefined, { signal }).catch(() => {});
  }
}
if (
  process.env.WHALE_SELF_HOSTED !== "1" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const ctl = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => ctl.abort());
  await runBridge(
    {
      origin: process.env.WHALE_SITE_ORIGIN,
      access: process.env.WHALE_SITE_ACCESS,
      key: process.env.WHALE_BRIDGE_KEY,
    },
    ctl.signal,
  );
}
