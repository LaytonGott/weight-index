import assert from "node:assert/strict";
import { test } from "node:test";
import cases from "../../../fixtures/range-proof.json";
import { rangeDigest } from "../proof";

test("shared vectors bind the raw nonce and exactly the requested bytes", () => {
  assert.equal(cases.vectors.length, 5);
  for (const vector of cases.vectors) {
    const range = { ...vector, nonce: cases.nonce };
    const bytes = Uint8Array.from({ length: range.size }, (_, i) => i % 251);
    const slice = bytes.subarray(range.offset, range.offset + range.length);
    assert.equal(rangeDigest(range, slice), vector.digest);
    assert.notEqual(rangeDigest({ ...range, nonce: "ff".repeat(32) }, slice), vector.digest);
    assert.throws(() => rangeDigest(range, slice.subarray(1)), RangeError);
    assert.throws(() => rangeDigest(range, new Uint8Array(range.length + 1)), RangeError);
    for (const index of [0, range.length - 1]) {
      const modified = slice.slice();
      modified[index] = 255;
      assert.notEqual(rangeDigest(range, modified), vector.digest);
    }
  }
});

test("reject malformed nonces, unsafe integers and out-of-file ranges", () => {
  const range = { size: 4096, offset: 0, length: 4096, nonce: cases.nonce };
  const bytes = new Uint8Array(4096);
  for (const nonce of ["0".repeat(63), "a".repeat(65), "AB".repeat(32), "g".repeat(64)]) {
    assert.throws(() => rangeDigest({ ...range, nonce }, bytes), TypeError);
  }
  assert.equal(cases.invalid.length, 9);
  for (const [size, offset, length] of cases.invalid) {
    assert.ok(size !== undefined && offset !== undefined && length !== undefined);
    assert.throws(() => rangeDigest({ size, offset, length, nonce: cases.nonce }, new Uint8Array(length)), RangeError);
  }
  for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ["size", "offset", "length"]) {
      assert.throws(() => rangeDigest({ ...range, [key]: invalid }, bytes), {
        name: "RangeError",
        message: invalid === -1 ? "Invalid proof range" : "Proof coordinates must be safe integers",
      });
    }
  }
  assert.equal(rangeDigest({ ...range, size: 2 ** 40, offset: 2 ** 40 - 4096 }, bytes),
    rangeDigest(range, bytes));
});
