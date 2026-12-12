import type { Model, ModelSnapshot } from "./schema";

/** The only public projection of swarm metadata. Never spread raw rows into JSON. */
type Policy = Pick<Model, "id" | "redistributionAllowed" | "currentHfCommitSha" |
  "licenseType" | "licenseName" | "btV2Infohash">;
type Revision = Pick<ModelSnapshot, "modelId" | "sealedAt" | "hfCommitSha" | "licenseType" | "licenseName">;

export function publicRetrieval(model: Policy, snapshot: Revision, liveCount: number) {
  const hash = model.btV2Infohash;
  if (!Number.isSafeInteger(liveCount) || liveCount < 0 || model.redistributionAllowed !== true || !snapshot.sealedAt ||
      snapshot.modelId !== model.id || snapshot.hfCommitSha !== model.currentHfCommitSha ||
      snapshot.licenseType !== model.licenseType || snapshot.licenseName !== model.licenseName ||
      !hash || !/^[0-9a-f]{64}$/.test(hash)) {
    return {};
  }
  return {
    bt_v2_infohash: hash,
    magnet: `magnet:?xt=urn:btmh:1220${hash}`,
    active_seeders: liveCount,
  };
}
