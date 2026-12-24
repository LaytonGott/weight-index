/**
 * weight-index database schema (Drizzle ORM, Postgres).
 *
 * Hard rules this schema enforces (see AGENTS.md and docs/ARCHITECTURE.md):
 * - Metadata only. No column may hold weight bytes, signed URLs or peer addresses.
 * - No PII. Nodes are a GitHub handle or an Ed25519 public key, nothing else.
 * - No invented checksums. sha256 is NULL unless it came from a trusted source.
 * - Fail closed. A challenge cannot be issued, passed or failed without a trusted
 *   expected digest.
 * - Immutable snapshots. Once sealed_at is set, a snapshot and its files never change.
 *   The generated migration MUST add triggers that reject UPDATE/DELETE on sealed
 *   model_snapshots rows and on model_files rows whose snapshot is sealed
 *   (Drizzle cannot declare triggers).
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const licenseType = pgEnum("license_type", [
  "apache_2_0",
  "mit",
  "bsd_2_clause",
  "bsd_3_clause",
  "cc_by_4_0",
  "cc_by_sa_4_0",
  "cc_by_nc_4_0",
  "openrail",
  "openrail_m",
  "llama_community",
  "gemma",
  "qwen",
  "deepseek",
  "other_open",
  "other_restricted",
  "unknown",
]);

/** Where a stored file SHA-256 came from. Never a node's claim. */
export const sha256Source = pgEnum("sha256_source", [
  "hf_lfs", // Hugging Face LFS pointer oid for the pinned commit
  "verifier", // computed by a trusted verifier from origin bytes at the pinned commit
]);

export const nodeAuthMethod = pgEnum("node_auth_method", ["github", "ed25519"]);

export const nodeStatus = pgEnum("node_status", ["active", "suspended", "retired"]);

export const backupStatus = pgEnum("backup_status", [
  "claimed", // node says it holds the file; not yet proven
  "verified", // latest issued challenge passed within the freshness window
  "failed", // latest issued challenge failed or expired
  "stale", // last pass older than the freshness window
]);

/** Where a challenge's expected digest came from. */
export const referenceSource = pgEnum("reference_source", [
  "precomputed", // challenge bank built by a trusted verifier while origin was reachable
  "origin_range", // HTTP Range read of the pinned Hugging Face commit, bytes discarded
]);

export const challengeStatus = pgEnum("challenge_status", [
  "banked", // precomputed and secret, not yet assigned to a node
  "issued", // sent to a node, awaiting answer
  "passed",
  "failed",
  "expired",
  "unverifiable", // no trusted reference; never counts, never issued
]);

// ---------------------------------------------------------------------------
// Shared column helpers
// ---------------------------------------------------------------------------

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// Pre-registration requests also need replay protection. No node FK.
export const writeReceipts = pgTable(
  "write_receipts",
  {
    publicKey: text("public_key").notNull(),
    registration: boolean("registration").notNull().default(false),
    nonce: text("nonce").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    uniqueIndex("write_receipts_once").on(t.publicKey, t.nonce),
    index("write_receipts_recent").on(t.publicKey, t.acceptedAt),
    index("write_receipts_cleanup").on(t.acceptedAt),
    index("write_receipts_registration").on(t.acceptedAt).where(sql`${t.registration}`),
    check("write_receipts_key_hex", sql`${t.publicKey} ~ '^[0-9a-f]{64}$'`),
    check("write_receipts_nonce_hex", sql`${t.nonce} ~ '^[0-9a-f]{64}$'`),
  ],
);

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

export const models = pgTable(
  "models",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Hugging Face repo id, e.g. "org/name". */
    format: text("format",{enum:["safetensors","gguf","exl2","fp8"]}).notNull().default("safetensors"),
    variantType: text("variant_type",{enum:["base","instruct","quant","uncensored"]}).notNull().default("base"),
    kvBytes: integer("kv_bytes"),
    maxContext: integer("max_context"),
    vramGbEstimate: integer("vram_gb_estimate"),
    downloads: bigint("downloads",{mode:"number"}).notNull().default(0),
    hfRepoId: text("hf_repo_id").notNull(),
    displayName: text("display_name").notNull(),
    /** Publishing organization (not a person's PII). */
    publisher: text("publisher").notNull(),
    /** ISO 3166-1 alpha-2 of the publishing organization. Never a node or person. */
    originCountry: text("origin_country"),
    licenseType: licenseType("license_type").notNull().default("unknown"),
    /** Exact license string from the model card, if any. */
    licenseName: text("license_name"),
    currentHfCommitSha: text("current_hf_commit_sha"),
    redistributionAllowed: boolean("redistribution_allowed").notNull().default(false),
    /** Full BEP 52 SHA-256 in lowercase hex, without the multihash prefix. */
    btV2Infohash: text("bt_v2_infohash"),
    /** Set together for a shared torrent, so any client can find it and the CLI can rebuild it. */
    btV1Infohash: text("bt_v1_infohash"),
    btPieceLength: integer("bt_piece_length"),
    btTrackers: text("bt_trackers").array(),
    /** How the shared torrent was made. NULL is the plain convention. See torrent-name.ts. */
    btLayout: text("bt_layout"),
    activeSeeders: integer("active_seeders").notNull().default(0),
    parameterCount: bigint("parameter_count", { mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("models_hf_repo_id_uq").on(t.hfRepoId),
    index("models_license_type_idx").on(t.licenseType),
    index("models_origin_country_idx").on(t.originCountry),
    check("models_current_commit", sql`${t.currentHfCommitSha} ~ '^[0-9a-f]{40}$'`),
    check("models_redistribution_license", sql`NOT ${t.redistributionAllowed} OR (
      ${t.currentHfCommitSha} IS NOT NULL AND ${t.licenseName} IS NOT NULL AND
      CASE WHEN lower(${t.licenseName}) IN ('mit', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause')
        THEN ${t.licenseType}::text = translate(lower(${t.licenseName}), '-.', '__')
        ELSE lower(${t.licenseName}) IN ('modified-mit', 'kimi-k3', 'kimi-k3.1-pro') AND ${t.licenseType}::text = 'unknown' END
    )`),
    check("models_infohash", sql`${t.btV2Infohash} IS NULL OR (
      ${t.redistributionAllowed} AND ${t.btV2Infohash} ~ '^[0-9a-f]{64}$'
    )`),
    check("models_swarm", sql`num_nonnulls(${t.btV1Infohash}, ${t.btPieceLength}, ${t.btTrackers}) = 0 OR (
      num_nonnulls(${t.btV2Infohash}, ${t.btV1Infohash}, ${t.btPieceLength}, ${t.btTrackers}) = 4
      AND ${t.btV1Infohash} ~ '^[0-9a-f]{40}$'
      AND ${t.btPieceLength} BETWEEN 1048576 AND 67108864 AND (${t.btPieceLength} & (${t.btPieceLength} - 1)) = 0
      AND cardinality(${t.btTrackers}) <= 4 AND array_position(${t.btTrackers}, NULL) IS NULL
      AND array_to_string(${t.btTrackers}, ' ') ~ '^((udp|https?)://([a-z0-9-]{1,63}[.])+[a-z]{2,63}(:[0-9]{1,5})?/announce( |$))*$'
    )`),
    check("models_layout", sql`${t.btLayout} IS NULL OR (${t.btLayout} = 'openface' AND ${t.btV1Infohash} IS NOT NULL)`),
    check("models_seeders", sql`${t.activeSeeders} >= 0 AND
      (${t.activeSeeders} = 0 OR ${t.btV2Infohash} IS NOT NULL)`),
    check(
      "models_hf_repo_id_format",
      sql`${t.hfRepoId} ~ '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$'`,
    ),
    check(
      "models_origin_country_iso",
      sql`${t.originCountry} IS NULL OR ${t.originCountry} ~ '^[A-Z]{2}$'`,
    ),
    check(
      "models_parameter_count_positive",
      sql`${t.parameterCount} IS NULL OR ${t.parameterCount} > 0`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// model_snapshots: one immutable row per (model, Hugging Face commit)
// ---------------------------------------------------------------------------

export const modelSnapshots = pgTable(
  "model_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    modelId: uuid("model_id")
      .notNull()
      .references(() => models.id, { onDelete: "restrict" }),
    /** Full 40-hex git commit sha on Hugging Face. Never a branch name. */
    hfCommitSha: text("hf_commit_sha").notNull(),
    // Preserve the publisher and license metadata observed at ingestion.
    originCountry: text("origin_country"),
    licenseType: licenseType("license_type").notNull().default("unknown"),
    licenseName: text("license_name"),
    /** Set once all files are recorded. After this the snapshot is frozen. */
    sealedAt: timestamp("sealed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("model_snapshots_model_commit_uq").on(t.modelId, t.hfCommitSha),
    check("model_snapshots_country_iso", sql`${t.originCountry} IS NULL OR ${t.originCountry} ~ '^[A-Z]{2}$'`),
    check("model_snapshots_commit_format", sql`${t.hfCommitSha} ~ '^[0-9a-f]{40}$'`),
  ],
);

// ---------------------------------------------------------------------------
// model_files
// ---------------------------------------------------------------------------

export const modelFiles = pgTable(
  "model_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => modelSnapshots.id, { onDelete: "restrict" }),
    /** Path within the repo at the pinned commit. */
    path: text("path").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    isLfs: boolean("is_lfs").notNull(),
    /**
     * Full-file SHA-256, lowercase hex. NULL until a trusted source provides it.
     * LFS files must have it (from the LFS pointer). Non-LFS files may stay NULL.
     */
    sha256: text("sha256"),
    sha256Source: sha256Source("sha256_source"),
    /** Git blob SHA-1 as reported by Hugging Face. Required for non-LFS files. */
    gitBlobSha1: text("git_blob_sha1"),
    createdAt: createdAt(),
  },
  (t) => [
    index("model_files_page_idx").on(t.snapshotId, t.id),
    uniqueIndex("model_files_snapshot_path_uq").on(t.snapshotId, t.path),
    check("model_files_size_nonnegative", sql`${t.sizeBytes} >= 0`),
    check("model_files_path_nonempty", sql`length(${t.path}) > 0 AND ${t.path} !~ '(^|/)([.]{1,2}|)(/|$)' AND strpos(${t.path}, chr(92)) = 0 AND strpos(${t.path}, ':') = 0`),
    check(
      "model_files_sha256_format",
      sql`${t.sha256} IS NULL OR ${t.sha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "model_files_git_blob_sha1_format",
      sql`${t.gitBlobSha1} IS NULL OR ${t.gitBlobSha1} ~ '^[0-9a-f]{40}$'`,
    ),
    // sha256 and its source travel together.
    check(
      "model_files_sha256_has_source",
      sql`(${t.sha256} IS NULL) = (${t.sha256Source} IS NULL)`,
    ),
    // LFS: SHA-256 must come from the LFS pointer.
    check(
      "model_files_lfs_has_sha256",
      sql`NOT ${t.isLfs} OR (${t.sha256} IS NOT NULL AND ${t.sha256Source} = 'hf_lfs')`,
    ),
    // Non-LFS: identified by git blob SHA-1; SHA-256 only if a verifier computed it.
    check(
      "model_files_non_lfs_identity",
      sql`${t.isLfs} OR (${t.gitBlobSha1} IS NOT NULL AND (${t.sha256Source} IS NULL OR ${t.sha256Source} = 'verifier'))`,
    ),
    index("model_files_sha256_idx").on(t.sha256),
  ],
);

// A trusted verifier may supplement a sealed non-LFS file without changing it.
export const fileChecksums = pgTable(
  "file_checksums",
  {
    fileId: uuid("file_id").primaryKey().references(() => modelFiles.id, { onDelete: "restrict" }),
    sha256: text("sha256").notNull(),
    createdAt: createdAt(),
  },
  (t) => [check("file_checksums_format", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`)],
);

// nodes: no PII. Exactly one identity per node.
// ---------------------------------------------------------------------------

export const nodes = pgTable(
  "nodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    authMethod: nodeAuthMethod("auth_method").notNull(),
    /** Legacy rows only. Migration retires these and rejects new handle identities. */
    githubHandle: text("github_handle"),
    /** Raw 32-byte Ed25519 public key, lowercase hex. */
    ed25519PublicKey: text("ed25519_public_key"),
    status: nodeStatus("status").notNull().default("active"),
    capacityBytes: bigint("capacity_bytes", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("nodes_github_handle_uq").on(sql`lower(${t.githubHandle})`),
    uniqueIndex("nodes_ed25519_public_key_uq").on(t.ed25519PublicKey),
    check("nodes_capacity_range", sql`${t.capacityBytes} BETWEEN 0 AND 9007199254740991`),
    check(
      "nodes_exactly_one_identity",
      sql`(
        ${t.authMethod} = 'github'
        AND ${t.githubHandle} IS NOT NULL
        AND ${t.ed25519PublicKey} IS NULL
      ) OR (
        ${t.authMethod} = 'ed25519'
        AND ${t.ed25519PublicKey} IS NOT NULL
        AND ${t.githubHandle} IS NULL
      )`,
    ),
    check(
      "nodes_github_handle_format",
      sql`${t.githubHandle} IS NULL OR ${t.githubHandle} ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$'`,
    ),
    check(
      "nodes_ed25519_public_key_format",
      sql`${t.ed25519PublicKey} IS NULL OR ${t.ed25519PublicKey} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Private consent state. Only the public projection may reveal the opaque ID.
// ---------------------------------------------------------------------------
export const profileSettings = pgTable("profile_settings", {
  nodeId: uuid("node_id").primaryKey().references(() => nodes.id, { onDelete: "restrict" }),
  revision: uuid("revision").notNull().defaultRandom(),
  profileId: uuid("profile_id").unique(),
  visibleSince: timestamp("visible_since", {withTimezone:true}),
}, t => [
  check("profile_visibility",sql`(${t.profileId} IS NULL) = (${t.visibleSince} IS NULL)`),
]);

// ---------------------------------------------------------------------------
// Plans and seeding reports are short-lived. Neither grants proof credit.
// ---------------------------------------------------------------------------
export const seedingLeases = pgTable("seeding_leases", {
  nodeId: uuid("node_id").notNull().references(() => nodes.id, {onDelete: "restrict"}),
  snapshotId: uuid("snapshot_id").notNull().references(() => modelSnapshots.id, {onDelete: "restrict"}),
  infohash: text("infohash").notNull(),
  reportedAt: timestamp("reported_at", {withTimezone: true}).notNull(),
  expiresAt: timestamp("expires_at", {withTimezone: true}).notNull(),
}, t => [
  uniqueIndex("seeding_lease_owner").on(t.nodeId,t.snapshotId),
  index("seeding_lease_current").on(t.snapshotId,t.expiresAt),
  check("seeding_lease_hash",sql`${t.infohash} ~ '^[a-f0-9]{64}$'`),
  check("seeding_lease_duration",sql`${t.expiresAt} = ${t.reportedAt} + interval '1 hour'`),
]);

export const reservations = pgTable("reservations", {
  id: uuid("id").primaryKey().defaultRandom(),
  nodeId: uuid("node_id").notNull().references(() => nodes.id, { onDelete: "restrict" }),
  snapshotId: uuid("snapshot_id").notNull().references(() => modelSnapshots.id, { onDelete: "restrict" }),
  reservedAt: timestamp("reserved_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => [
  uniqueIndex("reservations_owner_snapshot").on(t.nodeId,t.snapshotId),
  index("reservations_live").on(t.snapshotId,t.expiresAt),
  check("reservations_duration",sql`${t.expiresAt} = ${t.reservedAt} + interval '48 hours'`),
]);

// ---------------------------------------------------------------------------
// node_backups: a node's claim to hold one file, and its proof state
// ---------------------------------------------------------------------------

export const nodeBackups = pgTable(
  "node_backups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "restrict" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => modelFiles.id, { onDelete: "restrict" }),
    status: backupStatus("status").notNull().default("claimed"),
    isSeeding: boolean("is_seeding").notNull().default(false),
    lastPassedAt: timestamp("last_passed_at", { withTimezone: true }),
    lastFailedAt: timestamp("last_failed_at", { withTimezone: true }),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    /** Set when the node says it deleted its copy. Only proofs issued later count. */
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("node_backups_node_file_uq").on(t.nodeId, t.fileId),
    index("node_backups_file_status_idx").on(t.fileId, t.status),
    check("node_backups_failures_nonnegative", sql`${t.consecutiveFailures} >= 0`),
    // "verified" requires a recorded pass with no later failure.
    check(
      "node_backups_verified_has_pass",
      sql`${t.status} <> 'verified' OR (
        ${t.lastPassedAt} IS NOT NULL
        AND (${t.lastFailedAt} IS NULL OR ${t.lastFailedAt} < ${t.lastPassedAt})
      )`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// verification_challenges: bank + issued challenges
//
// digest = SHA-256(nonce_bytes || file_bytes[offset .. offset + length))
// The expected digest cannot be derived from the file's SHA-256; it must come
// from a trusted reference (reference_source). No reference, no challenge.
// ---------------------------------------------------------------------------

export const CHALLENGE_MIN_LENGTH = 1;
export const CHALLENGE_MAX_LENGTH = 1_048_576;

export const verificationChallenges = pgTable(
  "verification_challenges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => modelFiles.id, { onDelete: "restrict" }),
    /** NULL while banked; set when issued. */
    nodeId: uuid("node_id").references(() => nodes.id, { onDelete: "restrict" }),
    offset: bigint("offset", { mode: "number" }).notNull(),
    length: integer("length").notNull(),
    /** 32 random bytes, lowercase hex. Single-use. */
    nonce: text("nonce").notNull(),
    /** Trusted expected digest, lowercase hex. Secret until answered. */
    expectedDigest: text("expected_digest"),
    referenceSource: referenceSource("reference_source"),
    status: challengeStatus("status").notNull(),
    /** Digest submitted by the node. */
    responseDigest: text("response_digest"),
    issuedAt: timestamp("issued_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("verification_challenges_nonce_uq").on(t.nonce),
    index("verification_challenges_bank_idx")
      .on(t.fileId)
      .where(sql`${t.status} = 'banked'`),
    pgPolicy("offline_references", {
      for: "insert", to: "weight_index_verifier",
      withCheck: sql`status IN ('banked','unverifiable')`,
    }),
    index("verification_challenges_activity_idx").on(t.fileId, t.issuedAt).where(sql`${t.issuedAt} IS NOT NULL`),
    index("verification_challenges_recent_idx").on(t.issuedAt.desc()).where(sql`${t.issuedAt} IS NOT NULL`),
    index("verification_challenges_latest_idx").on(t.nodeId, t.fileId, t.issuedAt.desc()).where(sql`${t.issuedAt} IS NOT NULL`),
    index("verification_challenges_node_file_idx").on(t.nodeId, t.fileId),
    // Bank readiness asks per file whether a pass landed in the last 30 days.
    // Without this the catalog scans every challenge once per file.
    index("verification_challenges_passed_idx").on(t.fileId, t.respondedAt).where(sql`${t.status} = 'passed'`),
    // At most one open challenge per node and file.
    uniqueIndex("verification_challenges_one_open_uq")
      .on(t.nodeId, t.fileId)
      .where(sql`${t.status} = 'issued'`),
    check("verification_challenges_offset_nonnegative", sql`${t.offset} >= 0`),
    check(
      "verification_challenges_length_bounds",
      // Keep in sync with CHALLENGE_MIN_LENGTH / CHALLENGE_MAX_LENGTH.
      sql`${t.length} BETWEEN 1 AND 1048576`,
    ),
    check("verification_challenges_nonce_format", sql`${t.nonce} ~ '^[0-9a-f]{64}$'`),
    check(
      "verification_challenges_expected_digest_format",
      sql`${t.expectedDigest} IS NULL OR ${t.expectedDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "verification_challenges_response_digest_format",
      sql`${t.responseDigest} IS NULL OR ${t.responseDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "verification_challenges_digest_has_source",
      sql`(${t.expectedDigest} IS NULL) = (${t.referenceSource} IS NULL)`,
    ),
    // Fail closed: only "unverifiable" may lack a trusted expected digest.
    check(
      "verification_challenges_fail_closed",
      sql`${t.status} = 'unverifiable' OR ${t.expectedDigest} IS NOT NULL`,
    ),
    check(
      "verification_challenges_unverifiable_shape",
      sql`${t.status} <> 'unverifiable' OR (
        ${t.nodeId} IS NULL AND ${t.issuedAt} IS NULL AND ${t.expiresAt} IS NULL
        AND ${t.expectedDigest} IS NULL
      )`,
    ),
    // Banked rows are unassigned and unanswered.
    check(
      "verification_challenges_banked_shape",
      sql`${t.status} <> 'banked' OR (
        ${t.nodeId} IS NULL AND ${t.issuedAt} IS NULL AND ${t.expiresAt} IS NULL AND ${t.referenceSource} = 'precomputed'
      )`,
    ),
    // Issued and resolved rows belong to a node and have a deadline.
    check(
      "verification_challenges_issued_shape",
      sql`${t.status} NOT IN ('issued', 'passed', 'failed', 'expired') OR (
        ${t.nodeId} IS NOT NULL AND ${t.issuedAt} IS NOT NULL
        AND ${t.expiresAt} IS NOT NULL AND ${t.expiresAt} = ${t.issuedAt} + interval '10 minutes'
      )`,
    ),
    check(
      "verification_challenges_unanswered",
      sql`${t.status} IN ('passed', 'failed') OR (
        ${t.responseDigest} IS NULL AND ${t.respondedAt} IS NULL
      )`,
    ),
    // Passed and failed rows carry the node's answer.
    check(
      "verification_challenges_answered_shape",
      sql`${t.status} NOT IN ('passed', 'failed') OR (
        ${t.responseDigest} IS NOT NULL AND ${t.respondedAt} IS NOT NULL
      )`,
    ),
    // A pass must match the trusted digest.
    check(
      "verification_challenges_pass_matches",
      sql`${t.status} <> 'passed' OR (
        ${t.responseDigest} = ${t.expectedDigest} AND ${t.respondedAt} >= ${t.issuedAt} AND ${t.respondedAt} < ${t.expiresAt}
      )`,
    ),
  ],
).enableRLS();

// ---------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------

export type Model = typeof models.$inferSelect;
export type NewModel = typeof models.$inferInsert;
export type ModelSnapshot = typeof modelSnapshots.$inferSelect;
export type NewModelSnapshot = typeof modelSnapshots.$inferInsert;
export type ModelFile = typeof modelFiles.$inferSelect;
export type NewModelFile = typeof modelFiles.$inferInsert;
export type RegistryNode = typeof nodes.$inferSelect;
export type NewRegistryNode = typeof nodes.$inferInsert;
export type NodeBackup = typeof nodeBackups.$inferSelect;
export type NewNodeBackup = typeof nodeBackups.$inferInsert;
export type VerificationChallenge = typeof verificationChallenges.$inferSelect;
export type NewVerificationChallenge = typeof verificationChallenges.$inferInsert;

export const snapshotMirrors = pgTable("snapshot_mirrors", {
  id: uuid("id").primaryKey().defaultRandom(),
  snapshotId: uuid("snapshot_id").notNull().references(()=>modelSnapshots.id),
  nodeId: uuid("node_id").notNull().references(()=>nodes.id),
  mirrorUrl: text("mirror_url").notNull(),
  providerLabel: text("provider_label"),
  verifiedAt: timestamp("verified_at",{withTimezone:true}),
  status: text("status").notNull().default("pending"),
},t=>[
  uniqueIndex("mirror_owner_pin").on(t.snapshotId,t.nodeId),
  check("mirror_state",sql`(${t.status}='active' AND ${t.verifiedAt} IS NOT NULL) OR (${t.status}='pending' AND ${t.verifiedAt} IS NULL)`),
  check("mirror_public",sql`length(${t.mirrorUrl})<=512 AND ${t.mirrorUrl} ~ '^https:[/]{2}([a-z0-9-]+[.])+[a-z]{2,63}(/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*/$' AND (${t.providerLabel} IS NULL OR ${t.providerLabel} ~ '^[A-Za-z0-9 _.-]{1,48}$')`),
]);

export const submissions=pgTable("submissions",{
  repo:text("repo").primaryKey(),
  state:text("state").notNull().default("pending"),
  token:uuid("token").notNull().defaultRandom(),
  requestedAt:timestamp("requested_at",{withTimezone:true}).notNull().defaultNow(),
},t=>[check("submission_state",sql`${t.state} IN ('pending','indexed','failed')`)]);
