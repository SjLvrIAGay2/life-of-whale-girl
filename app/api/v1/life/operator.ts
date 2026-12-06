import type { Statement } from "../../../../db/connection";
import { apiErrors } from "../../../../config/texts/errors.ts";
import { numbers } from "../../../../config/numbers.ts";
import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { one, stmt } from "../../../../db/connection";
import { currentSetting, saveVersion } from "../../../../db/settings";
import { currentOverrides, house, commit, tickLock, unlock } from "../../../../db/resident";
import { arrange } from "../../../../lib/cabin-furniture";
import { recall } from "../../../../lib/life/memory-recall";
import { readWithDesk as readMedia } from "../../../../lib/media-bridge";
import { configureQQ } from "../../../../lib/qq/credentials";
import { issuePair } from "../../../../lib/qq/pairing";
import { input, json, operator } from "../../../../lib/security";
import { recipe, testRecipe, toolName } from "../../../../lib/toolbox";
import { manageRemote, registerRemote } from "../../../../lib/remote-tools";
import { compareVersions } from "../../../../lib/replay";
import { healthProbe } from "./health";
import { studioRequest } from "./studio";

export async function operatorRequest(op: string, req: Request) {
  if (!["studio","health","clock-key","bridge-key","qq-config","qq-pair","mcp","media","recall","setting","room","name"].includes(op))
    return json({error:apiErrors.unavailable},404);
  if (!operator(req)) return json({ error: apiErrors.ownerCredentials }, 401);
  const b = await input(req,op==="studio"?80000:numbers.defaults.requestMaxBytes);
  if (op === "studio") return studioRequest(b);
  if (op === "health") return healthProbe(b.probe);
  if (
    (op === "clock-key" || op === "bridge-key") &&
    typeof b.key === "string" &&
    b.key.length > 32 &&
    b.key.length < 512
  ) {
    await stmt(
      "INSERT INTO channel_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      op,
      createHash("sha256").update(b.key).digest("hex"),
    ).run();
    return json({ ok: true });
  }
  if (op === "qq-config") {
    await configureQQ(String(b.appId), String(b.secret));
    return json({ ok: true });
  }
  if (op === "qq-pair") {
    return json({ code: await issuePair(), expiresIn: 600 });
  }
  if (op === "mcp") {
    if(["test","revoke","pause","resume","run"].includes(b.action)) return json(await manageRemote(b.alias,b.action,b.args));
    await registerRemote(b);
    await stmt(
      "DELETE FROM channel_state WHERE id=?",
      "proposal/" + b.alias,
    ).run();
    return json({ ok: true });
  }
  if (op === "media") {
    return json(
      await readMedia(b, {
        overrides: await currentOverrides(),
        biliCookie: env.BILI_COOKIE,
        heyCookie: env.HEYBOX_COOKIE,
      }),
    );
  }
  if (op === "recall") {
    return json(
      await recall(
        ["public", "self"],
        String(b.cue ?? "").slice(0, 200),
        Date.now(), [], true,
      ),
    );
  }
  if (op === "setting") {
    if(b.action==="compare" || b.action==="replay") return json(await compareVersions(b.id,b.action==="replay",b.scenario));
    const name = toolName.parse(b.name);
    if (
      !/^(persona|style|routine|writing|reflection|skill-[\w-]+|tool-[\w-]+)$/.test(
        name,
      )
    )
      throw Error(apiErrors.restrictedSetting);
    const prev = await currentSetting(name);
    let value: string;
    if (b.restore) {
      const old = await one<{ value: string }>(
        "SELECT value FROM agent_versions WHERE id=? AND name=?",
        b.restore,
        name,
      );
      if (!old) throw Error(apiErrors.missingVersion);
      value = old.value;
    } else if (name.startsWith("tool-")) {
      await testRecipe(b.value);
      value = JSON.stringify(recipe.parse(b.value));
    } else {
      if (
        typeof b.value !== "string" ||
        !b.value.trim() ||
        b.value.length > 2000
      )
        throw Error(apiErrors.settingLength);
      value = b.value.trim();
    }
    await saveVersion(name, value, prev?.id ?? null, Date.now()).run();
    return json({ ok: true });
  }
  if (op === "room" || op === "name") {
    const now = Date.now(),
      token = await tickLock(now);
    if (!token) return json({ error: apiErrors.busy }, 409);
    try {
      const { state } = await house();
      const writes:Statement[]=[];
      if (op === "room") writes.push(...(await arrange(state,b)).writes);
      else {
        if (
          typeof b.name !== "string" ||
          !b.name.trim() ||
          b.name.length > 40
        )
          throw Error(apiErrors.nameLength);
        state.name = b.name.trim();
      }
      await commit(token, state, writes);
      return json({ ok: true, room: state.room, name: state.name });
    } finally {
      await unlock(token);
    }
  }
  return json({ error: apiErrors.unknownOperation }, 404);
}
