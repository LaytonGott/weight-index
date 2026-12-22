"use client";

import { useEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { useCatalog, type Model } from "./registry";
import { ModelList } from "./model-list";
import { TopBar } from "./top-bar";

const orders = { copies: "Fewest copies", most: "Most copies", downloads: "Most downloaded", largest: "Largest", smallest: "Smallest" };
type Order = keyof typeof orders;
const size = (m: Model) => BigInt(m.total_bytes);
const compare = (x: bigint, y: bigint) => x < y ? -1 : x > y ? 1 : 0;

// A pasted Hugging Face link becomes its repository ID.
function term(input: string) {
  const value = input.trim();
  return /^https:\/\/(?:www\.)?huggingface\.co\/([\w.-]+\/[\w.-]+)\/?(?:[?#].*)?$/.exec(value)?.[1] ?? value;
}

export default function Home() {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState<Order>("copies");
  const [version, setVersion] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const wanted = term(input);
  const invalid = /[^a-zA-Z0-9._/-]/.test(wanted);
  // A shared search link arrives as ?q=.
  useEffect(() => {
    const q = new URLSearchParams(location.search).get("q");
    if (q) setInput(q.slice(0, 160));
  }, []);
  useEffect(() => {
    if (invalid || wanted === query) return;
    const timer = setTimeout(() => setQuery(wanted), 250);
    return () => clearTimeout(timer);
  }, [wanted, invalid, query]);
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
  const params = new URLSearchParams({ limit: "100" });
  if (query) params.set("q", query);
  const result = useCatalog("/api/models?" + params, version);
  const loading = !result || query !== wanted;
  const ordered = result?.data && [...result.data].sort((a, b) =>
    order === "largest" ? compare(size(b), size(a)) :
    order === "smallest" ? compare(size(a), size(b)) :
    order === "most" ? b.verified_backup_count - a.verified_backup_count :
    order === "downloads" ? b.downloads - a.downloads :
    a.verified_backup_count - b.verified_backup_count || b.downloads - a.downloads ||
    compare(size(a), size(b)) || a.repo.localeCompare(b.repo));
  const sizeSort = order === "largest" ? "descending" : order === "smallest" ? "ascending" : undefined;
  const copySort = order === "copies" ? "ascending" : order === "most" ? "descending" : undefined;
  function clear() {
    setInput(""); setQuery("");
    search.current?.focus();
  }
  return <>
    <TopBar/>
    <main className="wrap">
      <h1>Keep open models from disappearing</h1>
      <p className="intro">Companies can take a model down at any time. Keep a copy on your computer, so there is a backup if they do.</p>
      <a className="action start" href="/contribute">Find a model to keep</a>
      <h2>Or pick one yourself</h2>
      <div className="find">
        <div className="search">
          <Search size={18} aria-hidden="true"/>
          <input ref={search} aria-label="Search models" aria-keyshortcuts="/" placeholder="Search models"
            maxLength={160} value={input} onChange={e => setInput(e.target.value)}/>
          {input && <button onClick={clear} aria-label="Clear search"><X size={17}/></button>}
        </div>
        <select className="order" aria-label="Sort models" value={order} onChange={e => setOrder(e.target.value as Order)}>
          {(Object.keys(orders) as Order[]).map(key => <option key={key} value={key}>{orders[key]}</option>)}
        </select>
      </div>
      <section className="registry" id="registry" tabIndex={-1} aria-label="Models">
        {invalid ? <p role="alert" className="empty">Use a publisher or model name without spaces.</p> :
          loading ? <div className="empty" role="status">Loading models...</div> :
          !ordered ? <div className="empty" role="alert">Could not load the models.
            <button onClick={() => setVersion(n => n + 1)}>Try again</button></div> :
          !ordered.length ? <div className="empty" role="status">{query ? "No matching models" : "No models yet"}
            <a href="/submit">Add a model</a></div> :
          <ModelList key={order} models={ordered} sizeSort={sizeSort} copySort={copySort}/>}
      </section>
    </main>
  </>;
}
