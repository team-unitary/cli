#!/usr/bin/env node
// unitary: rent GPUs, host AI agents and use AI models on Unitary from the terminal.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { UnitaryError, type Access, type AiModel, type Job, type Listing, type Template } from "@unitary/sdk";
import { erc20Abi, formatEther, formatUnits, isAddress, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { apiBase, authed, connect, publicApi, type Client } from "./client.ts";
import { cc, duration, table, trim, usd } from "./format.ts";
import { filterListings, parseDuration, parseEnv, parsePorts, pickListing, sshArgs, UsageError, usdPerHour, USD_PER_CC } from "./select.ts";
import { loadKey, normalizeKey, saveKey, walletPath } from "./store.ts";

declare const __VERSION__: string;
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "dev";

const HELP = `unitary ${VERSION}: rent GPUs, host AI agents and use AI models on Unitary.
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

const OPTIONS = {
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
  "llm-key": { type: "string" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
type Ctx = { args: string[]; flags: Flags; api: string };

// ---------------------------------------------------------------- output and prompts

const out = (s: string): void => void process.stdout.write(s + "\n");
const note = (s: string): void => void process.stderr.write(s + "\n");
const printJson = (v: unknown) => out(JSON.stringify(v, null, 2));

async function confirm(ctx: Ctx, question: string) {
  if (ctx.flags.yes) return;
  if (!process.stdin.isTTY) throw new UsageError("This spends credits. Pass --yes to confirm when not running in a terminal.");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  if (a !== "y" && a !== "yes") throw new UsageError("Cancelled.");
}

/** Reads a secret without showing it: hidden typing in a terminal, or the whole of a pipe. */
async function readSecret(prompt: string): Promise<string> {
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
    const done = (fn: () => void) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stderr.write("\n");
      fn();
    };
    const onData = (d: string) => {
      for (const ch of d) {
        if (ch === "\r" || ch === "\n") return done(() => resolve(s.trim()));
        if (ch === "\u0003") return done(() => reject(new UsageError("Cancelled.")));
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
        else s += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

const num = (v: string | undefined, flag: string) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a number.`);
  return n;
};
const source = (v: string | undefined): "provider" | "community" | undefined => {
  if (v === undefined) return undefined;
  if (v !== "provider" && v !== "community") throw new UsageError("--source is provider or community.");
  return v;
};
const filterOf = (f: Flags) => ({ minVramGb: num(f["min-vram"], "--min-vram"), maxUsdPerHour: num(f["max-price"], "--max-price"), source: source(f.source) });
const jobId = (v: string | undefined) => {
  if (!v || !/^\d+$/.test(v)) throw new UsageError('Give the job number, for example "unitary status 12". Run "unitary jobs" to list yours.');
  return v;
};
const need = (v: string | undefined, what: string) => {
  if (!v) throw new UsageError(what);
  return v;
};

// ---------------------------------------------------------------- browse

const listings = (api: string) => publicApi<Listing[]>(api, "/v1/listings");
const templates = (api: string) => publicApi<Template[]>(api, "/v1/templates");

const gpuRows = (ls: Listing[]) =>
  table(
    ["GPU", "VRAM", "$/HOUR", "CC/HOUR", "SOURCE", "FREE"],
    ls.map((l) => [l.gpu, l.vramGb ? `${l.vramGb} GB` : null, usd(usdPerHour(l)), trim(Number(l.ccPerHour)), l.source, l.available ? "yes" : "busy"]),
  );

async function gpus(ctx: Ctx) {
  const ls = filterListings(await listings(ctx.api), { ...filterOf(ctx.flags), search: ctx.args.join(" "), includeBusy: ctx.flags.all });
  if (ctx.flags.json) return printJson(ls);
  if (!ls.length) return out("No GPU matches. Try fewer filters, or --all to include busy machines.");
  out(gpuRows(ls));
  out(`\nRent one: unitary rent "${ls[0].gpu}" --hours 1`);
}

async function quote(ctx: Ctx) {
  const query = need(ctx.args.join(" "), 'Which GPU? For example: unitary quote 4090 --hours 2');
  const all = await listings(ctx.api);
  // Price the machine a rent would get: a free one first, a busy one only when nothing is free.
  const free = filterListings(all, { ...filterOf(ctx.flags), search: query }).length > 0;
  const l = pickListing(all, query, { ...filterOf(ctx.flags), includeBusy: !free });
  const minutes = parseDuration(ctx.flags);
  const q = await publicApi<{ cost: string }>(ctx.api, "/v1/quote", { listingId: l.listingId, minutes });
  if (ctx.flags.json) return printJson({ gpu: l.gpu, listingId: l.listingId, minutes, cc: q.cost, usd: Number(q.cost) * USD_PER_CC });
  out(`${l.gpu} for ${duration(minutes)}: ${cc(q.cost)}`);
}

async function showTemplates(ctx: Ctx) {
  const ts = await templates(ctx.api);
  if (ctx.flags.json) return printJson(ts);
  out(
    table(
      ["TEMPLATE", "MIN VRAM", "SSH", "MODELS"],
      ts.map((t) => [t.id, t.minVramGb ? `${t.minVramGb} GB` : "any", t.ssh ? "yes" : "no", t.models ? t.models.map((m) => m.id).join(", ") : null]),
    ),
  );
  out('\nUse one: unitary rent 4090 --hours 1 --template jupyter');
}

async function models(ctx: Ctx) {
  const ms = (await publicApi<{ data: AiModel[] }>(ctx.api, "/v1/ai/models")).data;
  if (ctx.flags.json) return printJson(ms);
  if (!ms.length) return out("AI models are not on offer right now.");
  out(
    table(
      ["MODEL", "INPUT $/1M", "OUTPUT $/1M", "CONTEXT"],
      ms.map((m) => [m.id, usd(m.cc_per_million_input_tokens * USD_PER_CC), usd(m.cc_per_million_output_tokens * USD_PER_CC), m.context_window.toLocaleString("en-US")]),
    ),
  );
}

// ---------------------------------------------------------------- wallet and credits

async function wallet(ctx: Ctx) {
  const sub = ctx.args[0] ?? "show";
  if (sub === "new") {
    const key = generatePrivateKey();
    saveKey(key, { force: ctx.flags.force });
    const address = privateKeyToAccount(key).address;
    if (ctx.flags.json) return printJson({ address, file: walletPath() });
    out(`New wallet: ${address}`);
    out(`Key saved at ${walletPath()} (only you can read it). Back this file up: it is the only copy.`);
    out("Next: send it a little ETH for gas and some USDG on Robinhood Chain, then run: unitary buy 10");
    return;
  }
  if (sub === "import") {
    const key = normalizeKey(await readSecret("Private key (hidden): "));
    saveKey(key, { force: ctx.flags.force });
    const address = privateKeyToAccount(key).address;
    if (ctx.flags.json) return printJson({ address, file: walletPath() });
    return out(`Wallet ${address} saved at ${walletPath()}.`);
  }
  if (sub === "show") {
    const k = loadKey();
    if (!k) throw new UsageError('No wallet yet. Run "unitary wallet new".');
    const address = privateKeyToAccount(k.key).address;
    const from = k.from === "env" ? "UNITARY_PRIVATE_KEY" : walletPath();
    if (ctx.flags.json) return printJson({ address, from });
    return out(`${address}\nKey from: ${from}`);
  }
  throw new UsageError("unitary wallet new | import | show");
}

async function balance(ctx: Ctx) {
  const c = await connect(ctx.api);
  const [me, eth, usdg] = await Promise.all([
    authed(c, (u) => u.me()),
    c.pub.getBalance({ address: c.address }),
    c.pub.readContract({ address: c.config.contracts.USDG, abi: erc20Abi, functionName: "balanceOf", args: [c.address] }),
  ]);
  const data = { address: c.address, network: c.config.chain.name, credits: me.credits, bonusCredits: me.bonusAvailable, bonusLocked: me.bonusLocked, eth: formatEther(eth), usdg: formatUnits(usdg, 6) };
  if (ctx.flags.json) return printJson(data);
  out(`${c.address} on ${c.config.chain.name}`);
  out(table(["", "BALANCE"], [["Credits", cc(me.credits)], ["Bonus credits", cc(me.bonusAvailable)], ["USDG", trim(Number(data.usdg))], ["ETH (gas)", Number(data.eth).toFixed(6)]]));
  if (eth === 0n) out("\nThis wallet has no ETH: it needs a little on Robinhood Chain to pay gas.");
}

async function buy(ctx: Ctx) {
  const amount = need(ctx.args[0], "How many dollars of credits? For example: unitary buy 10");
  if (!/^\d+(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0) throw new UsageError("The amount is in USDG, for example 10 or 2.5.");
  const c = await connect(ctx.api);
  await confirm(ctx, `Buy ${trim(Number(amount) * 100)} CC for ${amount} USDG from ${c.address}?`);
  note("Sending the transaction...");
  const r = await c.unitary.buyCredits(parseUnits(amount, 6));
  if (ctx.flags.json) return printJson({ usdg: amount, cc: Number(amount) * 100, txHash: r.transactionHash });
  out(`Bought ${trim(Number(amount) * 100)} CC. Tx: ${r.transactionHash}`);
}

async function send(ctx: Ctx) {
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

// ---------------------------------------------------------------- rentals

function sshPublicKey(flag: string | undefined): string | undefined {
  const candidates = flag ? [flag] : ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].map((f) => join(homedir(), ".ssh", f));
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const key = readFileSync(path, "utf8").trim();
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) /.test(key)) {
      if (flag) throw new UsageError(`${path} is not a public key the machines accept (ed25519, rsa or ecdsa-p256). Point --ssh-key at the .pub file.`);
      continue;
    }
    return key;
  }
  if (flag) throw new UsageError(`No file at ${flag}.`);
  return undefined;
}

function printAccess(a: Access) {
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

type Start = { c: Client; listing: Listing; minutes: number; label: string; spec: Parameters<Client["unitary"]["rent"]>[0] };

/** Shows the price, asks, pays, and (unless --no-wait) waits for the machine. Shared by rent and agent deploy. */
async function start(ctx: Ctx, s: Start) {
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
  const access = await authed(c, (u) => u.waitUntilRunning(r.jobId));
  if (ctx.flags.json) return printJson({ ...r, gpu: listing.gpu, minutes, cost: q.cost, access });
  out(`Job ${r.jobId} is running on ${listing.gpu}.`);
  printAccess(access);
  out(`\nStop it and get the unused minutes back: unitary stop ${r.jobId}`);
}

async function rent(ctx: Ctx) {
  const f = ctx.flags;
  const query = ctx.args.join(" ") || f.gpu;
  if (!query && f["min-vram"] === undefined && f["max-price"] === undefined) {
    throw new UsageError('Which GPU? For example: unitary rent 4090 --hours 2. Run "unitary gpus" to see what is on offer.');
  }
  if (f.template && (f.image || f.port?.length)) throw new UsageError("A template sets the image and ports itself: leave --image and --port out.");
  if ((f.model || f["hf-token"]) && f.template !== "llm") throw new UsageError("--model and --hf-token go with --template llm.");
  const minutes = parseDuration(f);
  const [ls, ts] = await Promise.all([listings(ctx.api), f.template ? templates(ctx.api) : Promise.resolve([] as Template[])]);
  const tpl = f.template ? ts.find((t) => t.id === f.template) : undefined;
  if (f.template && !tpl) throw new UsageError(`No template "${f.template}". Run "unitary templates".`);
  const listing = pickListing(ls, query, filterOf(f), tpl);
  const wantsSsh = !tpl || tpl.ssh;
  const key = wantsSsh ? sshPublicKey(f["ssh-key"]) : undefined;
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
      templateParams: f.model || f["hf-token"] ? { model: f.model, hfToken: f["hf-token"] } : undefined,
      env: parseEnv(f.env),
      ports: parsePorts(f.port),
      sshPublicKey: key,
      autoRenew: f["auto-renew"],
    },
  });
}

async function agent(ctx: Ctx) {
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
      autoRenew: !f["no-auto-renew"],
    },
  });
}

const jobLine = (j: Job) => [j.jobId, j.status, j.kind, j.gpu, `${j.usedMinutes}/${j.maxMinutes} min`, trim(Number(j.ccPerHour)), j.autoRenew ? "on" : "off"];

async function jobs(ctx: Ctx) {
  const c = await connect(ctx.api);
  const js = await authed(c, (u) => u.jobs());
  if (ctx.flags.json) return printJson(js);
  if (!js.length) return out('No rentals yet. Start one with: unitary rent 4090 --hours 1');
  out(table(["JOB", "STATUS", "KIND", "GPU", "USED", "CC/HOUR", "AUTO-RENEW"], js.map(jobLine)));
}

async function status(ctx: Ctx) {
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

async function access(ctx: Ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  const a = await authed(c, (u) => u.access(id));
  if (ctx.flags.json) return printJson(a);
  printAccess(a);
}

async function ssh(ctx: Ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  const a = await authed(c, (u) => u.access(id));
  if (!a.ssh) throw new UsageError(`Job ${id} has no SSH access. See its links with: unitary access ${id}`);
  const child = spawn("ssh", sshArgs(a.ssh), { stdio: "inherit" });
  await new Promise<void>((resolve, reject) => {
    child.on("error", (e) => reject(new UsageError(`Could not start ssh: ${e.message}`)));
    child.on("exit", (code) => {
      process.exitCode = code ?? 0;
      resolve();
    });
  });
}

async function topup(ctx: Ctx) {
  const id = jobId(ctx.args[0]);
  const minutes = parseDuration(ctx.flags);
  const c = await connect(ctx.api);
  const j = await authed(c, (u) => u.job(id));
  const cost = (Number(j.ccPerHour) / 60) * minutes;
  await confirm(ctx, `Add ${duration(minutes)} to job ${id} for about ${cc(cost)}?`);
  note("Sending the transaction...");
  const r = await c.unitary.topUp(id, minutes);
  if (ctx.flags.json) return printJson({ jobId: id, minutes, txHash: r.transactionHash });
  out(`Added ${duration(minutes)} to job ${id}. Tx: ${r.transactionHash}`);
}

async function renew(ctx: Ctx) {
  const id = jobId(ctx.args[0]);
  const v = ctx.args[1];
  if (v !== "on" && v !== "off") throw new UsageError("unitary renew <job> on|off");
  const c = await connect(ctx.api);
  await authed(c, (u) => u.setAutoRenew(id, v === "on"));
  if (ctx.flags.json) return printJson({ jobId: id, autoRenew: v === "on" });
  out(`Auto-renew is ${v} for job ${id}.`);
}

async function stop(ctx: Ctx) {
  const id = jobId(ctx.args[0]);
  const c = await connect(ctx.api);
  await authed(c, (u) => u.stop(id));
  if (ctx.flags.json) return printJson({ jobId: id, stopping: true });
  out(`Job ${id} is stopping. Unused minutes go back to your wallet; see the receipt with: unitary status ${id}`);
}

// ---------------------------------------------------------------- LLM keys and AI models

const LLM_PROVIDERS = ["openai", "anthropic", "openrouter", "google", "groq"] as const;

async function keys(ctx: Ctx) {
  const c = await connect(ctx.api);
  if (ctx.args[0] === "add") {
    const provider = ctx.args[1] as (typeof LLM_PROVIDERS)[number];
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

async function ai(ctx: Ctx) {
  const sub = ctx.args[0];
  if (sub === "models") return models(ctx);
  const c = await connect(ctx.api);
  if (sub === "lock") {
    const amount = Number(need(ctx.args[1], "How many credits? For example: unitary ai lock 500"));
    if (!Number.isInteger(amount) || amount < 1 || amount > 43_200) throw new UsageError("The budget is a whole number of CC, from 1 to 43200.");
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
    out(`\n${a.totals.requests} requests so far, ${cc(a.totals.spent)} spent. ${a.keys.length} API key(s).`);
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

// ---------------------------------------------------------------- entry

const COMMANDS: Record<string, (ctx: Ctx) => Promise<void>> = {
  gpus, quote, templates: showTemplates, models, wallet, balance, buy, send, rent, agent, jobs, status, access, ssh, topup, renew, stop, keys, ai,
};

export async function main(argv: string[]): Promise<number> {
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
    const err = e as { code?: string; shortMessage?: string; message?: string };
    if (err.code?.startsWith("ERR_PARSE_ARGS")) return note(`${err.message}\nRun "unitary --help".`), 2;
    return note(`Error: ${err.shortMessage ?? err.message ?? String(e)}`), 1;
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
