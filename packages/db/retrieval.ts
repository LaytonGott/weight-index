import { sharingPolicy } from "./licenses";
import type { Model, ModelSnapshot } from "./schema";
import { openfaceName, plainName } from "./torrent-name";

/** The only public projection of swarm metadata. Never spread raw rows into JSON. */
type Policy = Pick<Model, "id" | "redistributionAllowed" | "currentHfCommitSha" |
  "licenseType" | "licenseName" | "btV2Infohash"> &
  Partial<Pick<Model, "hfRepoId" | "btV1Infohash" | "btPieceLength" | "btTrackers" | "btLayout">>;
type Revision = Pick<ModelSnapshot, "modelId" | "sealedAt" | "hfCommitSha" | "licenseType" | "licenseName">;

/** What a client needs to join, or rebuild, a torrent people already share. */
function publicSwarm(model: Policy, hash: string) {
  const { hfRepoId, btV1Infohash:v1, btPieceLength:piece, btTrackers:trackers, btLayout:layout } = model;
  if (!hfRepoId || !model.currentHfCommitSha || !v1 || !/^[0-9a-f]{40}$/.test(v1) || !piece || !trackers) return {};
  const name = layout === "openface" ? openfaceName(hfRepoId,model.currentHfCommitSha) : plainName(hfRepoId);
  return { swarm: {
    bt_v1_infohash: v1, name, piece_length: piece, trackers,
    magnet: `magnet:?xt=urn:btih:${v1}&xt=urn:btmh:1220${hash}&dn=${name}` +
      trackers.map(url => "&tr=" + encodeURIComponent(url)).join(""),
  } };
}

export function publicRetrieval(model: Policy, snapshot: Revision, liveCount: number, mirrors?:string[]) {
  const hash = model.btV2Infohash;
  const policy = sharingPolicy(model.licenseType, model.licenseName);
  if (!Number.isSafeInteger(liveCount) || liveCount < 0 || model.redistributionAllowed !== true || !snapshot.sealedAt ||
      snapshot.modelId !== model.id || snapshot.hfCommitSha !== model.currentHfCommitSha ||
      snapshot.licenseType !== model.licenseType || snapshot.licenseName !== model.licenseName || !policy) {
    return {};
  }
  // Clients must show the model's LICENSE and get agreement before using the link.
  const sources:{mirrors?:string[], active_seeders?:number, accept_license?:true}=
    policy==="terms" ? {accept_license:true} : mirrors ? {mirrors} : {};
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return sources;
  return {
    ...sources,
    bt_v2_infohash: hash,
    magnet: `magnet:?xt=urn:btmh:1220${hash}`,
    magnet_uri: `magnet:?xt=urn:btmh:1220${hash}`,
    active_seeders: liveCount,
    ...publicSwarm(model, hash),
  };
}
