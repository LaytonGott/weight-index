import { useEffect, type RefObject } from "react";
import { HardDrive, Search, X } from "lucide-react";

export type Panel = "guide" | "join" | "activity";

// The floating bar shared by the list and every model page.
export function TopBar({ input, setInput, search, show, current, submit }: {
  input: string, setInput: (value: string) => void, search: RefObject<HTMLInputElement | null>,
  show: (panel: Panel) => void, current?: "models" | "contribute", submit?: () => void,
}) {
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
  }, [search]);
  return <header className="top"><div className="wrap">
    <a href="/" className="brand">
      <svg width="34" height="24" viewBox="0 0 34 24" aria-hidden="true">
        <path d="M4 6 10 18 17 6 24 18 30 6" fill="none" stroke="currentColor" strokeWidth="3"/>
        {[4,10,17,24,30].map((x,i) => <circle key={x} cx={x} cy={i%2 ? 18 : 6} r="3.8" fill="currentColor"/>)}
      </svg>weight-index</a>
    <nav aria-label="Registry navigation">
      <a href={current === "models" ? "#registry" : "/"} aria-current={current === "models" ? "page" : undefined}>Models</a>
      <button aria-label="Recent activity" onClick={() => show("activity")}>Activity</button>
      <button onClick={() => show("guide")}>Docs</button>
    </nav>
    <div className="search"><Search size={16} aria-hidden="true"/><input ref={search} aria-label="Search models" aria-keyshortcuts="/"
      placeholder="Search or paste a link" maxLength={160} value={input} onChange={e => setInput(e.target.value)}
      onKeyDown={e => { if (e.key === "Enter" && submit) submit(); }}/>
      {input ? <button onClick={() => { setInput(""); search.current?.focus(); }} aria-label="Clear search"><X size={16}/></button>
        : <kbd aria-hidden="true">/</kbd>}
    </div>
    <a className="node" href="/contribute" aria-current={current === "contribute" ? "page" : undefined}>
      <span className="node-mark"><HardDrive size={16} aria-hidden="true"/></span>
      <strong>Contribute</strong>
    </a>
  </div></header>;
}
