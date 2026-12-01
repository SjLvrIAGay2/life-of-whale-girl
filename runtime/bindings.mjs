import { qqVoiceCodec } from "./qq-codec.mjs";
import { localEmbedding } from "./embedding.mjs";
import { ProxyAgent } from "undici";
process.umask(0o077);
const imageProxy = process.env.WHALE_OPENAI_PROXY
  ? new ProxyAgent(process.env.WHALE_OPENAI_PROXY)
  : undefined;
export const env = {
  ...process.env,
  WHALE_SELF_HOSTED: "1",
  WHALE_QQ_VOICE: qqVoiceCodec,
  WHALE_MEMORY_EMBED: localEmbedding(process.env.WHALE_EMBED_DIR),
  WHALE_IMAGE_TRANSPORT: imageProxy && {
    fetch: (request) => fetch(request, { dispatcher: imageProxy }),
  },
};
export const waitUntil = (promise) => {
  void promise.catch(() => {});
};
