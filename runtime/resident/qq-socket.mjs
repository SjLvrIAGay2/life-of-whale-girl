import { setTimeout as delay } from "node:timers/promises";
import { writeFile } from "node:fs/promises";

async function record(state, code = 0) {
  if (process.env.WHALE_BRIDGE_STATUS)
    await writeFile(
      process.env.WHALE_BRIDGE_STATUS,
      JSON.stringify({ time: new Date().toISOString(), state, code }),
    ).catch(() => {});
}

export async function runQQ(send, signal) {
  const ready = async () => {
    await record("ready");
    await send({ action: "ready" }).catch(() => {});
  };
  let sequence = null,
    session = null,
    backoff = 2500;
  while (!signal.aborted) {
    try {
      await record("requesting_gateway");
      if(signal.aborted) break;
      const transport = await send({ action: "gateway" }),
        gateway = new URL(transport.url);
      if (
        gateway.protocol !== "wss:" ||
        !/(^|\.)(qq\.com|qqbot\.cn)$/.test(gateway.hostname)
      )
        throw Error("不受支持的 QQ 网关");
      await record("connecting");
      if(signal.aborted) break;
      await new Promise((resolve) => {
        const ws = new WebSocket(gateway);
        let timer, readyUpdate,
          closing=false,
          failed=false,
          pending = Promise.resolve(),
          acked = true;
        const stop=()=>{
          if(closing) return;
          closing=true;
          clearInterval(timer);
          ws.close();
        };
        const heartbeat=()=>{
          if(closing) return;
          try { ws.send(JSON.stringify({op:1,d:sequence})); }
          catch { stop(); }
        };
        signal.addEventListener("abort", stop, { once: true });
        ws.onmessage = (e) => {
          if(closing) return;
          let frame;
          try {
            frame = JSON.parse(String(e.data));
            if(!Number.isInteger(frame?.op)) return stop();
          } catch {
            stop();
            return;
          }
          // Voice recognition can span heartbeat intervals. Keep dispatches ordered
          // while answering the transport independently of a slow attachment.
          if (frame.op === 11) {
            acked = true;
            if (session && !readyUpdate) readyUpdate=ready().finally(()=>{readyUpdate=undefined;});
            return;
          }
          if (frame.op === 1) {
            heartbeat();
            return;
          }
          pending = pending
            .then(async () => {
              if(failed) return;
              switch (frame.op) {
                case 10:
                  await record("identifying");
                  if(closing) return;
                  ws.send(
                    JSON.stringify(
                      session
                        ? {
                            op: 6,
                            d: {
                              token: "QQBot " + transport.token,
                              session_id: session,
                              seq: sequence,
                            },
                          }
                        : {
                            op: 2,
                            d: {
                              token: "QQBot " + transport.token,
                              intents: 1 << 25,
                              shard: [0, 1],
                              properties: {
                                $os: "windows",
                                $browser: "whale-home",
                                $device: "whale-home",
                              },
                            },
                          },
                    ),
                  );
                  clearInterval(timer);
                  timer = setInterval(
                    () => {
                      if (!acked) {
                        stop();
                        return;
                      }
                      acked = false;
                      heartbeat();
                    },
                    Math.max(1000, Number(frame.d.heartbeat_interval) || 30000),
                  );
                  break;
                case 0:
                  if (frame.t === "READY" || frame.t === "RESUMED") {
                    await ready();
                    backoff = 2500;
                  }
                  if (frame.t === "READY") {
                    session = frame.d.session_id;
                    sequence = null;
                  }
                  if (frame.t === "C2C_MESSAGE_CREATE" || frame.t === "C2C_MESSAGE_RECALL")
                    await send({ action: "event", event: frame });
                  if (Number.isInteger(frame.s)) sequence = frame.s;
                  break;
                case 9:
                  if (!frame.d) {
                    sequence = null;
                    session = null;
                  }
                  failed=true;
                  stop();
                  break;
                case 7:
                  failed=true;
                  stop();
                  break;
              }
            })
            .catch(() => {
              // Keep the last committed sequence. Later frames must be replayed in order.
              failed=true;
              stop();
            });
        };
        ws.onclose = async (event) => {
          closing=true;
          clearInterval(timer);
          signal.removeEventListener("abort", stop);
          await Promise.all([pending,readyUpdate]);
          await record("closed", event.code);
          if ([4006, 4007, 4009, 4900].includes(event.code)) {
            session = null;
            sequence = null;
          }
          resolve();
        };
        ws.onerror = stop;
      });
    } catch (e) {
      await record(
        e.message.includes("网关")
          ? "unexpected_gateway"
          : e.message.startsWith("小站状态")
            ? "site_response"
            : "network_unavailable",
        Number(e.message.match(/\d{3}$/)?.[0]) || 0,
      );
    }
    if (!signal.aborted)
      await delay(backoff, undefined, { signal }).catch(() => {});
    backoff = Math.min(60000, backoff * 2);
  }
}
