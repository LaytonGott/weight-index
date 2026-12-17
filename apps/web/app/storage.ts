import type { Model } from "./registry";

// The CLI accepts a safe integer number of bytes. The picker uses decimal GB.
export function storageGB(value: string) {
  return /^[1-9]\d{0,6}$/.test(value) && Number(value) <= 9_007_199 ? Number(value) : 0;
}

export function pickerSpace() {
  return storageGB(new URLSearchParams(location.hash.slice(1)).get("space") ?? "");
}

export function fittingModels(models: Model[], gb: number) {
  const limit = BigInt(gb) * 1_000_000_000n;
  return models.filter(m => m.verified_backup_count < 3 && m.bank_ready &&
    m.files_missing_sha256 === 0 && BigInt(m.total_bytes) <= limit)
    .sort((a, b) => a.verified_backup_count - b.verified_backup_count ||
      Number(a.total_bytes) - Number(b.total_bytes) || a.repo.localeCompare(b.repo));
}
