// Pure helpers: picking a GPU from the live listings and turning flags into numbers. No network, no wallet.
import type { Listing, Template } from "@unitary/sdk";

/** 1 CC is always $0.01. */
export const USD_PER_CC = 0.01;

export class UsageError extends Error {}

export type GpuFilter = {
  /** Words that must all appear in the GPU name ("4090", "rtx 4090", "h100"). */
  search?: string;
  minVramGb?: number;
  /** Highest price to accept, in US dollars per hour. */
  maxUsdPerHour?: number;
  source?: "provider" | "community";
  /** Keep machines that are busy right now too. */
  includeBusy?: boolean;
};

export const usdPerHour = (l: Pick<Listing, "ccPerHour">) => Number(l.ccPerHour) * USD_PER_CC;

const words = (s: string) => s.toLowerCase().split(/[\s,]+/).filter(Boolean);

/** Listings that match the filter, cheapest first. */
export function filterListings(listings: Listing[], f: GpuFilter = {}): Listing[] {
  const need = words(f.search ?? "");
  return listings
    .filter((l) => f.includeBusy || l.available)
    .filter((l) => need.every((w) => l.gpu.toLowerCase().includes(w)))
    .filter((l) => f.minVramGb === undefined || (l.vramGb ?? 0) >= f.minVramGb)
    .filter((l) => f.maxUsdPerHour === undefined || usdPerHour(l) <= f.maxUsdPerHour)
    .filter((l) => !f.source || l.source === f.source)
    .sort((a, b) => Number(a.ccPerMinute) - Number(b.ccPerMinute));
}

/** Whether a one-click template can run on this listing (same rules the API applies). */
export function templateFits(t: Template, l: Listing): boolean {
  if ((l.vramGb ?? 0) < t.minVramGb) return false;
  if (!t.sources.includes(l.source)) return false;
  if (t.excludeGpu && new RegExp(t.excludeGpu, "i").test(l.gpu)) return false;
  return true;
}

/**
 * The listing a rent command means: a full listing id is taken as it is, anything else is a search, and the
 * cheapest free machine that matches wins.
 */
export function pickListing(listings: Listing[], query: string | undefined, f: GpuFilter = {}, template?: Template): Listing {
  if (query && /^0x[0-9a-fA-F]{64}$/.test(query)) {
    const exact = listings.find((l) => l.listingId.toLowerCase() === query.toLowerCase());
    if (!exact) throw new UsageError(`No listing with id ${query}. Run "unitary gpus" to see what is on offer.`);
    return exact;
  }
  let pool = filterListings(listings, { ...f, search: query ?? f.search });
  if (template) pool = pool.filter((l) => templateFits(template, l));
  if (!pool.length) {
    const what = [query ? `"${query}"` : "your filters", template ? `the ${template.id} template` : ""].filter(Boolean).join(" and ");
    throw new UsageError(`No free GPU matches ${what}. Run "unitary gpus" to see what is on offer.`);
  }
  return pool[0];
}

/** Minutes to prepay from --minutes / --hours / --days. Whole minutes, at least 1. */
export function parseDuration(o: { minutes?: string; hours?: string; days?: string }, fallbackMinutes = 60): number {
  const given = [o.minutes, o.hours, o.days].filter((v) => v !== undefined).length;
  if (given > 1) throw new UsageError("Give only one of --minutes, --hours or --days.");
  const n = (v: string, flag: string) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x <= 0) throw new UsageError(`${flag} must be a number above zero.`);
    return x;
  };
  let minutes = fallbackMinutes;
  if (o.minutes !== undefined) minutes = n(o.minutes, "--minutes");
  if (o.hours !== undefined) minutes = n(o.hours, "--hours") * 60;
  if (o.days !== undefined) minutes = n(o.days, "--days") * 1440;
  minutes = Math.ceil(minutes);
  if (minutes < 1) throw new UsageError("The rental must be at least 1 minute.");
  return minutes;
}

/** KEY=VALUE pairs from repeated --env flags. Names follow the API's rule: capitals, digits and underscores. */
export function parseEnv(pairs: string[] = []): Record<string, string> | undefined {
  if (!pairs.length) return undefined;
  const env: Record<string, string> = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    if (i < 1) throw new UsageError(`--env takes KEY=VALUE, got "${p}".`);
    const k = p.slice(0, i);
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k)) throw new UsageError(`Env name "${k}" must be capitals, digits and underscores.`);
    env[k] = p.slice(i + 1);
  }
  return env;
}

/** Ports as the API wants them ("8080/http", "22/tcp"). A bare number means http. */
export function parsePorts(ports: string[] = []): string[] | undefined {
  if (!ports.length) return undefined;
  return ports.map((p) => {
    const v = /^\d{2,5}$/.test(p) ? `${p}/http` : p;
    if (!/^\d{2,5}\/(tcp|http)$/.test(v)) throw new UsageError(`--port takes 8080, 8080/http or 22/tcp, got "${p}".`);
    return v;
  });
}

/** Split an "ssh user@host -p 1234" line into the program and its arguments. Only ssh lines are accepted. */
export function sshArgs(line: string): string[] {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== "ssh" || parts.length < 2) throw new UsageError(`Not an ssh command: ${line}`);
  for (const p of parts.slice(1)) if (!/^[\w.@:\-/[\]]+$/.test(p)) throw new UsageError(`Unexpected character in the ssh command: ${p}`);
  return parts.slice(1);
}
