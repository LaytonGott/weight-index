/** The one license rule. The importer, the API and the pages all read it from here. */

/** Anyone may share copies. The database type is the name with underscores. */
const open = ["mit", "apache-2.0", "bsd-2-clause", "bsd-3-clause"];

export type LicenseText = {
  /** The name on the model card. Anyone can type a name, so it never decides alone. */
  license: string, title: string,
  /** Our own copy, so the terms stay readable if the original goes offline. */
  copy: string, sha256: string, gitBlobSha1: string,
  /** The main limits in plain words, shown above the button. */
  limits: string[],
};

const shown = (product: string) =>
  "Products with over 100 million monthly users or $20 million in monthly revenue must show \"" + product + "\" on screen.";
const hosted = "Companies that sell access to AI models and earn over $20 million in 12 months need a deal with Moonshot AI before using it commercially.";

/** Licenses with conditions. Each exact text was read in full. It lets anyone share copies,
    and everything it asks to travel with a copy is already among the model's files.
    A new text is a new entry, even when the name is the same. */
export const reviewedTexts: readonly LicenseText[] = [
  { license: "modified-mit", title: "Modified MIT License", copy: "/licenses/kimi-k2.txt",
    sha256: "b280da6f496d75e0c5beb79b03520d190fce67dfe12f75cf3aadad8670839d93",
    gitBlobSha1: "fe5473406f56a61085e7786f67bca07dbd4854c9",
    limits: [shown("Kimi K2")] },
  { license: "modified-mit", title: "Modified MIT License", copy: "/licenses/kimi-k2-thinking.txt",
    sha256: "fa2dd8ae5b5fa27c2b5bbc835a053930efcf42451768aebdfac230f350f1aa62",
    gitBlobSha1: "64534f90a189212615aeee73a1b6da821021d054",
    limits: [shown("Kimi K2")] },
  { license: "modified-mit", title: "Modified MIT License", copy: "/licenses/kimi-k2.5.txt",
    sha256: "c524b41658421b8b143c5b50637ef008909da56013ad12ccaba0536139ee35b0",
    gitBlobSha1: "7c219d7247ad815f9c73a93684402da0549e9724",
    limits: [shown("Kimi K2.5")] },
  { license: "modified-mit", title: "Modified MIT License", copy: "/licenses/kimi-k2.6.txt",
    sha256: "1d4ab2d8404287de44429024a78b58d3aabc4df9d0c490e73fec9ff1fd842529",
    gitBlobSha1: "03dfdb976871da3e6ffce3e21c18c0ecbfae7cb5",
    limits: [shown("Kimi K2.6")] },
  { license: "modified-mit", title: "Modified MIT License", copy: "/licenses/kimi-k2.7-code.txt",
    sha256: "9cb73476cecdfabac7775bf7c225bd5f6017d5d678372917e4456964c0454f7a",
    gitBlobSha1: "41a8d900c7cc1c6d773bc9bcf61f07658e09b9e8",
    limits: [shown("Kimi K2.7 Code")] },
  { license: "kimi-k3", title: "Kimi K3 License", copy: "/licenses/kimi-k3.txt",
    sha256: "20c797ce19af0c17de52c6afb144644768a591c521655f5ebf5712c9850f2887",
    gitBlobSha1: "97c0111bba229b0981b1d74e34bacef723ca8f7b",
    limits: [shown("Kimi K3"), hosted] },
  { license: "kimi-k3.1-pro", title: "Kimi K3.1-Pro License", copy: "/licenses/kimi-k3.1-pro.txt",
    sha256: "da05c356f773d22a0e1c6de390f280304d7cee6eb56fa161aa789d30dedba63b",
    gitBlobSha1: "5c475cf292f954769b0eb124d8610245c461fbb3",
    limits: [shown("Kimi K3.1-Pro"), hosted] },
];

/** "open" can be shared as is. "terms" needs agreement first. Anything else is not shared. */
export function sharingPolicy(type: string | null | undefined, name: string | null | undefined) {
  const id = name?.toLowerCase() ?? "";
  if (open.includes(id)) return type === id.replace(/[-.]/g, "_") ? "open" as const : null;
  return type === "unknown" && reviewedTexts.some(text => text.license === id) ? "terms" as const : null;
}

type Listed = { path: string, sha256?: string | null, gitBlobSha1?: string | null };

/** The reviewed text a model really contains, or undefined. */
export function reviewedLicense(name: string | null | undefined, files: readonly Listed[]) {
  const file = files.find(entry => entry.path === "LICENSE");
  return file && reviewedTexts.find(text => text.license === name?.toLowerCase() &&
    (file.sha256 ? file.sha256 === text.sha256 : file.gitBlobSha1 === text.gitBlobSha1));
}
