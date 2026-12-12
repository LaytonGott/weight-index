import Image from "next/image";

// Only exact repository owners get a mark. Never fetch an upstream avatar.
const logos = new Map([
  ["meta-llama", "meta-color"],
  ["qwen", "qwen-color"],
  ["deepseek-ai", "deepseek-color"],
  ["mistralai", "mistral-color"],
  ["liquidai", "liquid"],
  ["google", "google-color"],
]);

export function Publisher({ repo }: { repo: string }) {
  const [owner = "", model = "", extra] = repo.split("/");
  const key = model && extra === undefined ? owner.toLowerCase() : "";
  const logo = key === "google" && /^gemma(?:-|$)/i.test(model) ? "gemma-color" : logos.get(key);
  return <div className="avatar" aria-hidden="true">{logo
    ? <Image src={"/logos/" + logo + ".svg"} width={30} height={30} alt="" unoptimized loading="eager"/>
    : owner.slice(0, 2).toUpperCase()}</div>;
}
