"use client";

import { useState } from "react";
import { review } from "../engine/review";
import { MICRO } from "../engine/money";

const sample = [
  "Espresso beans\tkg\t10\t20\t0.5\t21\t7\t26",
  "Oat milk\tcartons\t12\t24\t1\t25\t8\t4.50",
  "Cold cups\teach\t400\t500\t0\t630\t310\t0.12",
  "Whole milk\tgal\t20\t40\t1\t50\t9\t4",
  "Matcha\tg\t\t500\t0\t360\t240\t0.20",
].join("\n");
const example = { label: "Juniper Café · Dec 7–13, 2026", sheet: sample };
const qty = (n: number) => (n / MICRO).toLocaleString("en-US", { maximumFractionDigits: 6 });
function dollars(cents: number) {
  const n = Math.abs(cents);
  return "$" + Math.floor(n / 100) + "." + String(n % 100).padStart(2, "0");
}

export default function Home() {
  const [data, setData] = useState(example);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const { lines, issues, units, flagged } = review(data.sheet);
  return <main>
    <header><b>☕︎ &nbsp; CAFÉ INVENTORY</b><span>{data.sheet === sample ? "Sample data" : "Manual entry"}</span>
      <nav><button onClick={() => setEditing(!editing)}>{editing ? "Cancel" : "Edit data"}</button>
      <button onClick={() => window.print()}>Print / PDF</button></nav>
    </header>
    {editing && <form onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const sheet = String(fields.get("sheet"));
      const label = String(fields.get("label")).trim();
      try {
        if (!label || !sheet.trim()) throw Error("Enter a location, week and at least one row.");
        review(sheet);
        setData({ label, sheet });
        setError("");
        setEditing(false);
      } catch (e) { setError(e instanceof Error ? e.message : "Check the values."); }
    }}>
      <label>Location and week<input name="label" defaultValue={data.label} required /></label>
      <label>Paste eight spreadsheet columns without headings
        <p>Item · Unit · Opening · Received · Waste · Recipe usage · Closing · USD per unit</p>
        <textarea name="sheet" rows={7} defaultValue={data.sheet} required wrap="off" />
      </label>
      <p>Use tabs and plain numbers. Keep units consistent. Leave unknowns blank, including usage with unmapped sales. Exclude unresolved transfers. Refreshing clears edits.</p>
      {error && <p role="alert">{error}</p>}
      <button>Update review</button>
    </form>}
    <h1>Weekly café review</h1>
    <p>{data.label}</p>
    <section>{[[lines.length, "Items compared"], [flagged.length, "Outside tolerance"], [issues.length, "Rows excluded"]].map(([n,label]) =>
      <div key={label}><strong>{n}</strong>{label}</div>)}</section>
    {issues.length > 0 && <aside><b>Check before deciding</b>{issues.map((msg,i) => <div key={i}>{msg}</div>)}</aside>}
    <h2>What to check first</h2>
    {!flagged.length && <p>{lines.length ? "No compared item exceeds tolerance." : "No complete rows to compare."}</p>}
    {flagged.slice(0,3).map(l => <article key={l.ingredientId}>
      <div><b>{l.ingredientId}</b> · {qty(Math.abs(l.varianceMicro))} {units.get(l.ingredientId)} {l.varianceMicro < 0 ? "below" : "above"} expected
        <p>{l.varianceMicro < 0 ? "Check the closing count, waste log and recipe portions." : "Check for late receipts or sales charged to the wrong ingredient."}</p>
      </div><b>{dollars(l.varianceCents)}</b></article>)}
    <h2>Count reconciliation</h2>
    <div className="scroll"><table><thead><tr>{["Item", "Open", "In", "Waste", "Recipe use", "Expected", "Counted", "Gap"].map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{lines.map(l => <tr key={l.ingredientId}>
        <td>{l.ingredientId} ({units.get(l.ingredientId)})</td>
        {[l.openingMicro,l.deliveriesMicro,l.wasteMicro,l.theoreticalUsageMicro,l.expectedClosingMicro,l.actualClosingMicro].map((v,i) => <td key={i}>{qty(v)}</td>)}
        <td>{l.varianceCents < 0 ? "−" : l.varianceCents > 0 ? "+" : ""}{dollars(l.varianceCents)}</td>
      </tr>)}</tbody></table></div>
    <footer>Expected stock = opening + receipts − waste − recipe use. The gap values counted stock above or below expectation at unit cost. It does not establish a loss or savings. The top three checks exceed 5% of recipe use, or have a discrepancy with zero use.</footer>
  </main>;
}
