"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowRight, ChevronRight, RefreshCw, Search, X } from "lucide-react";
import { family, bytes, stats, useCatalog, useRead, type Model, type Stats } from "./registry";
import { Activity } from "./activity";
import { CoverageRing, licenseName, risks } from "./model-ui";
import { Publisher, tint } from "./marks";
import { Details, Guide, Modal } from "./panels";

const thresholds = { all: "All current revisions", critical: "No verified backups",
  at_risk: "1 or 2 verified backups", healthy: "3 or more verified backups" };
type Filter = keyof typeof risks;
const format = (n: number) => n.toLocaleString("en-US");
const clock = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/Chicago", timeZoneName: "short",
});

function Sync({ data, loading, refresh }: { data?: Stats, loading: boolean, refresh: () => void }) {
  return <div className="sync">
      {data && <time dateTime={data.generated_at}>Last sync {clock.format(new Date(data.generated_at))}</time>}
      <button aria-label="Refresh registry" onClick={() => !loading && refresh()} aria-disabled={loading}><RefreshCw size={14} aria-hidden="true"/></button>
  </div>;
}

function Network({ data }: { data?: Stats }) {
  return <div className="network">
    {data && <ul aria-label="Network totals">
      <li><strong>{format(data.verified_backups)}</strong> verified {data.verified_backups === 1 ? "backup" : "backups"}</li>
      <li><strong>{bytes(data.verified_bytes)}</strong> verified storage</li>
      <li title="Reports in the last hour"><strong>{format(data.active_seeders)}</strong> active {data.active_seeders === 1 ? "seeder" : "seeders"}</li>
    </ul>}
  </div>;
}

function Row({ model: m, open, siblings }: { siblings:number, model: Model, open: () => void }) {
  return <tr style={{ "--tint": tint(m.repo) } as CSSProperties}>
    <td><div className="identity">
      <Publisher repo={m.repo}/>
      <div className="min-w-0"><button onClick={open} aria-label={m.title + ", " + m.repo}>{m.title}</button>
        <span>{m.publisher} &middot; {m.format==="gguf"?"GGUF":m.format} {m.vram?" / ~"+m.vram+" GB VRAM":""} &middot; <code title={m.hf_commit_sha}>{m.hf_commit_sha.slice(0,8)}</code></span>
        <a className="family-link" href={"/models/"+m.repo}>{siblings>1?siblings+" variants":"Model page"} &rarr;</a></div>
    </div></td>
    <td className="size-cell" title={m.total_bytes+" bytes"}>{bytes(m.total_bytes)}</td>
    <td className="license"><div>{licenseName(m.license_name)}</div>
      {m.eligible?<button className="download" aria-label={"Download "+m.repo} onClick={open}>Download <span aria-hidden="true">&darr;</span></button>:<small>Verification only</small>}</td>
    <td className="copies" title="Target of 3 verified backups">
      <div className="progress">
        <CoverageRing model={m}/>
        <span className="count">{format(m.verified_backup_count)}<span className="target"> / 3</span>
          <span className="mobile-only"> {m.verified_backup_count === 1 ? "backup" : "backups"}</span></span>
        <span className={"status " + m.risk}>{risks[m.risk]}</span>
      </div>
    </td>
    <td className="seeds">{format(m.seeders ?? 0)}<span className="mobile-only"> {m.seeders === 1 ? "seeder" : "seeders"}</span>
      <ChevronRight className="arrow" size={15} aria-hidden="true"/></td>
  </tr>;
}

type SortKey = "total_bytes" | "verified_backup_count";
type Sort = { field: SortKey, direction: "ascending" | "descending" };
const pageSize = 10;

function totalSize(models: Model[]) {
  const sum = models.reduce((total, m) => total + BigInt(m.total_bytes), BigInt(0));
  return bytes(sum.toString());
}

function Registry({ version, data, refresh, pending, select, finding, setFinding }: {
  finding: boolean, setFinding: (on:boolean) => void, data?:Stats, pending:boolean, refresh:()=>void,
  version: number, select: (model: Model) => void,
}) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [risk, setRisk] = useState<Filter>("all");
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<Sort>();
  const [retry, setRetry] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const counts=data?.counts;
  const [preserve,setPreserve]=useState(false);
  const [memory,setMemory]=useState("");
  const [kind,setKind]=useState("");
  const [category,setCategory]=useState("");
  function mode(on:boolean){setPreserve(on);setFinding(false);setSort(undefined);clear();}
  const [space,setSpace]=useState("2");
  const [unit,setUnit]=useState("TB");
  const limit=/^\d{1,7}(?:\.\d{1,3})?$/.test(space)
    ? BigInt(Math.round(Number(space)*1000)) * (unit==="TB"?1000000000n:1000000n) : 0n;
  const badSpace=finding && (!limit || limit>9007199000000000n);
  function find() {
    clear(); setSort(undefined); setFinding(true);
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.isComposing ||
          event.defaultPrevented || document.querySelector("dialog[open]") ||
          (event.target instanceof Element && event.target.closest("input,textarea,[contenteditable]"))) return;
      event.preventDefault();
      search.current?.focus();
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);
  const invalid = /[^a-zA-Z0-9._/-]/.test(input.trim());
  useEffect(() => {
    if (invalid) return;
    const timer = setTimeout(() => { setQuery(input.trim()); setPage(0); }, 250);
    return () => clearTimeout(timer);
  }, [input, invalid]);
  const params = new URLSearchParams({ limit: "100" });
  if (query) params.set("q", query);
  if (risk !== "all") params.set("risk", risk);
  const result = useCatalog("/api/models?" + params, retry + version);
  const loading = !result || query !== input.trim();
  const models = finding ? result?.data?.filter(m => m.bank_ready && m.files_missing_sha256 === 0 &&
    m.verified_backup_count < 3 && BigInt(m.total_bytes) <= limit)

    : preserve ? result?.data : result?.data?.filter(m=>
        (!memory || (m.vram && (memory==="48+"?m.vram>=48:m.vram<=Number(memory)))) &&
        (!kind || m.format===kind) &&
        (!category || (category==="coding"?/code|coding|devstral|starcoder|programmer/i.test(m.title):
          category==="frontier"?m.variant==="base" && /^(Qwen|deepseek-ai|google|moonshotai|meta-llama|zai-org|MiniMaxAI|mistralai|Amazon-FMR)\//i.test(m.repo) && Number(m.total_bytes)>=30e9:
          m.variant==="uncensored")));
  const ranked = sort && models ? [...models].sort((a, b) => {
    const x = BigInt(a[sort.field]), y = BigInt(b[sort.field]);
    return (x < y ? -1 : x > y ? 1 : 0) * (sort.direction === "ascending" ? 1 : -1);
  }) : models?.slice().sort((a,b) => (!preserve && b.downloads-a.downloads) || a.verified_backup_count-b.verified_backup_count ||
    (BigInt(a.total_bytes)<BigInt(b.total_bytes)?-1:BigInt(a.total_bytes)>BigInt(b.total_bytes)?1:a.repo.localeCompare(b.repo)));
  const groups=new Map<string,number>();
  for(const m of ranked??[])groups.set(family(m.title),(groups.get(family(m.title))??0)+1);
  const displayed=new Set<string>();
  const ordered=preserve?ranked:ranked?.filter(m=>{
    const key=family(m.title);
    if(displayed.has(key))return false;
    displayed.add(key);return true;
  });
  const lastPage = Math.max(0, Math.ceil((ordered?.length ?? 0) / pageSize) - 1);
  const current = Math.min(page, lastPage);
  function go(to: number) {
    document.getElementById("registry")?.focus();
    setPage(to);
  }
  function clear() {
    setMemory("");setKind("");setCategory("");setInput(""); setQuery(""); setRisk("all"); setPage(0);
  }
  function sortButton(field: SortKey, label: string) {
    const active = sort?.field === field ? sort.direction : undefined;
    return <button aria-label={label} onClick={() => {
      setSort({ field, direction: active === "ascending" ? "descending" : "ascending" });
      setPage(0);
    }}>{label}{active && <span aria-hidden="true">{active === "ascending" ? "↑" : "↓"}</span>}</button>;
  }
  return <section className="registry" id="registry" tabIndex={-1} aria-label="Model registry">
    <div className="heading">
      <div className="modes" role="group" aria-label="Browse models">
        <button aria-pressed={!preserve} onClick={()=>mode(false)}>Find &amp; Run</button>
        <button aria-pressed={preserve} onClick={()=>mode(true)}>Preserve Storage</button>
      </div>
      {!preserve ? <>
        <h1>Find a model for your hardware.</h1>
        <p>Sorted by Hugging Face downloads. Choose a GGUF file or pull a complete, checked revision.</p>
        <div className="choices">
          <label>VRAM<select aria-label="VRAM" value={memory} onChange={e=>{setMemory(e.target.value);setPage(0);}}>
            <option value="">Any capacity</option>{["8","12","16","24","48","48+"].map(v=><option key={v} value={v}>{v==="48+"?"48 GB+":"Up to "+v+" GB"}</option>)}
          </select></label>
          <label>Format<select aria-label="Format" value={kind} onChange={e=>{setKind(e.target.value);setPage(0);}}>
            <option value="">All formats</option><option value="gguf">GGUF</option><option value="safetensors">Safetensors</option>
          </select></label>
          <label>Category<select aria-label="Category" value={category} onChange={e=>{setCategory(e.target.value);setPage(0);}}>
            <option value="">All categories</option><option value="uncensored">Uncensored / Abliterated</option><option value="frontier">Frontier Base</option><option value="coding">Coding</option>
          </select></label>
        </div>
        <p className="estimate">VRAM estimates use the smallest GGUF or full weights. Longer contexts need more memory. Size includes every file.</p>
      </> : <>
      <h1>Help keep open AI models available.</h1>
      <p className="purpose">{pending ? <span role="status">Loading statistics...</span> :
        !counts ? <span role="alert">Statistics unavailable. <button onClick={refresh}>Retry</button></span> :
        <strong>{format(counts.critical)} {counts.critical===1?"model has":"models have"} no verified backups. </strong>}
        Verify cold storage privately without joining a swarm or exposing your IP to peers. For eligible models, <code>weight-index pull</code> checks HTTPS mirrors and offers optional BitTorrent when available.</p>
      <form className="finder" onSubmit={event=>{event.preventDefault();find();}}>
        <div>I have <input aria-label="Free space" value={space} inputMode="decimal" maxLength={11}
          aria-invalid={badSpace} onChange={e=>{setSpace(e.target.value); setPage(0);}}/>
          <select aria-label="Storage unit" value={unit} onChange={e=>{setUnit(e.target.value); setPage(0);}}>
            <option>TB</option><option>GB</option>
          </select> available</div>
        <button className="action">Find models to preserve <ArrowRight size={16}/></button>
      </form>
      <ol className="steps">
        <li>Choose an endangered model that fits your drive.</li>
        <li>Get the pinned files from a mirror or publisher.</li>
        <li>Verify your local copy with weight-index.</li>
      </ol></>}
    </div>
    <div className="board-title">
      <h2 aria-live="polite">{finding ? badSpace || loading || !ordered || invalid ? "Matching models" :
        format(ordered.length)+(ordered.length===1?" model fits":" models fit")+" "+space+" "+unit : "Model registry"}</h2>
      {finding && <button className="secondary" onClick={()=>{clear();setFinding(false);}}>Show all models</button>}
      <Sync data={data} loading={pending} refresh={refresh}/>
    </div>
    <div className="tools">
      <div className="search"><Search size={16} aria-hidden="true"/><input ref={search} aria-label="Search models" aria-keyshortcuts="/" placeholder="Search models or publishers"
        maxLength={96} value={input} onChange={e => setInput(e.target.value)} />
        {input ? <button onClick={() => { setInput(""); search.current?.focus(); }} aria-label="Clear search"><X size={16}/></button>
          : <kbd aria-hidden="true">/</kbd>}
      </div>
      {!finding && <div className="filters" role="group" aria-label="Backup status">
        {(Object.keys(risks) as Filter[]).map(key => <button key={key} aria-pressed={risk === key}
          aria-label={risks[key]} title={thresholds[key]}
          aria-description={(counts ? format(counts[key]) + ". " : "") + thresholds[key]}
          onClick={() => { setRisk(key); setPage(0); }}>{risks[key]}{counts && <span>{format(counts[key])}</span>}</button>)}
      </div>}
    </div>
    {badSpace ? <p role="alert" className="empty">Enter a positive amount up to 9,007,199 GB.</p> :
      invalid ? <p role="alert" className="empty">Use a publisher or model ID without spaces.</p> :
      loading ? <div className="empty" role="status">Loading models...</div> :
      !ordered ? <div className="empty" role="alert">Could not load the registry.
        <button className="secondary" onClick={() => setRetry(n => n+1)}>Try again</button></div> :
      !ordered.length ? <div className="empty" role="status">
        {finding && !query ? <>No ready models fit this budget. Try more space or check the full registry.</> :
        query || memory || kind || category || risk !== "all" ? <>No matching models<button className="secondary" onClick={clear}>Clear filters</button></>
          : <>No models yet<p>Sealed revisions will appear here after import.</p></>}</div> :
      <div className="ledger">
        <table aria-label="Current model revisions">
          <thead><tr>
            <th scope="col">Model</th>
            <th scope="col" aria-sort={sort?.field === "total_bytes" ? sort.direction : undefined}>{sortButton("total_bytes","Size")}</th>
            <th scope="col">License</th>
            <th scope="col" title="The target is 3 verified backups per model"
              aria-sort={sort?.field === "verified_backup_count" ? sort.direction : undefined}>{sortButton("verified_backup_count","Backups")}</th>
            <th scope="col">Seeders</th>
          </tr></thead>
          <tbody>{ordered.slice(current * pageSize, (current + 1) * pageSize)
            .map(m => <Row siblings={groups.get(family(m.title))??1} key={m.id} model={m} open={() => select(m)}/>)}</tbody>
        </table>
        <div className="summary">
          <span>{format(models?.length??0)} {models?.length===1?"model":"models"} &middot; {totalSize(models??[])} total{models&&models.length>ordered.length?" in "+ordered.length+" families":""}</span>
          {lastPage > 0 && <div className="paging">
            <span aria-live="polite">Page {current + 1}</span>
            <button disabled={!current} onClick={() => go(current - 1)}>Previous</button>
            <button disabled={current === lastPage} onClick={() => go(current + 1)}>Next</button>
          </div>}
        </div>
      </div>}
  </section>;
}

export default function Home() {
  const [finding, setFinding] = useState(false);
  const [panel, show] = useState<"guide" | "join" | "activity" | Model>();
  const [version, refresh] = useState(0);
  const result = useRead("/api/stats", stats, version);
  return <>
    <header className="top"><div className="wrap">
      <a href="/" className="brand">
        <svg width="34" height="24" viewBox="0 0 34 24" aria-hidden="true">
          <path d="M4 6 10 18 17 6 24 18 30 6" fill="none" stroke="currentColor" strokeWidth="3"/>
          {[4,10,17,24,30].map((x,i) => <circle key={x} cx={x} cy={i%2 ? 18 : 6} r="3.8" fill="currentColor"/>)}
        </svg>weight-index</a>
      <nav aria-label="Registry navigation">
        <a href="#registry" aria-current={finding ? undefined : "page"} onClick={() => setFinding(false)}>Registry</a>
        <a href="/submit">Submit model</a>
        <button onClick={() => show("activity")}>Recent activity</button>
      </nav>
      <button className="help" onClick={() => show("guide")}>How it works</button>
      <button className="primary" onClick={() => show("join")}>Contribute storage<ArrowRight size={16} aria-hidden="true"/></button>
    </div></header>
    <main className="wrap">
      <Registry finding={finding} setFinding={setFinding} version={version} data={result?.data}
        pending={!result} refresh={()=>refresh(v=>v+1)} select={show}/>
      <footer>
        <Network data={result?.data}/>
        <a href="/submit">Submit model</a> &middot; <a href="/catalog.jsonl" download>Download catalog (JSONL)</a> &middot; <a href="/agent-setup.txt">Agent setup guide</a>
        <h2>How recovery works</h2>
        <p><strong>After a takedown</strong> weight-index shows which pinned revisions community members recently verified on their drives. This ledger coordinates backups. It hosts no files. Private NAS owners can verify cold storage without sharing. For eligible models, volunteers can offer independently checked HTTPS mirrors or opt into BitTorrent. Downloads go directly to those sources. Recovery still depends on a reachable copy.</p>
        <p><strong>Privacy</strong> Verification never joins a public BitTorrent swarm or exposes your IP to peers. Seeding is optional and can reveal your IP. Your public profile is off by default.</p>
        <p><strong>Proof of backup</strong> The Rust CLI checks local files against their hashes. Each key must pass a random byte-range challenge for every nonempty file within 30 days. These samples cannot guarantee separate drives, permanent availability or recovery.</p>
        <button onClick={() => show("guide")}>About verification</button></footer>
    </main>
    {panel && <Modal close={() => show(undefined)}>
      {panel === "activity" ? <Activity/> : typeof panel === "string" ? <Guide join={panel === "join"}/> : <Details pin={panel}/>}
    </Modal>}
  </>;
}
