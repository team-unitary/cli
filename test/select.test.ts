import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing, Template } from "@unitary/sdk";
import { cc, duration, table, usd } from "../src/format.ts";
import { filterListings, parseDuration, parseEnv, parsePorts, pickListing, sshArgs, templateFits, UsageError } from "../src/select.ts";

const L = (gpu: string, ccPerMinute: number, o: Partial<Listing> = {}): Listing => ({
  listingId: `0x${ccPerMinute.toString(16).padStart(2, "0").repeat(32)}` as `0x${string}`,
  source: "provider",
  provider: "unitary",
  gpu,
  vramGb: Number(/(\d+)GB/.exec(gpu)?.[1] ?? 0),
  region: "global",
  nodeId: "0",
  available: true,
  ccPerMinute: String(ccPerMinute),
  ccPerHour: String(ccPerMinute * 60),
  ...o,
});
const listings = [L("RTX 4090 24GB", 2), L("RTX 4090 24GB", 1, { source: "community" }), L("H100 80GB", 5), L("RTX 3090 24GB", 0.5, { available: false }), L("RTX 5090 32GB", 3)];
const tpl = (o: Partial<Template>): Template => ({ id: "jupyter", image: "x", ports: [], minVramGb: 0, sources: ["provider", "community"], excludeGpu: null, ssh: true, models: null, customModelMinVramGb: null, ...o });

test("filterListings: free machines only, cheapest first", () => {
  assert.deepEqual(filterListings(listings).map((l) => l.ccPerMinute), ["1", "2", "3", "5"]);
  assert.equal(filterListings(listings, { includeBusy: true }).length, 5);
});

test("filterListings: search words, vram, price and source", () => {
  assert.deepEqual(filterListings(listings, { search: "rtx 4090" }).map((l) => l.source), ["community", "provider"]);
  assert.deepEqual(filterListings(listings, { minVramGb: 32 }).map((l) => l.gpu), ["RTX 5090 32GB", "H100 80GB"]);
  // 2 CC a minute is 120 CC an hour, which is $1.20
  assert.deepEqual(filterListings(listings, { maxUsdPerHour: 1.2 }).map((l) => l.ccPerMinute), ["1", "2"]);
  assert.deepEqual(filterListings(listings, { search: "4090", source: "provider" }).map((l) => l.ccPerMinute), ["2"]);
});

test("pickListing: cheapest match, exact id, and a clear error", () => {
  assert.equal(pickListing(listings, "4090").source, "community");
  assert.equal(pickListing(listings, listings[2].listingId).gpu, "H100 80GB");
  assert.throws(() => pickListing(listings, "3090"), UsageError); // busy
  assert.throws(() => pickListing(listings, "a100"), /No free GPU matches "a100"/);
  assert.throws(() => pickListing(listings, `0x${"ab".repeat(32)}`), /No listing with id/);
});

test("pickListing: a template narrows the choice by the API's own rules", () => {
  const llm = tpl({ id: "llm", minVramGb: 16, sources: ["provider"] });
  assert.equal(pickListing(listings, "4090", {}, llm).source, "provider");
  const comfy = tpl({ id: "comfyui", minVramGb: 12, excludeGpu: "\\b50[5-9]0\\b" });
  assert.equal(templateFits(comfy, listings[4]), false);
  assert.throws(() => pickListing(listings, "5090", {}, comfy), /comfyui template/);
});

test("parseDuration", () => {
  assert.equal(parseDuration({}), 60);
  assert.equal(parseDuration({}, 1440), 1440);
  assert.equal(parseDuration({ hours: "1.5" }), 90);
  assert.equal(parseDuration({ days: "2" }), 2880);
  assert.equal(parseDuration({ minutes: "0.2" }), 1);
  assert.throws(() => parseDuration({ hours: "1", days: "1" }), UsageError);
  assert.throws(() => parseDuration({ hours: "zero" }), UsageError);
  assert.throws(() => parseDuration({ minutes: "-5" }), UsageError);
});

test("parseEnv and parsePorts", () => {
  assert.deepEqual(parseEnv(["A=1", "TOKEN=a=b"]), { A: "1", TOKEN: "a=b" });
  assert.equal(parseEnv([]), undefined);
  assert.throws(() => parseEnv(["lower=1"]), UsageError);
  assert.throws(() => parseEnv(["NOVALUE"]), UsageError);
  assert.deepEqual(parsePorts(["8080", "22/tcp", "8888/http"]), ["8080/http", "22/tcp", "8888/http"]);
  assert.throws(() => parsePorts(["8080/udp"]), UsageError);
});

test("sshArgs: only a plain ssh line is run", () => {
  assert.deepEqual(sshArgs("ssh root@1.2.3.4 -p 2201"), ["root@1.2.3.4", "-p", "2201"]);
  assert.throws(() => sshArgs("rm -rf /"), UsageError);
  assert.throws(() => sshArgs("ssh root@host; curl evil"), UsageError);
  assert.throws(() => sshArgs("ssh root@host $(whoami)"), UsageError);
});

test("format", () => {
  assert.equal(cc("36"), "36 CC ($0.36)");
  assert.equal(cc("1114.8"), "1114.8 CC ($11.15)");
  assert.equal(usd(0.05), "$0.050");
  assert.equal(duration(45), "45 min");
  assert.equal(duration(90), "1.5 h");
  assert.equal(duration(2880), "2 d");
  assert.equal(table(["A", "BB"], [["x", null], ["long", 2]]), "A     BB\n----  --\nx     -\nlong  2");
});
