import { numbers } from "../config/numbers.ts";
import {
  readingSources,
  readActions,
  type ReadRequest,
  type Observation,
  type Network,
} from "./media/reading.ts";
import { readBili } from "./media/bilibili.ts";
import { readHey } from "./media/heybox.ts";

export {
  historyCursor,
  isBiliAccountRead,
  readingSources,
  readActions,
  type ReadRequest,
  type Observation,
  type Story,
} from "./media/reading.ts";
export { plain } from "./media/network.ts";
export { cleanReplies, usableName } from "./media/bilibili.ts";
export { sharedLink } from "./media/shared-link.ts";

export async function readMedia(
  q: ReadRequest,
  net: Network = {},
): Promise<Observation> {
  try {
    if (!q || !readingSources.includes(q.source)) throw Error("unsupported_source");
    if (!readActions.includes(q.action) || (q.source==="heybox" && !["browse","search","open","comments"].includes(q.action))) throw Error("unsupported_action");
    if (q.page!==undefined && (!Number.isInteger(q.page) || q.page<1 || q.page>numbers.defaults.mediaPageMax)) throw Error("invalid_page");
    if (q.source==="heybox") return await readHey(q,net);
    return await readBili(q,net);
  } catch (e) {
    const message = e instanceof Error ? e.message : "unavailable";
    return {
      level: "unavailable",
      status: /^[a-z_\d-]{1,45}$/.test(message) ? message : "network_error",
      items: [],
    };
  }
}
