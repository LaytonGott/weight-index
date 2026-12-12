import { createHash } from "node:crypto";
import { CHALLENGE_MAX_LENGTH } from "./schema";

export type ProofRange = { size: number; offset: number; length: number; nonce: string };

/** Hash exactly the selected bytes from the trusted source. Never accepts a file URL. */
export function rangeDigest({ size, offset, length, nonce }: ProofRange, bytes: Uint8Array): string {
  if (![size, offset, length].every(Number.isSafeInteger)) {
    throw new RangeError("Proof coordinates must be safe integers");
  }
  if (size < 1 || offset < 0 || length < Math.min(4096, size) ||
      length > CHALLENGE_MAX_LENGTH || offset > size - length ||
      !(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
    throw new RangeError("Invalid proof range");
  }
  if (typeof nonce !== "string" || !/^[0-9a-f]{64}$/.test(nonce)) {
    throw new TypeError("Invalid proof nonce");
  }
  return createHash("sha256").update(Buffer.from(nonce, "hex")).update(bytes).digest("hex");
}
