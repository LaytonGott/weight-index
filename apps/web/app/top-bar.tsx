import { useState } from "react";
import { Guide, Modal } from "./panels";

// Three stacked squares: every model needs three copies.
function Logo() {
  return <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true">
    <mask id="logo-back"><path fill="#fff" d="M0 0h24v24H0z"/><rect x="3.4" y="3.4" width="17.2" height="17.2" rx="5.6"/></mask>
    <mask id="logo-middle"><path fill="#fff" d="M0 0h24v24H0z"/><rect x="7.4" y="7.4" width="17.2" height="17.2" rx="5.6"/></mask>
    <rect x="1" y="1" width="14" height="14" rx="4" fill="#8079ea" mask="url(#logo-back)"/>
    <rect x="5" y="5" width="14" height="14" rx="4" fill="#4f86f0" mask="url(#logo-middle)"/>
    <rect x="9" y="9" width="14" height="14" rx="4" fill="#1a5fd0"/>
  </svg>;
}

// The header shared by every page. It owns the How it works panel.
export function TopBar({ current }: { current?: "submit" }) {
  const [open, setOpen] = useState(false);
  return <>
    <header className="top"><div className="wrap">
      <a href="/" className="brand"><Logo/>Modelkeep</a>
      <nav aria-label="Main navigation">
        <button onClick={() => setOpen(true)}>How it works</button>
        <a href="/submit" aria-current={current === "submit" ? "page" : undefined}>Add a model</a>
      </nav>
    </div></header>
    {open && <Modal close={() => setOpen(false)}><Guide/></Modal>}
  </>;
}
