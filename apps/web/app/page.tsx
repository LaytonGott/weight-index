"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, RefreshCw } from "lucide-react";
import { bytes, stats, useCatalog, useRead, type Model, type Stats } from "./registry";
import { Activity } from "./activity";
import { ModelList } from "./model-list";
import { hasMark, Publisher } from "./marks";
import { Guide, Modal } from "./panels";
import { TopBar, type Panel } from "./top-bar";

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

// A pasted Hugging Face link becomes its repository ID.
function term(input: string) {
  const value = input.trim();
  return /^https:\/\/(?:www\.)?huggingface\.co\/([\w.-]+\/[\w.-]+)\/?(?:[?#].*)?$/.exec(value)?.[1] ?? value;
}

function Registry({ version, data, refresh, pending, input, setInput }: {
  data?:Stats, pending:boolean, refresh:()=>void, version: number,
  input: string, setInput: (value: string) => void,
}) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("all");
  const [publisher, setPublisher] = useState("");
  const [order, setOrder] = useState<Order>("copies");
  const [retry, setRetry] = useState(0);
  const wanted = term(input);
  const invalid = /[^a-zA-Z0-9._/-]/.test(wanted);
  useEffect(() => {
    if (invalid || wanted === query) return;
    const timer = setTimeout(() => { setQuery(wanted); setPublisher(""); }, 250);
    return () => clearTimeout(timer);
  }, [wanted, invalid, query]);
  const params = new URLSearchParams({ limit: "100" });
  if (query) params.set("q", query);
  const result = useCatalog("/api/models?" + params, retry + version);
  const loading = !result || query !== wanted;
  const all = result?.data;
  const publishers = [...new Map((all ?? []).filter(m => hasMark(m.repo)).map(m => [owner(m), m.repo])).entries()].slice(0, 8);
  const matches = all?.filter(m => !publisher || owner(m) === publisher);
  const ordered = matches?.filter(views[view].match).sort((a, b) =>
    order === "largest" ? compare(size(b), size(a)) :
    order === "smallest" ? compare(size(a), size(b)) :
    order === "most" ? b.verified_backup_count - a.verified_backup_count :
    order === "downloads" ? b.downloads - a.downloads :
    a.verified_backup_count - b.verified_backup_count || b.downloads - a.downloads ||
    compare(size(a), size(b)) || a.repo.localeCompare(b.repo));
  function clear() {
    setInput(""); setQuery(""); setView("all"); setPublisher("");
  }
  const sizeSort = order === "largest" ? "descending" : order === "smallest" ? "ascending" : undefined;
  const copySort = order === "copies" ? "ascending" : order === "most" ? "descending" : undefined;
  return <section className="registry" id="registry" tabIndex={-1} aria-label="Model registry">
    <div className="heading">
      <h1>Model backups</h1>
      <select className="order" aria-label="Sort models" value={order} onChange={e => setOrder(e.target.value as Order)}>
        {(Object.keys(orders) as Order[]).map(key => <option key={key} value={key}>{orders[key]}</option>)}
      </select>
    </div>
    <div className="tools">
      <div className="filters" role="group" aria-label="Show">
        {(Object.keys(views) as View[]).map(key => <button key={key} aria-pressed={view === key} className={key} aria-label={views[key].label}
          aria-description={matches ? format(matches.filter(views[key].match).length) + " models" : undefined}
          onClick={() => setView(key)}>{views[key].label}{matches && <span>{format(matches.filter(views[key].match).length)}</span>}</button>)}
      </div>
      {publishers.length > 1 && <div className="publishers" role="group" aria-label="Publisher">
        {publishers.map(([name, repo]) => <button key={name} aria-pressed={publisher === name} aria-label={name} title={name}
          onClick={() => setPublisher(publisher === name ? "" : name)}><Publisher repo={repo}/></button>)}
      </div>}
    </div>
    {invalid ? <p role="alert" className="empty">Use a publisher or model ID without spaces.</p> :
      loading ? <div className="empty" role="status">Loading models...</div> :
      !ordered ? <div className="empty" role="alert">Could not load the registry.
        <button className="secondary" onClick={() => setRetry(n => n+1)}>Try again</button></div> :
      !ordered.length ? <div className="empty" role="status">
        {query || publisher || view !== "all" ? <>No matching models<button className="secondary" onClick={clear}>Clear filters</button></>
          : <>No models yet<p>Sealed revisions will appear here after import.</p></>}</div> :
      <ModelList key={JSON.stringify([view, publisher, order])} models={ordered} sizeSort={sizeSort} copySort={copySort}/>}
    <div className="registry-links">
      <a href="/contribute">Find a model that fits your drive <ArrowRight size={14} aria-hidden="true"/></a>
      <Sync data={data} loading={pending} refresh={refresh}/>
    </div>
  </section>;
}

export default function Home() {
  const [panel, show] = useState<Panel>();
  const [version, refresh] = useState(0);
  const [input, setInput] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const result = useRead("/api/stats", stats, version);
  // A search started on a model page arrives as ?q=.
  useEffect(() => {
    const q = new URLSearchParams(location.search).get("q");
    if (q) setInput(q.slice(0, 160));
  }, []);
  return <>
    <TopBar input={input} setInput={setInput} search={search} show={show} current="models"/>
    <main className="wrap">
      <Registry version={version} data={result?.data} input={input} setInput={setInput}
        pending={!result} refresh={()=>refresh(v=>v+1)}/>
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
      {panel === "activity" ? <Activity/> : <Guide join={panel === "join"}/>}
    </Modal>}
  </>;
}
