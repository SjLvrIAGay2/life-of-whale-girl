import { qqErrors } from "../../config/texts/errors.ts";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { limited } from "../security";
import { qqConfig } from "./credentials";
import { acceptQQ } from "./inbox";

function signingKey(secret: string) {
  const seed = Buffer.from(secret.repeat(32)).subarray(0, 32);
  return createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]),
    format: "der",
    type: "pkcs8",
  });
}
export function checkQQ(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
) {
  if (!/^\d{9,13}$/.test(timestamp) || !/^([\da-f]{2}){64}$/i.test(signature))
    return false;
  return verify(
    null,
    Buffer.from(timestamp + body),
    createPublicKey(signingKey(secret)),
    Buffer.from(signature, "hex"),
  );
}
export function qqChallenge(secret: string, ts: string, token: string) {
  if (
    !/^\d{9,13}$/.test(ts) ||
    typeof token !== "string" ||
    !/^[A-Za-z0-9_./+=-]{1,128}$/.test(token)
  )
    throw Error(qqErrors.signature);
  return {
    plain_token: token,
    signature: sign(null, Buffer.from(ts + token), signingKey(secret)).toString(
      "hex",
    ),
  };
}

export async function qqEvent(r: Request) {
  const config = await qqConfig();
  if (!config.secret)
    return Response.json({ message: qqErrors.credentials }, { status: 503 });
  if (!r.body) return new Response(null, { status: 400 });
  const raw = new TextDecoder().decode(await limited(r.body, 64000));
  const x = JSON.parse(raw);
  if (x.op === 13)
    return Response.json(
      qqChallenge(
        config.secret,
        String(x.d?.event_ts ?? ""),
        x.d?.plain_token ?? "",
      ),
    );
  const ts = r.headers.get("x-signature-timestamp") ?? "";
  if (
    !checkQQ(
      config.secret,
      ts,
      raw,
      r.headers.get("x-signature-ed25519") ?? "",
    ) ||
    Math.abs(Date.now() / 1000 - Number(ts)) > 600
  )
    return new Response(null, { status: 401 });
  if (x.op === 1) return Response.json({ op: 11, d: x.d });
  await acceptQQ(x);
  return Response.json({ op: 12, d: 0 });
}
