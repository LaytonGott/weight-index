import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";

const header = /^Ed25519 key=([0-9a-f]{64}),ts=([1-9][0-9]{9}),nonce=([0-9a-f]{64}),sig=([0-9a-f]{128})$/;
export type SignedWrite = {
  authorization: string;
  method: string;
  path: string;
  body: Uint8Array;
};

// Internal only. A valid signature alone confers no permission without a DB receipt.
export function checkSignature(audience: string, request: SignedWrite) {
  if (request.method !== "POST" || !/^\/api\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(request.path)
    || request.body.byteLength > 16384 || request.authorization.length > 320) return null;
  const match = header.exec(request.authorization);
  if (!match) return null;
  const [, key, ts, nonce, signature] = match;
  if (!key || !ts || !nonce || !signature) return null;
  try {
    const url = new URL(audience);
    if (url.origin !== audience || (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return null;
    const message = Buffer.from([
      "weight-index/v2", audience, request.method, request.path, ts, nonce,
      createHash("sha256").update(request.body).digest("hex"),
    ].join("\n"));
    const pub = Buffer.from(key, "hex");
    const sig = Buffer.from(signature, "hex");
    for (const bytes of [pub, sig.subarray(0, 32)]) {
      const point = ed25519.Point.fromBytes(bytes, false);
      if (point.isSmallOrder() || !point.isTorsionFree()) return null;
    }
    if (!ed25519.verify(sig, message, pub, { zip215: false })) return null;
    return { key, timestamp: Number(ts), nonce };
  } catch {
    return null;
  }
}
