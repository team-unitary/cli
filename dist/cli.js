#!/usr/bin/env node

// src/cli.ts
import { spawn } from "node:child_process";
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

// node_modules/@unitary/sdk/dist/index.js
import { createPublicClient, http, parseAbi, parseEventLogs } from "viem";
var ESCROW_ABI = parseAbi([
  "function openJob(bytes32 listingId, uint64 maxMinutes, bytes32 specRef) returns (uint256)",
  "function topUp(uint256 jobId, uint64 mins)",
  "function requestClose(uint256 jobId)",
  "function forceClose(uint256 jobId)",
  "event JobOpened(uint256 indexed jobId, address indexed user, bytes32 indexed listingId, bytes32 specRef, uint256 nodeId, uint256 ratePerMinute, uint64 maxMinutes, uint256 bonusLocked, uint256 ccLocked)"
]);
var ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)"
]);
var VAULT_ABI = parseAbi(["function buyWithUSDG(uint256 usdgAmount)"]);
var UnitaryError = class extends Error {
  status;
  constructor(status2, message) {
    super(message);
    this.status = status2;
  }
};
var Unitary = class {
  api;
  wallet;
  pub;
  token;
  config;
  constructor(opts) {
    if (!opts.wallet.account)
      throw new Error("wallet client needs an account");
    this.api = opts.api.replace(/\/$/, "");
    this.wallet = opts.wallet;
    this.pub = opts.publicClient;
    this.token = opts.token;
  }
  get address() {
    return this.wallet.account.address;
  }
  async req(path, init = {}) {
    const res = await fetch(this.api + path, {
      method: init.method ?? (init.body !== void 0 ? "POST" : "GET"),
      headers: {
        ...init.body !== void 0 ? { "content-type": "application/json" } : {},
        ...init.auth !== false && this.token ? { authorization: `Bearer ${this.token}` } : {}
      },
      body: init.body !== void 0 ? JSON.stringify(init.body) : void 0
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new UnitaryError(res.status, (typeof data.error === "object" ? data.error?.message : data.error) ?? res.statusText);
    return data;
  }
  async chain() {
    if (!this.config)
      this.config = await this.req("/v1/config", { auth: false });
    if (!this.pub)
      this.pub = createPublicClient({ chain: this.wallet.chain, transport: http(this.wallet.chain?.rpcUrls.default.http[0]) });
    return { pub: this.pub, c: this.config.contracts };
  }
  async tx(address, abi, functionName, args) {
    const { pub } = await this.chain();
    const hash = await this.wallet.writeContract({ address, abi, functionName, args, account: this.wallet.account, chain: this.wallet.chain });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success")
      throw new UnitaryError(0, `${functionName} reverted (${hash})`);
    return receipt;
  }
  // ---------------------------------------------------------------- auth
  /** Sign-in with the wallet (one signature, no gas). Returns a session token valid for 7 days. */
  async signIn() {
    const n = await this.req("/v1/auth/nonce", { body: { address: this.address }, auth: false });
    const signature = await this.wallet.signMessage({ account: this.wallet.account, message: n.message });
    const v = await this.req("/v1/auth/verify", { body: { nonce: n.nonce, signature }, auth: false });
    this.token = v.token;
    return v.token;
  }
  // ---------------------------------------------------------------- read
  listings() {
    return this.req("/v1/listings", { auth: false });
  }
  /** One-click templates a rental can start from: pass an id as `template` to rent(). */
  templates() {
    return this.req("/v1/templates", { auth: false });
  }
  quote(listingId, minutes) {
    return this.req("/v1/quote", { body: { listingId, minutes, wallet: this.address }, auth: false });
  }
  me() {
    return this.req("/v1/me");
  }
  jobs() {
    return this.req("/v1/jobs");
  }
  job(jobId2) {
    return this.req(`/v1/jobs/${jobId2}`);
  }
  access(jobId2) {
    return this.req(`/v1/jobs/${jobId2}/access`);
  }
  keys() {
    return this.req("/v1/keys");
  }
  // ---------------------------------------------------------------- write
  /** Buy credits with USDG (6 decimals). 1 CC = $0.01. */
  async buyCredits(usdgAmount) {
    const { c, pub } = await this.chain();
    const allowance = await pub.readContract({ address: c.USDG, abi: ERC20_ABI, functionName: "allowance", args: [this.address, c.CreditVault] });
    if (allowance < usdgAmount)
      await this.tx(c.USDG, ERC20_ABI, "approve", [c.CreditVault, usdgAmount]);
    return this.tx(c.CreditVault, VAULT_ABI, "buyWithUSDG", [usdgAmount]);
  }
  /** Send CC to any wallet. Whoever holds the wallet can rent with them. */
  async sendCredits(to, amount) {
    const { c } = await this.chain();
    return this.tx(c.ComputeCredit, ERC20_ABI, "transfer", [to, amount]);
  }
  /** Connect an LLM API key: used only inside your own jobs; first valid key earns bonus GPU credits. */
  connectKey(provider, key) {
    return this.req("/v1/keys", { body: { provider, key } });
  }
  /** Register the job spec, lock credits in escrow and wait for the job id. Bonus credits are spent first. */
  async rent(o) {
    const { c, pub } = await this.chain();
    const spec = await this.req("/v1/specs", {
      body: {
        kind: o.kind ?? "gpu",
        listingId: o.listingId,
        image: o.image,
        template: o.template,
        templateParams: o.templateParams,
        env: o.env,
        byokKeyId: o.byokKeyId,
        sshPublicKey: o.sshPublicKey,
        ports: o.ports,
        autoRenew: o.autoRenew
      }
    });
    const q = await this.quote(o.listingId, o.minutes);
    const needCC = BigInt(Math.ceil(Number(q.fromCredits) * 1e6)) * 10n ** 12n;
    const allowance = await pub.readContract({ address: c.ComputeCredit, abi: ERC20_ABI, functionName: "allowance", args: [this.address, c.JobEscrow] });
    if (allowance < needCC)
      await this.tx(c.ComputeCredit, ERC20_ABI, "approve", [c.JobEscrow, needCC * 10n]);
    const receipt = await this.tx(c.JobEscrow, ESCROW_ABI, "openJob", [o.listingId, BigInt(o.minutes), spec.specRef]);
    const [ev] = parseEventLogs({ abi: ESCROW_ABI, logs: receipt.logs, eventName: "JobOpened" });
    return { jobId: ev.args.jobId.toString(), txHash: receipt.transactionHash };
  }
  async waitUntilRunning(jobId2, timeoutMs = 15 * 6e4) {
    const end = Date.now() + timeoutMs;
    for (; ; ) {
      const j = await this.job(jobId2).catch((e) => e instanceof UnitaryError && e.status === 404 ? void 0 : Promise.reject(e));
      if (j?.status === "running")
        return this.access(jobId2);
      if (j && ["cancelled", "failed", "closed"].includes(j.status))
        throw new UnitaryError(409, `job ${jobId2} is ${j.status}${j.lastError ? `: ${j.lastError}` : ""}`);
      if (Date.now() > end)
        throw new UnitaryError(408, `job ${jobId2} did not start in time`);
      await new Promise((r) => setTimeout(r, 3e3));
    }
  }
  // ---------------------------------------------------------------- AI models
  /** LLM inference paid with credits. Lock a budget once, then call any listed model until it is used up or you stop it. */
  ai = {
    /** Models on offer and their price in CC per 1M tokens. */
    models: async () => (await this.req("/v1/ai/models", { auth: false })).data,
    /** Your open budgets, recent usage and API keys. */
    account: () => this.req("/v1/ai/account"),
    /**
     * Lock `cc` credits (whole CC, up to 43,200) as an AI budget. One transaction; bonus credits are used first.
     * Resolves once the budget is ready to use. Close it with stop(jobId) to get the unused credits back.
     */
    lock: async (cc2, opts = {}) => {
      const { listingId } = await this.ai.account();
      const r = await this.rent({ listingId, minutes: cc2, kind: "ai", autoRenew: opts.autoRenew });
      await this.waitUntilRunning(r.jobId, 5 * 6e4);
      return r;
    },
    /** Add `cc` credits to an open budget from your wallet. */
    topUp: (jobId2, cc2) => this.topUp(jobId2, cc2),
    /** Create an API key (shown once) for OpenAI-compatible clients: baseURL `${api}/v1/ai`. */
    createKey: (label) => this.req("/v1/ai/keys", { body: { label } }),
    deleteKey: (id) => this.req(`/v1/ai/keys/${id}`, { method: "DELETE" }),
    /** One chat completion (not streamed), charged to your open budget. For streaming, use an OpenAI client with an API key. */
    chat: (body) => this.req("/v1/ai/chat/completions", { body: { ...body, stream: false } })
  };
  stop(jobId2) {
    return this.req(`/v1/jobs/${jobId2}/stop`, { method: "POST", body: {} });
  }
  setAutoRenew(jobId2, enabled) {
    return this.req(`/v1/jobs/${jobId2}/auto-renew`, { body: { enabled } });
  }
  /** Add minutes to a running job from your own wallet. */
  async topUp(jobId2, minutes) {
    const { c } = await this.chain();
    return this.tx(c.JobEscrow, ESCROW_ABI, "topUp", [BigInt(jobId2), BigInt(minutes)]);
  }
  /**
   * Trustless exit: if the platform is unresponsive, request close onchain and, after the timeout
   * (30 min), force-close yourself. Unused credits come back to your wallet either way.
   */
  async requestCloseOnchain(jobId2) {
    const { c } = await this.chain();
    return this.tx(c.JobEscrow, ESCROW_ABI, "requestClose", [BigInt(jobId2)]);
  }
  async forceCloseOnchain(jobId2) {
    const { c } = await this.chain();
    return this.tx(c.JobEscrow, ESCROW_ABI, "forceClose", [BigInt(jobId2)]);
  }
};

// src/cli.ts
import { erc20Abi, formatEther, formatUnits, isAddress, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount as privateKeyToAccount2 } from "viem/accounts";

// src/client.ts
import { createPublicClient as createPublicClient2, createWalletClient, defineChain, http as http2 } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// src/select.ts
var USD_PER_CC = 0.01;
var UsageError = class extends Error {
};
var usdPerHour = (l) => Number(l.ccPerHour) * USD_PER_CC;
var words = (s) => s.toLowerCase().split(/[\s,]+/).filter(Boolean);
function filterListings(listings2, f = {}) {
  const need2 = words(f.search ?? "");
  return listings2.filter((l) => f.includeBusy || l.available).filter((l) => need2.every((w) => l.gpu.toLowerCase().includes(w))).filter((l) => f.minVramGb === void 0 || (l.vramGb ?? 0) >= f.minVramGb).filter((l) => f.maxUsdPerHour === void 0 || usdPerHour(l) <= f.maxUsdPerHour).filter((l) => !f.source || l.source === f.source).sort((a, b) => Number(a.ccPerMinute) - Number(b.ccPerMinute));
}
function templateFits(t, l) {
  if ((l.vramGb ?? 0) < t.minVramGb) return false;
  if (!t.sources.includes(l.source)) return false;
  if (t.excludeGpu && new RegExp(t.excludeGpu, "i").test(l.gpu)) return false;
  return true;
}
function pickListing(listings2, query, f = {}, template) {
  if (query && /^0x[0-9a-fA-F]{64}$/.test(query)) {
    const exact = listings2.find((l) => l.listingId.toLowerCase() === query.toLowerCase());
    if (!exact) throw new UsageError(`No listing with id ${query}. Run "unitary gpus" to see what is on offer.`);
    return exact;
  }
  let pool = filterListings(listings2, { ...f, search: query ?? f.search });
  if (template) pool = pool.filter((l) => templateFits(template, l));
  if (!pool.length) {
    const what = [query ? `"${query}"` : "your filters", template ? `the ${template.id} template` : ""].filter(Boolean).join(" and ");
    throw new UsageError(`No free GPU matches ${what}. Run "unitary gpus" to see what is on offer.`);
  }
  return pool[0];
}
function parseDuration(o, fallbackMinutes = 60) {
  const given = [o.minutes, o.hours, o.days].filter((v) => v !== void 0).length;
  if (given > 1) throw new UsageError("Give only one of --minutes, --hours or --days.");
  const n = (v, flag) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x <= 0) throw new UsageError(`${flag} must be a number above zero.`);
    return x;
  };
  let minutes = fallbackMinutes;
  if (o.minutes !== void 0) minutes = n(o.minutes, "--minutes");
  if (o.hours !== void 0) minutes = n(o.hours, "--hours") * 60;
  if (o.days !== void 0) minutes = n(o.days, "--days") * 1440;
  minutes = Math.ceil(minutes);
  if (minutes < 1) throw new UsageError("The rental must be at least 1 minute.");
  return minutes;
}
function parseEnv(pairs = []) {
  if (!pairs.length) return void 0;
  const env = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    if (i < 1) throw new UsageError(`--env takes KEY=VALUE, got "${p}".`);
    const k = p.slice(0, i);
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k)) throw new UsageError(`Env name "${k}" must be capitals, digits and underscores.`);
    env[k] = p.slice(i + 1);
  }
  return env;
}
function parsePorts(ports = []) {
  if (!ports.length) return void 0;
  return ports.map((p) => {
    const v = /^\d{2,5}$/.test(p) ? `${p}/http` : p;
    if (!/^\d{2,5}\/(tcp|http)$/.test(v)) throw new UsageError(`--port takes 8080, 8080/http or 22/tcp, got "${p}".`);
    return v;
  });
}
function sshArgs(line) {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== "ssh" || parts.length < 2) throw new UsageError(`Not an ssh command: ${line}`);
  for (const p of parts.slice(1)) if (!/^[\w.@:\-/[\]]+$/.test(p)) throw new UsageError(`Unexpected character in the ssh command: ${p}`);
  return parts.slice(1);
}

// src/store.ts
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var home = () => process.env.UNITARY_HOME || join(homedir(), ".unitary");
var walletPath = () => join(home(), "wallet.json");
var sessionPath = () => join(home(), "session.json");
function writePrivate(path, data) {
  mkdirSync(home(), { recursive: true, mode: 448 });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 384 });
  chmodSync(path, 384);
}
function isPrivateKey(v) {
  return /^0x[0-9a-fA-F]{64}$/.test(v);
}
function normalizeKey(raw) {
  const v = raw.trim();
  const key = v.startsWith("0x") ? v : `0x${v}`;
  if (!isPrivateKey(key)) throw new UsageError("That is not a private key: expected 64 hex characters.");
  return key;
}
function loadKey() {
  const env = process.env.UNITARY_PRIVATE_KEY;
  if (env) return { key: normalizeKey(env), from: "env" };
  if (!existsSync(walletPath())) return void 0;
  const saved = JSON.parse(readFileSync(walletPath(), "utf8"));
  if (!saved.privateKey) return void 0;
  return { key: normalizeKey(saved.privateKey), from: "file" };
}
function saveKey(key, opts = {}) {
  if (existsSync(walletPath()) && !opts.force) {
    throw new UsageError(`A wallet is already saved at ${walletPath()}. Back it up, then pass --force to replace it.`);
  }
  writePrivate(walletPath(), { privateKey: key });
  clearSession();
}
function loadSession(api, address) {
  if (!existsSync(sessionPath())) return void 0;
  try {
    const s = JSON.parse(readFileSync(sessionPath(), "utf8"));
    const fresh = Date.now() - s.at < 6 * 24 * 36e5;
    return s.api === api && s.address.toLowerCase() === address.toLowerCase() && fresh ? s.token : void 0;
  } catch {
    return void 0;
  }
}
function saveSession(s) {
  writePrivate(sessionPath(), s);
}
function clearSession() {
  rmSync(sessionPath(), { force: true });
}

// src/client.ts
var DEFAULT_API = "https://api.unitary.cloud";
function apiBase(flag) {
  const url = (flag || process.env.UNITARY_API || DEFAULT_API).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(url)) throw new UsageError(`The API address must start with http:// or https://, got "${url}".`);
  return url;
}
async function publicApi(api, path, body) {
  let res;
  try {
    res = await fetch(api + path, {
      method: body === void 0 ? "GET" : "POST",
      headers: body === void 0 ? {} : { "content-type": "application/json" },
      body: body === void 0 ? void 0 : JSON.stringify(body)
    });
  } catch (e) {
    throw new UnitaryError(0, `Could not reach ${api}: ${e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new UnitaryError(res.status, (typeof data.error === "object" ? data.error?.message : data.error) ?? res.statusText);
  return data;
}
async function connect(api) {
  const k = loadKey();
  if (!k) {
    throw new UsageError(
      `No wallet yet. Run "unitary wallet new" to create one (saved at ${walletPath()}), or set UNITARY_PRIVATE_KEY.`
    );
  }
  const config = await publicApi(api, "/v1/config");
  const chain = defineChain({
    id: config.chain.id,
    name: config.chain.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.chain.rpcUrl] } }
  });
  const transport = http2(config.chain.rpcUrl, { retryCount: 6, retryDelay: 400 });
  const account = privateKeyToAccount(k.key);
  const wallet2 = createWalletClient({ account, chain, transport });
  const pub = createPublicClient2({ chain, transport });
  const token = loadSession(api, account.address);
  const unitary = new Unitary({ api, wallet: wallet2, publicClient: pub, token });
  if (!token) await signIn(unitary, api);
  return { unitary, pub, config, address: account.address, api };
}
async function signIn(unitary, api) {
  const token = await unitary.signIn();
  saveSession({ api, address: unitary.address, token, at: Date.now() });
}
async function authed(c, fn) {
  try {
    return await fn(c.unitary);
  } catch (e) {
    if (!(e instanceof UnitaryError) || e.status !== 401) throw e;
    clearSession();
    await signIn(c.unitary, c.api);
    return fn(c.unitary);
  }
}

// src/format.ts
function table(head, rows) {
  const cells = [head, ...rows.map((r) => r.map((c) => c === null || c === void 0 ? "-" : String(c)))];
  const width = head.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const line = (r) => r.map((c, i) => i === r.length - 1 ? c : c.padEnd(width[i])).join("  ").trimEnd();
  return [line(cells[0]), line(width.map((w) => "-".repeat(w))), ...cells.slice(1).map(line)].join("\n");
}
function cc(amount) {
  const n = Number(amount);
  return `${trim(n)} CC (${usd(n * USD_PER_CC)})`;
}
function usd(n) {
  return `$${n < 1 ? n.toFixed(n < 0.1 && n > 0 ? 3 : 2) : n.toFixed(2)}`;
}
function trim(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, "");
}
function duration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${trim(minutes / 60)} h`;
  return `${trim(minutes / 1440)} d`;
}

// src/cli.ts
var VERSION = true ? "0.1.1" : "dev";
var HELP = `unitary ${VERSION}: rent GPUs, host AI agents and use AI models on Unitary.
Paid in Compute Credits (CC) on Robinhood Chain. 1 CC is always $0.01.

Browse (no wallet needed)
  unitary gpus [search]            GPUs on offer, cheapest first
      --min-vram <GB>  --max-price <$/hour>  --source provider|community  --all
  unitary quote <gpu> [--hours N]  What a rental costs
  unitary templates                One-click setups: jupyter, comfyui, llm
  unitary models                   AI models and their price per 1M tokens

Wallet and credits
  unitary wallet new               Create a wallet on this computer
  unitary wallet import            Use an existing key (typed hidden, or piped in)
  unitary wallet show              Address and where the key is saved
  unitary balance                  Credits, bonus credits, ETH for gas, USDG
  unitary buy <usd>                Buy credits with USDG (1 USDG = 100 CC)
  unitary send <address> <cc>      Send credits to another wallet

Rent a GPU
  unitary rent <gpu> [--hours N]   Rent the cheapest free GPU that matches
      --minutes N | --hours N | --days N     time to prepay (default 1 hour)
      --template jupyter|comfyui|llm         one-click setup
      --model <id>  --hf-token <token>       for the llm template
      --image <docker image>  --port 8080/http  --env KEY=VALUE
      --ssh-key <file.pub>                   default: your ~/.ssh key
      --auto-renew                           top up from the wallet when time runs low
      --min-vram <GB>  --max-price <$/hour>  --source provider|community
      --no-wait                              return right after the payment
  unitary jobs                     Your rentals
  unitary status <job>             One rental in detail
  unitary access <job>             SSH command and links of a running rental
  unitary ssh <job>                Open an SSH session
  unitary topup <job> --hours N    Add time
  unitary renew <job> on|off       Turn auto-renew on or off
  unitary stop <job>               Stop and refund the unused minutes

Host an AI agent 24/7
  unitary agent deploy <image> [--gpu <search>] [--days N]
      --env KEY=VALUE  --port 8080/http  --llm-key <key id>  --no-auto-renew
  unitary keys                     Your connected LLM keys
  unitary keys add <provider>      Connect a key: openai, anthropic, openrouter, google, groq

AI models, paid with credits
  unitary ai lock <cc>             Lock a budget (unused credits come back on stop)
  unitary ai account               Budgets, usage and API keys
  unitary ai key [label]           New API key for OpenAI-compatible clients
  unitary ai chat <prompt> [--model <id>]

Everywhere
  --json     machine-readable output          --yes   skip the confirmation
  --api URL  another API (or UNITARY_API)     --help  --version

Docs: https://unitary.cloud/docs`;
var OPTIONS = {
  json: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  api: { type: "string" },
  all: { type: "boolean" },
  force: { type: "boolean" },
  "min-vram": { type: "string" },
  "max-price": { type: "string" },
  source: { type: "string" },
  minutes: { type: "string" },
  hours: { type: "string" },
  days: { type: "string" },
  template: { type: "string" },
  model: { type: "string" },
  "hf-token": { type: "string" },
  image: { type: "string" },
  port: { type: "string", multiple: true },
  env: { type: "string", multiple: true },
  "ssh-key": { type: "string" },
  "auto-renew": { type: "boolean" },
  "no-auto-renew": { type: "boolean" },
  "no-wait": { type: "boolean" },
  gpu: { type: "string" },
  "llm-key": { type: "string" }
};
var out = (s) => void process.stdout.write(s + "\n");
var note = (s) => void process.stderr.write(s + "\n");
var printJson = (v) => out(JSON.stringify(v, null, 2));
async function confirm(ctx, question) {
  if (ctx.flags.yes) return;
  if (!process.stdin.isTTY) throw new UsageError("This spends credits. Pass --yes to confirm when not running in a terminal.");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  if (a !== "y" && a !== "yes") throw new UsageError("Cancelled.");
}
async function readSecret(prompt) {
  if (!process.stdin.isTTY) {
    let s = "";
    for await (const chunk of process.stdin) s += chunk;
    return s.trim();
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let s = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const done = (fn) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (d) => {
      for (const ch of d) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(s.trim()));
        if (ch === "") return done(() => reject(new UsageError("Cancelled.")));
        if (ch === "\x7F" || ch === "\b") s = s.slice(0, -1);
        else s += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}
var num = (v, flag) => {
  if (v === void 0) return void 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a number.`);
  return n;
};
var source = (v) => {
  if (v === void 0) return void 0;
  if (v !== "provider" && v !== "community") throw new UsageError("--source is provider or community.");
  return v;
};
var filterOf = (f) => ({ minVramGb: num(f["min-vram"], "--min-vram"), maxUsdPerHour: num(f["max-price"], "--max-price"), source: source(f.source) });
var jobId = (v) => {
  if (!v || !/^\d+$/.test(v)) throw new UsageError('Give the job number, for example "unitary status 12". Run "unitary jobs" to list yours.');
  return v;
};
var need = (v, what) => {
  if (!v) throw new UsageError(what);
  return v;
};
var listings = (api) => publicApi(api, "/v1/listings");
var templates = (api) => publicApi(api, "/v1/templates");
var gpuRows = (ls) => table(
  ["GPU", "VRAM", "$/HOUR", "CC/HOUR", "SOURCE", "FREE"],
  ls.map((l) => [l.gpu, l.vramGb ? `${l.vramGb} GB` : null, usd(usdPerHour(l)), trim(Number(l.ccPerHour)), l.source, l.available ? "yes" : "busy"])
);
async function gpus(ctx) {
  const ls = filterListings(await listings(ctx.api), { ...filterOf(ctx.flags), search: ctx.args.join(" "), includeBusy: ctx.flags.all });
  if (ctx.flags.json) return printJson(ls);
  if (!ls.length) return out("No GPU matches. Try fewer filters, or --all to include busy machines.");
  out(gpuRows(ls));
  out(`
Rent one: unitary rent "${ls[0].gpu}" --hours 1`);
}
async function quote(ctx) {
  const query = need(ctx.args.join(" "), "Which GPU? For example: unitary quote 4090 --hours 2");
  const all = await listings(ctx.api);
  const free = filterListings(all, { ...filterOf(ctx.flags), search: query }).length > 0;
  const l = pickListing(all, query, { ...filterOf(ctx.flags), includeBusy: !free });
  const minutes = parseDuration(ctx.flags);
  const q = await publicApi(ctx.api, "/v1/quote", { listingId: l.listingId, minutes });
  if (ctx.flags.json) return printJson({ gpu: l.gpu, listingId: l.listingId, minutes, cc: q.cost, usd: Number(q.cost) * USD_PER_CC });
  out(`${l.gpu} for ${duration(minutes)}: ${cc(q.cost)}`);
}
async function showTemplates(ctx) {
  const ts = await templates(ctx.api);
  if (ctx.flags.json) return printJson(ts);
  out(
    table(
      ["TEMPLATE", "MIN VRAM", "SSH", "MODELS"],
      ts.map((t) => [t.id, t.minVramGb ? `${t.minVramGb} GB` : "any", t.ssh ? "yes" : "no", t.models ? t.models.map((m) => m.id).join(", ") : null])
    )
  );
  out("\nUse one: unitary rent 4090 --hours 1 --template jupyter");
}
async function models(ctx) {
  const ms = (await publicApi(ctx.api, "/v1/ai/models")).data;
  if (ctx.flags.json) return printJson(ms);
  if (!ms.length) return out("AI models are not on offer right now.");
  out(
    table(
      ["MODEL", "INPUT $/1M", "OUTPUT $/1M", "CONTEXT"],
      ms.map((m) => [m.id, usd(m.cc_per_million_input_tokens * USD_PER_CC), usd(m.cc_per_million_output_tokens * USD_PER_CC), m.context_window.toLocaleString("en-US")])
    )
  );
}
async function wallet(ctx) {
  const sub = ctx.args[0] ?? "show";
  if (sub === "new") {
    const key = generatePrivateKey();
    saveKey(key, { force: ctx.flags.force });
    const address = privateKeyToAccount2(key).address;
    if (ctx.flags.json) return printJson({ address, file: walletPath() });
    out(`New wallet: ${address}`);
    out(`Key saved at ${walletPath()} (only you can read it). Back this file up: it is the only copy.`);
    out("Next: send it a little ETH for gas and some USDG on Robinhood Chain, then run: unitary buy 10");
    return;
  }
  if (sub === "import") {
    const key = normalizeKey(await readSecret("Private key (hidden): "));
    saveKey(key, { force: ctx.flags.force });
    const address = privateKeyToAccount2(key).address;
    if (ctx.flags.json) return printJson({ address, file: walletPath() });
    return out(`Wallet ${address} saved at ${walletPath()}.`);
  }
  if (sub === "show") {
    const k = loadKey();
    if (!k) throw new UsageError('No wallet yet. Run "unitary wallet new".');
    const address = privateKeyToAccount2(k.key).address;
    const from = k.from === "env" ? "UNITARY_PRIVATE_KEY" : walletPath();
    if (ctx.flags.json) return printJson({ address, from });
    return out(`${address}
Key from: ${from}`);
  }
  throw new UsageError("unitary wallet new | import | show");
}
async function balance(ctx) {
  const c = await connect(ctx.api);
  const [me, eth, usdg] = await Promise.all([
    authed(c, (u) => u.me()),
    c.pub.getBalance({ address: c.address }),
    c.pub.readContract({ address: c.config.contracts.USDG, abi: erc20Abi, functionName: "balanceOf", args: [c.address] })
  ]);
  const data = { address: c.address, network: c.config.chain.name, credits: me.credits, bonusCredits: me.bonusAvailable, bonusLocked: me.bonusLocked, eth: formatEther(eth), usdg: formatUnits(usdg, 6) };
  if (ctx.flags.json) return printJson(data);
  out(`${c.address} on ${c.config.chain.name}`);
  out(table(["", "BALANCE"], [["Credits", cc(me.credits)], ["Bonus credits", cc(me.bonusAvailable)], ["USDG", trim(Number(data.usdg))], ["ETH (gas)", Number(data.eth).toFixed(6)]]));
  if (eth === 0n) out("\nThis wallet has no ETH: it needs a little on Robinhood Chain to pay gas.");
}
async function buy(ctx) {
  const amount = need(ctx.args[0], "How many dollars of credits? For example: unitary buy 10");
  if (!/^\d+(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0) throw new UsageError("The amount is in USDG, for example 10 or 2.5.");
  const c = await connect(ctx.api);
  await confirm(ctx, `Buy ${trim(Number(amount) * 100)} CC for ${amount} USDG from ${c.address}?`);
  note("Sending the transaction...");
  const r = await c.unitary.buyCredits(parseUnits(amount, 6));
  if (ctx.flags.json) return printJson({ usdg: amount, cc: Number(amount) * 100, txHash: r.transactionHash });
  out(`Bought ${trim(Number(amount) * 100)} CC. Tx: ${r.transactionHash}`);
}
async function send(ctx) {
  const to = need(ctx.args[0], "unitary send <address> <cc>");
  const amount = need(ctx.args[1], "unitary send <address> <cc>");
  if (!isAddress(to)) throw new UsageError(`${to} is not a wallet address.`);
  if (!/^\d+(\.\d{1,18})?$/.test(amount) || Number(amount) <= 0) throw new UsageError("The amount is in CC, for example 250.");
  const c = await connect(ctx.api);
  await confirm(ctx, `Send ${cc(amount)} to ${to}? This cannot be undone.`);
  note("Sending the transaction...");
  const r = await c.unitary.sendCredits(to, parseUnits(amount, 18));
  if (ctx.flags.json) return printJson({ to, cc: amount, txHash: r.transactionHash });
  out(`Sent ${cc(amount)} to ${to}. Tx: ${r.transactionHash}`);
}
function sshPublicKey(flag) {
  const candidates = flag ? [flag] : ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].map((f) => join2(homedir2(), ".ssh", f));
  for (const path of candidates) {
    if (!existsSync2(path)) continue;
    const key = readFileSync2(path, "utf8").trim();
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) /.test(key)) {
      if (flag) throw new UsageError(`${path} is not a public key the machines accept (ed25519, rsa or ecdsa-p256). Point --ssh-key at the .pub file.`);
      continue;
    }
    return key;
  }
  if (flag) throw new UsageError(`No file at ${flag}.`);
  return void 0;
}
function printAccess(a) {
  if (a.ssh) out(`SSH:  ${a.ssh}`);
  for (const [name, url] of Object.entries(a.urls ?? {})) out(`${name}: ${url}`);
  const t = a.template;
  if (t?.id === "jupyter" && t.url) out(`Jupyter: ${t.url}`);
  if (t?.id === "comfyui") {
    if (t.url) out(`ComfyUI: ${t.url}`);
    if (t.jupyterUrl) out(`Jupyter: ${t.jupyterUrl}`);
  }
  if (t?.id === "llm") {
    if (t.baseUrl) out(`LLM API: ${t.baseUrl}`);
    if (t.model) out(`Model:   ${t.model}`);
    if (t.apiKey) out(`API key: ${t.apiKey}`);
  }
  if (a.note) out(a.note);
}
async function start(ctx, s) {
  const { c, listing, minutes } = s;
  const q = await authed(c, (u) => u.quote(listing.listingId, minutes));
  const me = await authed(c, (u) => u.me());
  if (Number(me.credits) < Number(q.fromCredits)) {
    throw new UsageError(`This costs ${cc(q.cost)} and the wallet holds ${cc(me.credits)}. Buy more with: unitary buy <usd>`);
  }
  const bonus = Number(q.fromBonus) > 0 ? ` (${trim(Number(q.fromBonus))} CC of it from bonus credits)` : "";
  await confirm(ctx, `${s.label} on ${listing.gpu} for ${duration(minutes)}: ${cc(q.cost)}${bonus}. Unused minutes are refunded. Go ahead?`);
  note("Locking the credits onchain...");
  const r = await authed(c, (u) => u.rent(s.spec));
  if (ctx.flags["no-wait"]) {
    if (ctx.flags.json) return printJson({ ...r, gpu: listing.gpu, minutes, cost: q.cost });
    return out(`Job ${r.jobId} is paid for and starting. Check it with: unitary status ${r.jobId}`);
  }
  note(`Job ${r.jobId} is paid for. Waiting for the machine (if it never starts you are refunded in full)...`);
  const access2 = await authed(c, (u) => u.waitUntilRunning(r.jobId));
  if (ctx.flags.json) return printJson({ ...r, gpu: listing.gpu, minutes, cost: q.cost, access: access2 });
  out(`Job ${r.jobId} is running on ${listing.gpu}.`);
  printAccess(access2);
  out(`
Stop it and get the unused minutes back: unitary stop ${r.jobId}`);
}
async function rent(ctx) {
  const f = ctx.flags;
  const query = ctx.args.join(" ") || f.gpu;
  if (!query && f["min-vram"] === void 0 && f["max-price"] === void 0) {
    throw new UsageError('Which GPU? For example: unitary rent 4090 --hours 2. Run "unitary gpus" to see what is on offer.');
  }
  if (f.template && (f.image || f.port?.length)) throw new UsageError("A template sets the image and ports itself: leave --image and --port out.");
  if ((f.model || f["hf-token"]) && f.template !== "llm") throw new UsageError("--model and --hf-token go with --template llm.");
  const minutes = parseDuration(f);
  const [ls, ts] = await Promise.all([listings(ctx.api), f.template ? templates(ctx.api) : Promise.resolve([])]);
  const tpl = f.template ? ts.find((t) => t.id === f.template) : void 0;
  if (f.template && !tpl) throw new UsageError(`No template "${f.template}". Run "unitary templates".`);
  const listing = pickListing(ls, query, filterOf(f), tpl);
  const wantsSsh = !tpl || tpl.ssh;
  const key = wantsSsh ? sshPublicKey(f["ssh-key"]) : void 0;
  if (wantsSsh && !key) note("No SSH key found in ~/.ssh, so SSH login will not work. Create one with ssh-keygen, or pass --ssh-key.");
  const c = await connect(ctx.api);
  await start(ctx, {
    c,
    listing,
    minutes,
    label: tpl ? `Rent with the ${tpl.id} template` : "Rent",
    spec: {
      listingId: listing.listingId,
      minutes,
      kind: "gpu",
      image: f.image,
      template: tpl?.id,
      templateParams: f.model || f["hf-token"] ? { model: f.model, hfToken: f["hf-token"] } : void 0,
      env: parseEnv(f.env),
      ports: parsePorts(f.port),
      sshPublicKey: key,
      autoRenew: f["auto-renew"]
    }
  });
}
async function agent(ctx) {
  if (ctx.args[0] !== "deploy") throw new UsageError("unitary agent deploy <image> [--gpu <search>] [--days N]");
  const f = ctx.flags;
  const image = need(ctx.args[1], "Which image? For example: unitary agent deploy ghcr.io/you/your-agent:latest");
  if (!/^[\w./:@-]{3,300}$/.test(image)) throw new UsageError(`"${image}" is not a container image name.`);
  const minutes = parseDuration(f, 1440);
  const listing = pickListing(await listings(ctx.api), f.gpu, filterOf(f));
  const c = await connect(ctx.api);
  await start(ctx, {
    c,
    listing,
    minutes,
    label: `Host ${image}`,
    spec: {
      listingId: listing.listingId,
      minutes,
      kind: "agent",
      image,
      env: parseEnv(f.env),
      ports: parsePorts(f.port),
      byokKeyId: f["llm-key"],
      sshPublicKey: sshPublicKey(f["ssh-key"]),
      autoRenew: !f["no-auto-renew"]
    }
  });
}
var jobLine = (j) => [j.jobId, j.status, j.kind, j.gpu, `${j.usedMinutes}/${j.maxMinutes} min`, trim(Number(j.ccPerHour)), j.autoRenew ? "on" : "off"];
async function jobs(ctx) {
  const c = await connect(ctx.api);
  const js = await authed(c, (u) => u.jobs());
  if (ctx.flags.json) return printJson(js);
  if (!js.length) return out("No rentals yet. Start one with: unitary rent 4090 --hours 1");
  out(table(["JOB", "STATUS", "KIND", "GPU", "USED", "CC/HOUR", "AUTO-RENEW"], js.map(jobLine)));
}
async function status(ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  const j = await authed(c, (u) => u.job(id));
  if (ctx.flags.json) return printJson(j);
  const left = Math.max(0, j.maxMinutes - j.usedMinutes);
  out(`Job ${j.jobId}: ${j.status}${j.gpu ? ` on ${j.gpu}` : ""} (${j.kind})`);
  out(`Used ${j.usedMinutes} of ${j.maxMinutes} prepaid minutes${j.status === "running" ? `, ${duration(left)} left` : ""}. Auto-renew is ${j.autoRenew ? "on" : "off"}.`);
  out(`Price: ${cc(j.ccPerHour)} per hour.`);
  if (j.lastError) out(`Last error: ${j.lastError}`);
  if (j.closedTx) out(`Closed. Spent ${cc(j.ccBurned ?? "0")}, refunded ${cc(j.ccRefunded ?? "0")}. Receipt tx: ${j.closedTx}`);
}
async function access(ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  const a = await authed(c, (u) => u.access(id));
  if (ctx.flags.json) return printJson(a);
  printAccess(a);
}
async function ssh(ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  const a = await authed(c, (u) => u.access(id));
  if (!a.ssh) throw new UsageError(`Job ${id} has no SSH access. See its links with: unitary access ${id}`);
  const child = spawn("ssh", sshArgs(a.ssh), { stdio: "inherit" });
  await new Promise((resolve, reject) => {
    child.on("error", (e) => reject(new UsageError(`Could not start ssh: ${e.message}`)));
    child.on("exit", (code) => {
      process.exitCode = code ?? 0;
      resolve();
    });
  });
}
async function topup(ctx) {
  const id = jobId(ctx.args[0]);
  const minutes = parseDuration(ctx.flags);
  const c = await connect(ctx.api);
  const j = await authed(c, (u) => u.job(id));
  const cost = Number(j.ccPerHour) / 60 * minutes;
  await confirm(ctx, `Add ${duration(minutes)} to job ${id} for about ${cc(cost)}?`);
  note("Sending the transaction...");
  const r = await c.unitary.topUp(id, minutes);
  if (ctx.flags.json) return printJson({ jobId: id, minutes, txHash: r.transactionHash });
  out(`Added ${duration(minutes)} to job ${id}. Tx: ${r.transactionHash}`);
}
async function renew(ctx) {
  const id = jobId(ctx.args[0]);
  const v = ctx.args[1];
  if (v !== "on" && v !== "off") throw new UsageError("unitary renew <job> on|off");
  const c = await connect(ctx.api);
  await authed(c, (u) => u.setAutoRenew(id, v === "on"));
  if (ctx.flags.json) return printJson({ jobId: id, autoRenew: v === "on" });
  out(`Auto-renew is ${v} for job ${id}.`);
}
async function stop(ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  await authed(c, (u) => u.stop(id));
  if (ctx.flags.json) return printJson({ jobId: id, stopping: true });
  out(`Job ${id} is stopping. Unused minutes go back to your wallet; see the receipt with: unitary status ${id}`);
}
var LLM_PROVIDERS = ["openai", "anthropic", "openrouter", "google", "groq"];
async function keys(ctx) {
  const c = await connect(ctx.api);
  if (ctx.args[0] === "add") {
    const provider = ctx.args[1];
    if (!LLM_PROVIDERS.includes(provider)) throw new UsageError(`unitary keys add <provider>, one of: ${LLM_PROVIDERS.join(", ")}`);
    const key = await readSecret(`${provider} API key (hidden): `);
    if (key.length < 16) throw new UsageError("That does not look like an API key.");
    const r = await authed(c, (u) => u.connectKey(provider, key));
    if (ctx.flags.json) return printJson(r);
    return out(`Connected. Key id ${r.id} (${r.status}). Give it to an agent with: unitary agent deploy <image> --llm-key ${r.id}`);
  }
  if (ctx.args[0]) throw new UsageError("unitary keys | unitary keys add <provider>");
  const ks = await authed(c, (u) => u.keys());
  if (ctx.flags.json) return printJson(ks);
  if (!ks.length) return out("No LLM keys connected. Add one with: unitary keys add openai");
  out(table(["KEY ID", "PROVIDER", "ENDS IN", "STATUS"], ks.map((k) => [k.id, k.provider, k.last4, k.status])));
}
async function ai(ctx) {
  const sub = ctx.args[0];
  if (sub === "models") return models(ctx);
  const c = await connect(ctx.api);
  if (sub === "lock") {
    const amount = Number(need(ctx.args[1], "How many credits? For example: unitary ai lock 500"));
    if (!Number.isInteger(amount) || amount < 1 || amount > 43200) throw new UsageError("The budget is a whole number of CC, from 1 to 43200.");
    await confirm(ctx, `Lock ${cc(amount)} as an AI budget? What you do not use comes back when you stop it.`);
    note("Locking the credits onchain...");
    const r = await authed(c, (u) => u.ai.lock(amount, { autoRenew: ctx.flags["auto-renew"] }));
    if (ctx.flags.json) return printJson(r);
    return out(`Budget ${r.jobId} is ready with ${cc(amount)}. Close it with: unitary stop ${r.jobId}`);
  }
  if (sub === "account") {
    const a = await authed(c, (u) => u.ai.account());
    if (ctx.flags.json) return printJson(a);
    if (!a.enabled) return out("AI models are not on offer right now.");
    out(a.budgets.length ? table(["BUDGET", "LOCKED", "SPENT", "LEFT"], a.budgets.map((b) => [b.jobId, trim(Number(b.budget)), trim(Number(b.spent)), trim(Number(b.remaining))])) : "No open budget. Lock one with: unitary ai lock 500");
    out(`
${a.totals.requests} requests so far, ${cc(a.totals.spent)} spent. ${a.keys.length} API key(s).`);
    return;
  }
  if (sub === "key") {
    const k = await authed(c, (u) => u.ai.createKey(ctx.args[1]));
    if (ctx.flags.json) return printJson({ ...k, baseURL: `${ctx.api}/v1/ai` });
    out(`API key (shown once): ${k.key}`);
    out(`Use it with any OpenAI-compatible client. Base URL: ${ctx.api}/v1/ai`);
    return;
  }
  if (sub === "chat") {
    const prompt = need(ctx.args.slice(1).join(" "), 'What should it answer? For example: unitary ai chat "Explain CUDA in one line"');
    const model = ctx.flags.model ?? (await authed(c, (u) => u.ai.models()))[0]?.id;
    if (!model) throw new UsageError("AI models are not on offer right now.");
    const r = await authed(c, (u) => u.ai.chat({ model, messages: [{ role: "user", content: prompt }] }));
    if (ctx.flags.json) return printJson(r);
    return out(r.choices[0]?.message.content ?? "");
  }
  throw new UsageError("unitary ai models | lock <cc> | account | key [label] | chat <prompt>");
}
var COMMANDS = {
  gpus,
  quote,
  templates: showTemplates,
  models,
  wallet,
  balance,
  buy,
  send,
  rent,
  agent,
  jobs,
  status,
  access,
  ssh,
  topup,
  renew,
  stop,
  keys,
  ai
};
async function main(argv) {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    if (values.version) return out(VERSION), 0;
    const [name, ...args] = positionals;
    if (!name || values.help || name === "help") return out(HELP), 0;
    const run = COMMANDS[name];
    if (!run) throw new UsageError(`Unknown command "${name}". Run "unitary --help".`);
    await run({ args, flags: values, api: apiBase(values.api) });
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof UsageError) return note(e.message), 2;
    if (e instanceof UnitaryError) return note(`Unitary: ${e.message}${e.status ? ` (${e.status})` : ""}`), 1;
    const err = e;
    if (err.code?.startsWith("ERR_PARSE_ARGS")) return note(`${err.message}
Run "unitary --help".`), 2;
    return note(`Error: ${err.shortMessage ?? err.message ?? String(e)}`), 1;
  }
}
main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
export {
  main
};
