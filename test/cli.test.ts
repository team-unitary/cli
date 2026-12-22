// Runs the real CLI entry as a child process against a small fake of the public API.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const listing = (gpu: string, vramGb: number, ccPerMinute: string, available = true) => ({
  listingId: `0x${Buffer.from(gpu).toString("hex").padEnd(64, "0").slice(0, 64)}`,
  source: "provider", provider: "unitary", gpu, vramGb, region: "global", nodeId: "0", available, ccPerMinute, ccPerHour: String(Number(ccPerMinute) * 60),
});
const LISTINGS = [listing("RTX 4090 24GB", 24, "1.5"), listing("A4000 16GB", 16, "0.3"), listing("H100 80GB", 80, "4", false)];

let server: Server;
let api = "";
const seen: Array<{ path: string; body: string }> = [];

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", body });
      const send = (code: number, v: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(v));
      if (req.url === "/v1/listings") return send(200, LISTINGS);
      if (req.url === "/v1/quote") return send(200, { cost: String(JSON.parse(body).minutes * 1.5), fromBonus: "0", fromCredits: "0" });
      if (req.url === "/v1/ai/models") return send(200, { data: [{ id: "acme/small", owned_by: "acme", name: "Small", context_window: 8000, max_output_tokens: 1000, cc_per_million_input_tokens: 100, cc_per_million_output_tokens: 300 }] });
      send(404, { error: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

const home = mkdtempSync(join(tmpdir(), "unitary-cli-"));
function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, UNITARY_API: api, UNITARY_HOME: home, UNITARY_PRIVATE_KEY: "", ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

test("help and version", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /unitary rent <gpu>/);
  assert.equal((await run([])).stdout, h.stdout);
});

test("gpus: table, search and --json", async () => {
  const t = await run(["gpus"]);
  assert.equal(t.code, 0);
  const rows = t.stdout.split("\n");
  assert.match(rows[2], /^A4000 16GB\s+16 GB\s+\$0\.18\s+18\s+provider\s+yes$/);
  assert.doesNotMatch(t.stdout, /H100/);
  assert.match((await run(["gpus", "--all"])).stdout, /H100 80GB.*busy/);
  const j = JSON.parse((await run(["gpus", "4090", "--json"])).stdout);
  assert.deepEqual(j.map((l: { gpu: string }) => l.gpu), ["RTX 4090 24GB"]);
  assert.match((await run(["gpus", "--max-price", "0.5"])).stdout, /A4000/);
  assert.match((await run(["gpus", "--min-vram", "500"])).stdout, /No GPU matches/);
});

test("quote: picks the listing and sends whole minutes", async () => {
  const q = await run(["quote", "4090", "--hours", "2"]);
  assert.equal(q.stdout.trim(), "RTX 4090 24GB for 2 h: 180 CC ($1.80)");
  const sent = JSON.parse(seen.findLast((s) => s.path === "/v1/quote")!.body);
  assert.deepEqual(sent, { listingId: LISTINGS[0].listingId, minutes: 120 });
});

test("models", async () => {
  assert.match((await run(["models"])).stdout, /acme\/small\s+\$1\.00\s+\$3\.00\s+8,000/);
});

test("usage errors exit 2 and say what to do", async () => {
  const bad = await run(["frobnicate"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Unknown command "frobnicate"/);
  assert.equal((await run(["gpus", "--nope"])).code, 2);
  const noWallet = await run(["balance"]);
  assert.equal(noWallet.code, 2);
  assert.match(noWallet.stderr, /unitary wallet new/);
  assert.match((await run(["rent"])).stderr, /Which GPU\?/);
  assert.match((await run(["rent", "4090", "--template", "jupyter", "--image", "x/y"])).stderr, /leave --image and --port out/);
  assert.match((await run(["status", "abc"])).stderr, /job number/);
});

test("an unreachable API is reported plainly", async () => {
  const r = await run(["gpus"], { UNITARY_API: "http://127.0.0.1:1" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not reach http:\/\/127\.0\.0\.1:1/);
});

test("wallet new: saved for the owner only, never printed, not overwritten", async () => {
  const made = await run(["wallet", "new", "--json"]);
  assert.equal(made.code, 0);
  const { address, file } = JSON.parse(made.stdout);
  assert.match(address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const key = JSON.parse(readFileSync(file, "utf8")).privateKey as string;
  assert.match(key, /^0x[0-9a-f]{64}$/);
  assert.ok(!made.stdout.includes(key) && !made.stderr.includes(key));
  const shown = await run(["wallet", "show"]);
  assert.ok(shown.stdout.startsWith(address) && !shown.stdout.includes(key));
  const again = await run(["wallet", "new"]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /already saved/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).privateKey, key);
});

test("wallet import reads the key from a pipe, and UNITARY_PRIVATE_KEY wins over the file", async () => {
  const home2 = mkdtempSync(join(tmpdir(), "unitary-cli-"));
  const key = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public Hardhat dev key #0
  const r = await new Promise<{ code: number; stdout: string }>((resolve) => {
    const child = execFile(process.execPath, [CLI, "wallet", "import"], { env: { ...process.env, UNITARY_HOME: home2, UNITARY_PRIVATE_KEY: "" } }, (err, stdout) => resolve({ code: err ? 1 : 0, stdout }));
    child.stdin!.end(key + "\n");
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266/);
  const env = await run(["wallet", "show"], { UNITARY_HOME: home2, UNITARY_PRIVATE_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" });
  assert.match(env.stdout, /0x70997970C51812dc3A010C7d01b50e0d17dc79C8\nKey from: UNITARY_PRIVATE_KEY/);
});
