import { apiErrors } from "../../../../config/texts/errors.ts";
import { projectHome, publicHome } from "../../../../lib/public-page";
import { house, houseSnapshot, commit, tickLock, unlock } from "../../../../db/resident";
import { json } from "../../../../lib/security";
import { editSite } from "../../../../lib/studio";

export async function studioRequest(b: { op?: unknown }) {
  const now = Date.now();
  if (["inspect", "catalog", "sources", "preview"].includes(String(b.op))) {
    return houseSnapshot(async snapshot => {
      let home: Awaited<ReturnType<typeof publicHome>> | undefined;
      const { result } = await editSite(b, now, async site => {
        home = await projectHome(snapshot, site);
        return home;
      });
      return json(b.op === "preview" ? { ...result as object, home } : result);
    });
  }
  const lock = await tickLock(now);
  if (!lock) return json({ error: apiErrors.savingLocal }, 409);
  try {
    const { state } = await house();
    const { writes, result } = await editSite(b, now, publicHome);
    if (writes.length) await commit(lock, state, writes);
    return json(result);
  } finally {
    await unlock(lock);
  }
}
