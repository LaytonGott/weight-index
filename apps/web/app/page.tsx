"use client";

import { useEffect, useRef, useState } from "react";
import { Activity as Pulse, Boxes, ChevronRight, CircleHelp, Database, HardDrive, Plus,
  Radio, RefreshCw, Search, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { bytes, catalog, stats, useRead, type Model } from "./registry";
import { Activity } from "./activity";
import { Brand, Publisher } from "./marks";
import { Details, Guide, Modal } from "./panels";

const risks = { all: "All models", critical: "Critical", at_risk: "At risk", healthy: "Healthy" };
const thresholds = { all: "All current revisions", critical: "No verified backups",
  at_risk: "1 or 2 verified backups", healthy: "3 or more verified backups" };
type Filter = keyof typeof risks;
const format = (n: number) => n.toLocaleString("en-US");

function Overview({ version, refresh }: { version: number, refresh: () => void }) {
  const result = useRead("/api/stats", stats, version);
  const data = result?.data;
  const cards = [
    { icon: HardDrive, title: "Verified storage", value: data && bytes(data.verified_bytes),
      note: data && format(data.verified_backups) + " verified " + (data.verified_backups === 1 ? "backup" : "backups") },
    { icon: ShieldCheck, title: "Models preserved", value: data && format(data.models_preserved),
      note: data && "of " + format(data.models) + " tracked models" },
    { icon: ShieldAlert, title: "Models at risk", value: data && format(data.models_at_risk),
      note: data && format(data.snapshots_with_zero_verified_backups) + " with no backups" },
    { icon: Radio, title: "Active seeders", value: data && format(data.active_seeders),
      note: "In the last hour" },
  ];
  return <section className="overview" aria-label="Preservation statistics" aria-busy={!result}>
    <div className="heading">
      <h1>Network overview</h1>
      <button className="refresh" title="Refresh registry" onClick={() => result && refresh()} aria-disabled={!result}>
        <span className="sr-only">Refresh registry</span>
        {data && <span>Updated {new Date(data.generated_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>}
        <RefreshCw size={13} className={!result ? "motion-safe:animate-spin" : ""} />
      </button>
    </div>
    {result && !data ? <div className="notice" role="alert">Statistics unavailable. <button onClick={refresh}>Retry</button></div> :
      <div className="cards">{cards.map(({ icon: Icon, title, note, value }) =>
        <article key={title} className="card">
          <h2><Icon size={17} />{title}</h2>
          {data ? <><strong>{value}</strong><p>{note}</p></> : <div className="placeholder" />}
        </article>)}</div>}
  </section>;
}

const licenseLabels = new Map([
  ["apache-2.0", "Apache 2.0"], ["mit", "MIT"], ["gemma", "Gemma"], ["llama3.1", "Llama 3.1"],
  ["llama3.2", "Llama 3.2"], ["bsd-2-clause", "BSD 2-Clause"], ["bsd-3-clause", "BSD 3-Clause"],
  ["deepseek", "DeepSeek"], ["lfm1.0", "LFM 1.0"],
]);

function Row({ model: m, open }: { model: Model, open: () => void }) {
  return <tr>
    <td className="identity">
      <Publisher name={m.publisher}/>
      <div className="min-w-0"><button onClick={open} aria-label={m.title + ", " + m.repo}>{m.title}</button>
        <span>{m.publisher}</span></div>
    </td>
    <td className="size-cell">{bytes(m.total_bytes)}</td>
    <td className="license">{licenseLabels.get(m.license_name?.toLowerCase() ?? "") ?? m.license_name ?? "Unknown"}</td>
    <td className="copies">{format(m.verified_backup_count)}
      <span className="mobile-only"> verified</span>
      <span className="bars" aria-hidden="true">{[1,2,3].map(i =>
        <i key={i} className={m.verified_backup_count >= i ? "filled" : ""}/>)}</span></td>
    <td className="seeds">{m.seeders === undefined ? <><span aria-hidden="true">&ndash;</span><span className="sr-only">Unavailable</span></> : format(m.seeders)}</td>
    <td className="status-cell"><span className={"status " + m.risk}>{risks[m.risk]}</span></td>
    <td className="arrow"><ChevronRight size={16} aria-hidden="true"/></td>
  </tr>;
}

function Registry({ version, select }: { version: number, select: (model: Model) => void }) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [risk, setRisk] = useState<Filter>("all");
  const [pages, setPages] = useState<string[]>([]);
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
    const timer = setTimeout(() => { setQuery(input.trim()); setPages([]); }, 250);
    return () => clearTimeout(timer);
  }, [input, invalid]);
  const params = new URLSearchParams({ limit: "10" });
  const cursor = pages.at(-1);
  if (query) params.set("q", query);
  if (risk !== "all") params.set("risk", risk);
  if (cursor) params.set("cursor", cursor);
  const result = useRead("/api/models?" + params, catalog, retry + version);
  const loading = !result || query !== input.trim();
  const data = result?.data;
  const next = data?.next_cursor;
  function clear() {
    setInput(""); setQuery(""); setRisk("all"); setPages([]);
  }
  return <section className="registry" aria-labelledby="registry">
    <div className="tools">
      <h2 id="registry" tabIndex={-1}>Model registry</h2>
      <div className="filters" role="group" aria-label="Backup status">
        {(Object.keys(risks) as Filter[]).map(key => <button key={key} aria-pressed={risk === key}
          title={thresholds[key]} aria-description={thresholds[key]}
          onClick={() => { setRisk(key); setPages([]); }}>{risks[key]}</button>)}
      </div>
      <div className="search"><Search size={17} /><input ref={search} aria-label="Search models" aria-keyshortcuts="/" placeholder="Search models"
        maxLength={96} value={input} onChange={e => setInput(e.target.value)} />
        {input ? <button onClick={() => { setInput(""); search.current?.focus(); }} aria-label="Clear search"><X size={16}/></button>
          : <kbd aria-hidden="true">/</kbd>}
      </div>
    </div>
    {invalid ? <p role="alert" className="empty">Use a publisher or model ID without spaces.</p> :
      loading ? <div className="empty" role="status">Loading models...</div> :
      !data ? <div className="empty" role="alert"><Database/>Could not load the registry.
        <button className="secondary" onClick={() => setRetry(n => n+1)}>Try again</button></div> :
      !data.models.length ? <div className="empty" role="status"><Boxes/>
        {query || risk !== "all" || cursor ? <>No matching models<button className="secondary" onClick={clear}>Clear filters</button></>
          : <>No models yet<p>Sealed revisions will appear here after import.</p></>}</div> :
      <table aria-label="Current model revisions">
        <thead><tr>{["Model","Size","License","Verified backups","Seeders","Status",""].map(label =>
          <th key={label} scope="col" title={label === "Verified backups" ? "The target is 3 verified backups per model" : undefined}>{label}</th>)}</tr></thead>
        <tbody>{data.models.map(m => <Row key={m.id} model={m} open={() => select(m)} />)}</tbody>
      </table>}
    {(pages.length > 0 || next) && !invalid && <div className="paging">
      <span aria-live="polite">Page {pages.length + 1}</span>
      <button disabled={!pages.length || loading} onClick={() => { document.getElementById("registry")?.focus(); setPages(p => p.slice(0,-1)); }}>Previous</button>
      <button disabled={!next || loading} onClick={() => { document.getElementById("registry")?.focus(); if (next) setPages(p => [...p,next]); }}>Next</button>
    </div>}
  </section>;
}

export default function Home() {
  const [panel, show] = useState<"guide" | "join" | "activity" | Model>();
  const [version, refresh] = useState(0);
  return <>
    <header className="top"><div className="wrap">
      <a href="/" className="brand"><Brand/>weight-index</a>
      <nav aria-label="Registry navigation">
        <a href="/" aria-current="page"><Database size={16}/>Registry</a>
        <button aria-label="Recent activity" onClick={() => show("activity")}><Pulse size={17}/><span>Recent activity</span></button>
      </nav>
      <button className="help" aria-label="How it works" onClick={() => show("guide")}><CircleHelp size={17}/><span>How it works</span></button>
      <button className="primary" onClick={() => show("join")}><Plus size={17}/><span>Contribute<span className="wide"> storage</span></span></button>
    </div></header>
    <main className="wrap">
      <Overview version={version} refresh={() => refresh(v => v+1)}/>
      <Registry version={version} select={show}/>
      <footer><ShieldCheck size={16}/>Verified backups require a sample from each nonempty file in the last 30 days. Copies may share storage.
        <button onClick={() => show("guide")}>About verification</button></footer>
    </main>
    {panel && <Modal close={() => show(undefined)}>
      {panel === "activity" ? <Activity/> : typeof panel === "string" ? <Guide join={panel === "join"}/> : <Details pin={panel}/>}
    </Modal>}
  </>;
}
