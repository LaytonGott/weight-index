import Image from "next/image";

// Only exact repository owners get a mark. Never fetch an upstream avatar.
const logos = new Map([
  ["meta-llama", "meta-color"],
  ["qwen", "qwen-color"],
  ["deepseek-ai", "deepseek-color"],
  ["mistralai", "mistral-color"],
  ["liquidai", "liquid"],
  ["google", "google-color"],
  ["allenai", "ai2-color"],
  ["zai-org", "zai"],
  ["moonshotai", "moonshot"],
  ["nvidia", "nvidia-color"],
  ["microsoft", "microsoft-color"],
  ["stabilityai", "stability-color"],
  ["black-forest-labs", "bfl"],
  ["openai", "openai"],
  ["unsloth", "unsloth-color"],
  ["minimaxai", "minimax-color"],
  ["nousresearch", "nousresearch"],
]);

// Each mark's main color, used for the soft glow behind its rows and model page.
const tints = new Map([
  ["meta-color", "#0668e1"],
  ["qwen-color", "#615ced"],
  ["deepseek-color", "#4d6bfe"],
  ["mistral-color", "#fa6a0a"],
  ["liquid", "#55555f"],
  ["google-color", "#4285f4"],
  ["gemma-color", "#446eff"],
  ["ai2-color", "#f0529c"],
  ["zai", "#55555f"],
  ["moonshot", "#55555f"],
  ["nvidia-color", "#74b71b"],
  ["microsoft-color", "#00a4ef"],
  ["stability-color", "#9d39ff"],
  ["bfl", "#55555f"],
  ["openai", "#55555f"],
  ["unsloth-color", "#16b88a"],
  ["minimax-color", "#e2167e"],
  ["nousresearch", "#55555f"],
]);

function mark(repo: string) {
  const [owner = "", model = "", extra] = repo.split("/");
  const key = model && extra === undefined ? owner.toLowerCase() : "";
  return key === "google" && /^gemma(?:-|$)/i.test(model) ? "gemma-color" : logos.get(key);
}

export function hasMark(repo: string) {
  return mark(repo) !== undefined;
}

export function tint(repo: string) {
  return tints.get(mark(repo) ?? "") ?? "#a9b8d8";
}

export function Publisher({ repo }: { repo: string }) {
  const owner = repo.split("/")[0] ?? "";
  const logo = mark(repo);
  return <div className="avatar" aria-hidden="true">{logo
    ? <Image src={"/logos/" + logo + ".svg"} width={30} height={30} alt="" unoptimized loading="eager"/>
    : owner.slice(0, 2).toUpperCase()}</div>;
}
