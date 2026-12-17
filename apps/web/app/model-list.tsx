import { useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Publisher, tint } from "./marks";
import { CoverageRing, licenseName, risks } from "./model-ui";
import { bytes, type Model } from "./registry";

const format = (n: number) => n.toLocaleString("en-US");
const pageSize = 10;

function Row({ model: m, fragment }: { model: Model, fragment: string }) {
  const copies = format(m.verified_backup_count);
  return <tr style={{ "--tint": tint(m.repo) } as CSSProperties}>
    <td><div className="identity">
      <Publisher repo={m.repo}/>
      <div className="min-w-0">
        <a className="open" href={"/models/" + m.repo + fragment} aria-label={m.title + ", " + m.repo}>{m.title}</a>
        <span>{m.publisher}
          <span className="license"> &middot; {m.files_missing_sha256 ? "Checksums pending" : licenseName(m)}</span>
          <span className="inline-size"> &middot; {bytes(m.total_bytes)}</span>
          {!!m.seeders && m.eligible && <span className="seeds">{format(m.seeders)} {m.seeders === 1 ? "seeder" : "seeders"}</span>}
        </span>
      </div>
    </div></td>
    <td className="size-cell" title={m.total_bytes + " bytes"}>{bytes(m.total_bytes)}</td>
    <td className="actions">
      <div className="copies">
        <CoverageRing model={m} size={36}/>
        <span className="count">{copies}</span>
        <span className="status sr-only">{risks[m.risk]}</span>
      </div>
    </td>
  </tr>;
}

type Direction = "ascending" | "descending";

export function ModelList({ models, sizeSort, copySort, fragment = "" }: {
  models: Model[], sizeSort?: Direction, copySort?: Direction, fragment?: string,
}) {
  const [page, setPage] = useState(0);
  const lastPage = Math.ceil(models.length / pageSize) - 1;
  const current = Math.min(page, lastPage);
  const backedUp = models.filter(m => m.verified_backup_count > 0).length;
  function go(to: number) {
    document.getElementById("registry")?.focus();
    setPage(to);
  }
  return <div className="ledger">
    <table aria-label="Current model revisions">
      <thead><tr>
        <th scope="col">Model</th>
        <th scope="col" className="size-cell" aria-sort={sizeSort}>Size</th>
        <th scope="col" className="actions" aria-sort={copySort}>Verified copies</th>
      </tr></thead>
      <tbody>{models.slice(current * pageSize, (current + 1) * pageSize)
        .map(m => <Row key={m.id} model={m} fragment={fragment}/>)}</tbody>
    </table>
    <div className="summary">
      <span>{format(models.length)} {models.length === 1 ? "model" : "models"} &middot; {format(backedUp)} backed up</span>
      {lastPage > 0 && <div className="model-pages" role="group" aria-label="Model pages">
        <button aria-label="Previous" title="Previous page" disabled={!current} onClick={() => go(current - 1)}>
          <ChevronLeft size={17} aria-hidden="true"/>
        </button>
        <span aria-live="polite" aria-atomic="true"><span className="sr-only">Page </span>{current + 1} of {lastPage + 1}</span>
        <button aria-label="Next" title="Next page" disabled={current === lastPage} onClick={() => go(current + 1)}>
          <ChevronRight size={17} aria-hidden="true"/>
        </button>
      </div>}
    </div>
  </div>;
}
