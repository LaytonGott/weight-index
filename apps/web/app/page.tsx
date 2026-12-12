"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, ChevronRight, RefreshCw, Search, X } from "lucide-react";
import { bytes, stats, useCatalog, useRead, type Model, type Stats } from "./registry";
import { Activity } from "./activity";
import { Publisher } from "./marks";
import { Details, Guide, Modal } from "./panels";

const risks = { all: "All models", critical: "Critical", at_risk: "At risk", healthy: "Healthy" };
const thresholds = { all: "All current revisions", critical: "No verified backups",
  at_risk: "1 or 2 verified backups", healthy: "3 or more verified backups" };
type Filter = keyof typeof risks;
const format = (n: number) => n.toLocaleString("en-US");
const clock = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/Chicago", timeZoneName: "short",
});

function Overview({ data, loading, refresh }: { data?: Stats, loading: boolean, refresh: () => void }) {
  const count = data?.models_preserved;
  return <section className="heading" aria-label="Preservation statistics" aria-busy={loading}>
    <div>
      <h1>Model registry</h1>
      {loading ? <p role="status">Loading statistics...</p> :
        !data ? <p role="alert">Statistics unavailable. <button onClick={refresh}>Retry</button></p> :
        <p><strong>{format(data.models_preserved)} of {format(data.models)}</strong> tracked {data.models === 1 ? "model" : "models"} {count === 1 ? "has" : "have"} a verified backup.</p>}
    </div>
    <Sync data={data} loading={loading} refresh={refresh}/>
  </section>;
}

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

const licenseLabels = new Map([
  ["apache-2.0", "Apache 2.0"], ["mit", "MIT"], ["gemma", "Gemma"], ["llama3.1", "Llama 3.1"],
  ["llama3.2", "Llama 3.2"], ["bsd-2-clause", "BSD 2-Clause"], ["bsd-3-clause", "BSD 3-Clause"],
  ["qwen", "Qwen"], ["deepseek", "DeepSeek"], ["lfm1.0", "LFM 1.0"],
]);

function Row({ model: m, open }: { model: Model, open: () => void }) {
  return <tr>
    <td><div className="identity">
      <Publisher repo={m.repo}/>
      <div className="min-w-0"><button onClick={open} aria-label={m.title + ", " + m.repo}>{m.title}</button>
        <span>{m.publisher}</span></div>
    </div></td>
    <td className="size-cell">{bytes(m.total_bytes)}</td>
    <td className="license">{licenseLabels.get(m.license_name?.toLowerCase() ?? "") ?? m.license_name ?? "Unknown"}</td>
    <td className="copies" title="Target of 3 verified backups">
      <div className="progress">
        <svg className={"segments " + m.risk} width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
          {[0,1,2].map(i => <path key={i} transform={"rotate(" + (120*i) + " 10 10)"}
            className={m.verified_backup_count > i ? "filled" : ""}
            d="M11.4 2.1A8 8 0 0 1 17.52 12.74"/>)}
        </svg>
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

function totalGB(models: Model[]) {
  const sum = models.reduce((total, m) => total + BigInt(m.total_bytes), BigInt(0));
  if (sum < BigInt(1_000_000_000)) return bytes(sum.toString());
  const tenths = (sum + BigInt(50_000_000)) / BigInt(100_000_000);
  const fraction = tenths % BigInt(10);
  return (tenths / BigInt(10)).toLocaleString("en-US") + (fraction ? "." + fraction : "") + " GB";
}

function Registry({ version, counts, select }: {
  version: number, counts?: Stats["counts"], select: (model: Model) => void,
}) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [risk, setRisk] = useState<Filter>("all");
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<Sort>();
  const [retry, setRetry] = useState(0);
  const search = useRef<HTMLInputElement>(null);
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
  const models = result?.data;
  const ordered = sort && models ? [...models].sort((a, b) => {
    const x = BigInt(a[sort.field]), y = BigInt(b[sort.field]);
    return (x < y ? -1 : x > y ? 1 : 0) * (sort.direction === "ascending" ? 1 : -1);
  }) : models;
  const lastPage = Math.max(0, Math.ceil((models?.length ?? 0) / pageSize) - 1);
  const current = Math.min(page, lastPage);
  function go(to: number) {
    document.getElementById("registry")?.focus();
    setPage(to);
  }
  function clear() {
    setInput(""); setQuery(""); setRisk("all"); setPage(0);
  }
  function sortButton(field: SortKey, label: string) {
    const active = sort?.field === field ? sort.direction : undefined;
    return <button aria-label={label} onClick={() => {
      setSort({ field, direction: active === "ascending" ? "descending" : "ascending" });
      setPage(0);
    }}>{label}{active && <span aria-hidden="true">{active === "ascending" ? "↑" : "↓"}</span>}</button>;
  }
  return <section className="registry" id="registry" tabIndex={-1} aria-label="Model registry">
    <div className="tools">
      <div className="search"><Search size={16} aria-hidden="true"/><input ref={search} aria-label="Search models" aria-keyshortcuts="/" placeholder="Search models or publishers"
        maxLength={96} value={input} onChange={e => setInput(e.target.value)} />
        {input ? <button onClick={() => { setInput(""); search.current?.focus(); }} aria-label="Clear search"><X size={16}/></button>
          : <kbd aria-hidden="true">/</kbd>}
      </div>
      <div className="filters" role="group" aria-label="Backup status">
        {(Object.keys(risks) as Filter[]).map(key => <button key={key} aria-pressed={risk === key}
          aria-label={risks[key]} title={thresholds[key]}
          aria-description={(counts ? format(counts[key]) + ". " : "") + thresholds[key]}
          onClick={() => { setRisk(key); setPage(0); }}>{risks[key]}{counts && <span>{format(counts[key])}</span>}</button>)}
      </div>
    </div>
    {invalid ? <p role="alert" className="empty">Use a publisher or model ID without spaces.</p> :
      loading ? <div className="empty" role="status">Loading models...</div> :
      !ordered ? <div className="empty" role="alert">Could not load the registry.
        <button className="secondary" onClick={() => setRetry(n => n+1)}>Try again</button></div> :
      !ordered.length ? <div className="empty" role="status">
        {query || risk !== "all" ? <>No matching models<button className="secondary" onClick={clear}>Clear filters</button></>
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
            .map(m => <Row key={m.id} model={m} open={() => select(m)}/>)}</tbody>
        </table>
        <div className="summary">
          <span>{format(ordered.length)} {ordered.length === 1 ? "model" : "models"} · {totalGB(ordered)} total</span>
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
        <a href="#registry" aria-current="page">Registry</a>
        <button onClick={() => show("activity")}>Recent activity</button>
      </nav>
      <button className="help" onClick={() => show("guide")}>How it works</button>
      <button className="primary" onClick={() => show("join")}>Contribute storage<ArrowRight size={16} aria-hidden="true"/></button>
    </div></header>
    <main className="wrap">
      <Overview data={result?.data} loading={!result} refresh={() => refresh(v => v+1)}/>
      <Registry version={version} counts={result?.data?.counts} select={show}/>
      <footer>
        <Network data={result?.data}/>
        Verified backups require a sample from each nonempty file in the last <span>30</span> days. Copies may share storage.
        {" "}<button onClick={() => show("guide")}>About verification</button></footer>
    </main>
    {panel && <Modal close={() => show(undefined)}>
      {panel === "activity" ? <Activity/> : typeof panel === "string" ? <Guide join={panel === "join"}/> : <Details pin={panel}/>}
    </Modal>}
  </>;
}
