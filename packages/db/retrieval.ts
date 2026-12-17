import type { Model, ModelSnapshot } from "./schema";

/** The only public projection of swarm metadata. Never spread raw rows into JSON. */
type Policy = Pick<Model, "id" | "redistributionAllowed" | "currentHfCommitSha" |
  "licenseType" | "licenseName" | "btV2Infohash">;
type Revision = Pick<ModelSnapshot, "modelId" | "sealedAt" | "hfCommitSha" | "licenseType" | "licenseName">;

export function publicRetrieval(model: Policy, snapshot: Revision, liveCount: number, mirrors?:string[]) {
  const hash = model.btV2Infohash;
  if (!Number.isSafeInteger(liveCount) || liveCount < 0 || model.redistributionAllowed !== true || !snapshot.sealedAt ||
      snapshot.modelId !== model.id || snapshot.hfCommitSha !== model.currentHfCommitSha ||
      snapshot.licenseType !== model.licenseType || snapshot.licenseName !== model.licenseName ||
      !["mit","apache-2.0","bsd-2-clause","bsd-3-clause"].includes(model.licenseName?.toLowerCase()??"") ||
      model.licenseType!==model.licenseName?.toLowerCase().replace(/[-.]/g,"_")) {
    return {};
  }
  const sources:{mirrors?:string[], active_seeders?:number}=mirrors ? {mirrors} : {};
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return sources;
  return {
    ...sources,
    bt_v2_infohash: hash,
    magnet: `magnet:?xt=urn:btmh:1220${hash}`,
    magnet_uri: `magnet:?xt=urn:btmh:1220${hash}`,
    active_seeders: liveCount,
  };
}
