import type { Model } from "./registry";

export const risks = { all: "All models", critical: "Critical", at_risk: "At risk", healthy: "Healthy" };

const licenseLabels = new Map([
  ["apache-2.0", "Apache 2.0"], ["mit", "MIT"], ["gemma", "Gemma"], ["llama3.1", "Llama 3.1"],
  ["llama3.2", "Llama 3.2"], ["bsd-2-clause", "BSD 2-Clause"], ["bsd-3-clause", "BSD 3-Clause"],
  ["qwen", "Qwen"], ["deepseek", "DeepSeek"], ["lfm1.0", "LFM 1.0"],
  ["modified-mit", "Modified MIT"], ["kimi-k3", "Kimi K3 license"], ["kimi-k3.1-pro", "Kimi K3.1-Pro license"],
]);

export function licenseName({ license_name, publisher }: Model) {
  if (!license_name) return "Unknown license";
  const label = licenseLabels.get(license_name.toLowerCase()) ?? license_name;
  return label.toLowerCase() === publisher.toLowerCase() ? label + " license" : label;
}

export function CoverageRing({ model: m, size = 16 }: { model: Model, size?: number }) {
  return <svg className={"segments " + m.risk} width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
    {[0,1,2].map(i => <path key={i} transform={"rotate(" + (120*i) + " 10 10)"}
      className={m.verified_backup_count > i ? "filled" : ""}
      d="M11.4 2.1A8 8 0 0 1 17.52 12.74"/>)}
  </svg>;
}
