"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Activity } from "../activity";
import { ModelList } from "../model-list";
import { Guide, Modal } from "../panels";
import { useCatalog } from "../registry";
import { fittingModels, pickerSpace, storageGB } from "../storage";
import { TopBar, type Panel } from "../top-bar";

const stops = [5, 10, 20, 40, 80];

export default function ContributePage() {
  const [panel, show] = useState<Panel>();
  const [input, setInput] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const [space, setSpace] = useState("20");
  const [version, refresh] = useState(0);
  const catalog = useCatalog("/api/models?limit=100", version);
  const gb = storageGB(space);
  const sliderGB = Math.max(5, Math.min(80, gb));
  const models = catalog?.data && gb ? fittingModels(catalog.data, gb) : [];

  useEffect(() => {
    const restore = () => setSpace(String(pickerSpace() || 20));
    restore();
    window.addEventListener("hashchange", restore);
    return () => window.removeEventListener("hashchange", restore);
  }, []);

  // The fragment keeps the filter on Back without sending a disk size to the server.
  function change(value: string) {
    setSpace(value);
    const amount = storageGB(value);
    history.replaceState(history.state, "", amount ? "#space=" + amount : location.pathname);
  }

  return <>
    <TopBar search={search} input={input} setInput={setInput} show={show} current="contribute"
      submit={() => { if (input.trim()) location.assign("/?q=" + encodeURIComponent(input.trim())); }}/>
    <main className="wrap">
      <div className="heading">
        <h1>Contribute storage</h1>
        <a className="back" href="/"><ArrowLeft size={15} aria-hidden="true"/>All models</a>
      </div>
      <section className="storage" aria-label="Storage budget">
        <div className="heading">
          <label htmlFor="space">Available space</label>
          <div className="amount">
            <input id="space" inputMode="numeric" value={space} aria-invalid={!gb}
              aria-describedby={gb ? "units" : "space-error"} onChange={e => change(e.target.value)}/>
            <span id="units">GB</span>
          </div>
        </div>
        <input className="range" type="range" min="0" max="100" step="any" aria-label="Quick space selection"
          value={25 * Math.log2(sliderGB / 5)} aria-valuetext={sliderGB + " GB"}
          onKeyDown={e => {
            // The scale doubles at each tick. Keep every whole GB accessible by keyboard.
            const delta = e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 :
              e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : 0;
            if (!delta) return;
            e.preventDefault();
            change(String(Math.max(5, Math.min(80, sliderGB + delta))));
          }}
          onChange={e => change(String(Math.round(5 * 2 ** (e.target.valueAsNumber / 25))))}/>
        <div className="stops">{stops.map(n => <button key={n} aria-pressed={gb === n}
          onClick={() => change(String(n))}>{n} GB</button>)}</div>
        {!gb && <p role="alert" id="space-error">Enter a whole number from 1 to 9,007,199 GB.</p>}
      </section>
      <section className="registry matches" id="registry" tabIndex={-1} aria-label="Matching models">
        <div className="heading"><h2>Models that fit</h2><span>Fewest copies first</span></div>
        {!gb ? null : !catalog ? <p role="status" className="empty">Loading models...</p> :
          !catalog.data ? <div className="empty" role="alert">Could not load the registry.
            <button onClick={() => refresh(v => v + 1)}>Try again</button></div> :
          !models.length ? <p className="empty" role="status">No matches at {gb.toLocaleString("en-US")} GB. Try more space.</p> :
          <ModelList key={gb} models={models} fragment={"#space=" + gb} copySort="ascending"/>}
        <div className="registry-links">
          {!!models.length && <span>Each model fits on its own and is ready to verify.</span>}
          <button onClick={() => show("join")}>Set up the CLI</button>
        </div>
      </section>
    </main>
    {panel && <Modal close={() => show(undefined)}>
      {panel === "activity" ? <Activity/> : <Guide join={panel === "join"} space={gb || undefined}/>}
    </Modal>}
  </>;
}
