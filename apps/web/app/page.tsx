"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { HardDrive, RefreshCw, Search, Share, X } from "lucide-react";
import { family, bytes, stats, useCatalog, useRead, type Model, type Stats } from "./registry";
import { Activity } from "./activity";
import { CoverageRing, risks } from "./model-ui";
import { hasMark, Publisher, tint } from "./marks";
import { Details, Guide, Modal } from "./panels";

const views = {
  all: { label: "All", match: () => true },
  needs: { label: "Needs copies", match: (m: Model) => m.verified_backup_count < 3 },
  shareable: { label: "Shareable", match: (m: Model) => m.eligible },
};
type View = keyof typeof views;
const orders = { copies: "Fewest copies", most: "Most copies", downloads: "Most downloaded", largest: "Largest", smallest: "Smallest" };
type Order = keyof typeof orders;
const format = (n: number) => n.toLocaleString("en-US");
const clock = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/Chicago", timeZoneName: "short",
});
const size = (m: Model) => BigInt(m.total_bytes);
const compare = (x: bigint, y: bigint) => x < y ? -1 : x > y ? 1 : 0;
const owner = (m: Model) => m.repo.split("/")[0] ?? "";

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
        <span>{m.publisher} &middot; <span className="size-cell" title={m.total_bytes+" bytes"}>{bytes(m.total_bytes)}</span>
          {!!m.seeders && m.eligible && <span className="seeds">{format(m.seeders)} {m.seeders === 1 ? "seeder" : "seeders"}</span>}
          {siblings>1 && <> &middot; <a className="family-link" href={"/models/"+m.repo}>{siblings} variants</a></>}</span></div>
    </div></td>
    <td className="actions">
      {m.eligible && <button className="download" aria-label={"Pull "+m.repo} title="Free to share" onClick={open}>
        <Share size={15} aria-hidden="true"/></button>}
      <div className="copies" title={format(m.verified_backup_count)+" of 3 verified copies"}>
        <CoverageRing model={m} size={36}/>
        <span className="count" aria-hidden="true">{format(m.verified_backup_count)}</span>
        <span className="status sr-only">{risks[m.risk]}</span>
      </div>
    </td>
  </tr>;
}

const pageSize = 10;

function totalSize(models: Model[]) {
  return bytes(models.reduce((total, m) => total + size(m), BigInt(0)).toString());
}

// A pasted Hugging Face link becomes its repository ID.
function term(input: string) {
  const value = input.trim();
  return /^https:\/\/(?:www\.)?huggingface\.co\/([\w.-]+\/[\w.-]+)\/?(?:[?#].*)?$/.exec(value)?.[1] ?? value;
}

function Registry({ version, data, refresh, pending, select, input, setInput }: {
  data?:Stats, pending:boolean, refresh:()=>void, version: number, select: (model: Model) => void,
  input: string, setInput: (value: string) => void,
}) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("all");
  const [publisher, setPublisher] = useState("");
  const [order, setOrder] = useState<Order>("copies");
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const wanted = term(input);
  const invalid = /[^a-zA-Z0-9._/-]/.test(wanted);
  useEffect(() => {
    if (invalid) return;
    const timer = setTimeout(() => { setQuery(wanted); setPage(0); }, 250);
    return () => clearTimeout(timer);
  }, [wanted, invalid]);
  const params = new URLSearchParams({ limit: "100" });
  if (query) params.set("q", query);
  const result = useCatalog("/api/models?" + params, retry + version);
  const loading = !result || query !== wanted;
  const all = result?.data;
  const publishers = [...new Map((all ?? []).filter(m => hasMark(m.repo)).map(m => [owner(m), m.repo])).entries()].slice(0, 8);
  const models = all?.filter(m => views[view].match(m) && (!publisher || owner(m) === publisher));
  const ranked = models?.slice().sort((a, b) =>
    order === "largest" ? compare(size(b), size(a)) :
    order === "smallest" ? compare(size(a), size(b)) :
    order === "most" ? b.verified_backup_count - a.verified_backup_count :
    order === "downloads" ? b.downloads - a.downloads :
    a.verified_backup_count - b.verified_backup_count || b.downloads - a.downloads ||
    compare(size(a), size(b)) || a.repo.localeCompare(b.repo));
  const groups = new Map<string,number>();
  for (const m of ranked ?? []) groups.set(family(m.title), (groups.get(family(m.title)) ?? 0) + 1);
  const shown = new Set<string>();
  const ordered = ranked?.filter(m => {
    const key = family(m.title);
    if (shown.has(key)) return false;
    shown.add(key); return true;
  });
  const lastPage = Math.max(0, Math.ceil((ordered?.length ?? 0) / pageSize) - 1);
  const current = Math.min(page, lastPage);
  function go(to: number) {
    document.getElementById("registry")?.focus();
    setPage(to);
  }
  function clear() {
    setInput(""); setQuery(""); setView("all"); setPublisher(""); setPage(0);
  }
  const sizeSort = order === "largest" ? "descending" : order === "smallest" ? "ascending" : undefined;
  const copySort = order === "copies" ? "ascending" : order === "most" ? "descending" : undefined;
  return <section className="registry" id="registry" tabIndex={-1} aria-label="Model registry">
    <div className="heading">
      <h1>All models</h1>
      <select className="order" aria-label="Sort models" value={order} onChange={e => { setOrder(e.target.value as Order); setPage(0); }}>
        {(Object.keys(orders) as Order[]).map(key => <option key={key} value={key}>{orders[key]}</option>)}
      </select>
    </div>
    <div className="tools">
      <div className="filters" role="group" aria-label="Show">
        {(Object.keys(views) as View[]).map(key => <button key={key} aria-pressed={view === key} className={key} aria-label={views[key].label}
          aria-description={all ? format(all.filter(views[key].match).length) + " models" : undefined}
          onClick={() => { setView(key); setPage(0); }}>{views[key].label}{all && <span>{format(all.filter(views[key].match).length)}</span>}</button>)}
      </div>
      {publishers.length > 1 && <div className="publishers" role="group" aria-label="Publisher">
        {publishers.map(([name, repo]) => <button key={name} aria-pressed={publisher === name} aria-label={name} title={name}
          onClick={() => { setPublisher(publisher === name ? "" : name); setPage(0); }}><Publisher repo={repo}/></button>)}
      </div>}
    </div>
    {invalid ? <p role="alert" className="empty">Use a publisher or model ID without spaces.</p> :
      loading ? <div className="empty" role="status">Loading models...</div> :
      !ordered ? <div className="empty" role="alert">Could not load the registry.
        <button className="secondary" onClick={() => setRetry(n => n+1)}>Try again</button></div> :
      !ordered.length ? <div className="empty" role="status">
        {query || publisher || view !== "all" ? <>No matching models<button className="secondary" onClick={clear}>Clear filters</button></>
          : <>No models yet<p>Sealed revisions will appear here after import.</p></>}</div> :
      <div className="ledger">
        <table aria-label="Current model revisions">
          <thead className="sr-only"><tr>
            <th scope="col" aria-sort={sizeSort}>Model and size</th>
            <th scope="col" aria-sort={copySort}>Verified copies</th>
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
    <Sync data={data} loading={pending} refresh={refresh}/>
  </section>;
}

export default function Home() {
  const [panel, show] = useState<"guide" | "join" | "activity" | Model>();
  const [version, refresh] = useState(0);
  const [input, setInput] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const result = useRead("/api/stats", stats, version);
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
  return <>
    <header className="top"><div className="wrap">
      <a href="/" className="brand">
        <svg width="34" height="24" viewBox="0 0 34 24" aria-hidden="true">
          <path d="M4 6 10 18 17 6 24 18 30 6" fill="none" stroke="currentColor" strokeWidth="3"/>
          {[4,10,17,24,30].map((x,i) => <circle key={x} cx={x} cy={i%2 ? 18 : 6} r="3.8" fill="currentColor"/>)}
        </svg>weight-index</a>
      <nav aria-label="Registry navigation">
        <a href="#registry" aria-current="page">Models</a>
        <button aria-label="Recent activity" onClick={() => show("activity")}>Activity</button>
        <button onClick={() => show("guide")}>Docs</button>
      </nav>
      <div className="search"><Search size={16} aria-hidden="true"/><input ref={search} aria-label="Search models" aria-keyshortcuts="/"
        placeholder="Search or paste a Hugging Face link" maxLength={160} value={input} onChange={e => setInput(e.target.value)} />
        {input ? <button onClick={() => { setInput(""); search.current?.focus(); }} aria-label="Clear search"><X size={16}/></button>
          : <kbd aria-hidden="true">/</kbd>}
      </div>
      <button className="node" aria-label="Your node" onClick={() => show("join")}>
        <span className="node-mark"><HardDrive size={16} aria-hidden="true"/></span>
        <span><strong>Your node</strong><small>Not set up</small></span>
        <i aria-hidden="true"/>
      </button>
    </div></header>
    <main className="wrap">
      <Registry version={version} data={result?.data} input={input} setInput={setInput}
        pending={!result} refresh={()=>refresh(v=>v+1)} select={show}/>
      <footer>
        <Network data={result?.data}/>
        <p className="links"><a href="/submit">Submit model</a> &middot; <a href="/catalog.jsonl" download>Download catalog (JSONL)</a> &middot; <a href="/agent-setup.txt">Agent setup guide</a> &middot; <button onClick={() => show("guide")}>About verification</button></p>
        <details>
          <summary>How recovery works</summary>
          <p><strong>After a takedown</strong> weight-index shows which pinned revisions community members recently verified on their drives. This ledger coordinates backups. It hosts no files. Private NAS owners can verify cold storage without sharing. For eligible models, volunteers can offer independently checked HTTPS mirrors or opt into BitTorrent. Downloads go directly to those sources. Recovery still depends on a reachable copy.</p>
          <p><strong>Privacy</strong> Verification never joins a public BitTorrent swarm or exposes your IP to peers. Seeding is optional and can reveal your IP. Your public profile is off by default.</p>
          <p><strong>Proof of backup</strong> The Rust CLI checks local files against their hashes. Each key must pass a random byte-range challenge for every nonempty file within 30 days. These samples cannot guarantee separate drives, permanent availability or recovery.</p>
        </details>
      </footer>
    </main>
    {panel && <Modal close={() => show(undefined)}>
      {panel === "activity" ? <Activity/> : typeof panel === "string" ? <Guide join={panel === "join"}/> : <Details pin={panel}/>}
    </Modal>}
  </>;
}
