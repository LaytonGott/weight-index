"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useCatalog, type Model } from "./registry";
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
const size = (m: Model) => BigInt(m.total_bytes);
const compare = (x: bigint, y: bigint) => x < y ? -1 : x > y ? 1 : 0;
const owner = (m: Model) => m.repo.split("/")[0] ?? "";

// A pasted Hugging Face link becomes its repository ID.
function term(input: string) {
  const value = input.trim();
  return /^https:\/\/(?:www\.)?huggingface\.co\/([\w.-]+\/[\w.-]+)\/?(?:[?#].*)?$/.exec(value)?.[1] ?? value;
}

function Registry({ input, setInput }: {
  input: string, setInput: (value: string) => void,
}) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("all");
  const [publisher, setPublisher] = useState("");
  const [order, setOrder] = useState<Order>("copies");
  const [version, setVersion] = useState(0);
  const wanted = term(input);
  const invalid = /[^a-zA-Z0-9._/-]/.test(wanted);
  useEffect(() => {
    if (invalid || wanted === query) return;
    const timer = setTimeout(() => { setQuery(wanted); setPublisher(""); }, 250);
    return () => clearTimeout(timer);
  }, [wanted, invalid, query]);
  const params = new URLSearchParams({ limit: "100" });
  if (query) params.set("q", query);
  const result = useCatalog("/api/models?" + params, version);
  const loading = !result || query !== wanted;
  const refresh = () => { if (!loading) setVersion(n => n + 1); };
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
      <div className="registry-title">
        <h1>Model backups</h1>
        <button aria-label="Refresh registry" title="Refresh registry" onClick={refresh} aria-disabled={loading}>
          <RefreshCw size={14} aria-hidden="true"/>
        </button>
      </div>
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
        <button className="secondary" onClick={refresh}>Try again</button></div> :
      !ordered.length ? <div className="empty" role="status">
        {query || publisher || view !== "all" ? <>No matching models<button className="secondary" onClick={clear}>Clear filters</button></>
          : <>No models yet</>}
        <a href="/submit">Submit model</a></div> :
      <ModelList key={JSON.stringify([view, publisher, order])} models={ordered} sizeSort={sizeSort} copySort={copySort}/>}
  </section>;
}

export default function Home() {
  const [panel, show] = useState<Panel>();
  const [input, setInput] = useState("");
  const search = useRef<HTMLInputElement>(null);
  // A search started on a model page arrives as ?q=.
  useEffect(() => {
    const q = new URLSearchParams(location.search).get("q");
    if (q) setInput(q.slice(0, 160));
  }, []);
  return <>
    <TopBar input={input} setInput={setInput} search={search} show={show} current="models"/>
    <main className="wrap">
      <Registry input={input} setInput={setInput}/>
    </main>
    {panel && <Modal close={() => show(undefined)}>
      {panel === "activity" ? <Activity/> : <Guide join={panel === "join"}/>}
    </Modal>}
  </>;
}
