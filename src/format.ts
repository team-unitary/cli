// Plain-text output: aligned tables and money. No colors, so it reads the same in a pipe or a log.
import { USD_PER_CC } from "./select.ts";

export function table(head: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const cells = [head, ...rows.map((r) => r.map((c) => (c === null || c === undefined ? "-" : String(c))))];
  const width = head.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(width[i]))).join("  ").trimEnd();
  return [line(cells[0]), line(width.map((w) => "-".repeat(w))), ...cells.slice(1).map(line)].join("\n");
}

/** "12.50 CC ($0.13)". CC amounts come from the API as decimal strings. */
export function cc(amount: string | number): string {
  const n = Number(amount);
  return `${trim(n)} CC (${usd(n * USD_PER_CC)})`;
}

export function usd(n: number): string {
  return `$${n < 1 ? n.toFixed(n < 0.1 && n > 0 ? 3 : 2) : n.toFixed(2)}`;
}

/** Up to 2 decimals, without trailing zeros. */
export function trim(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, "");
}

export function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${trim(minutes / 60)} h`;
  return `${trim(minutes / 1440)} d`;
}
