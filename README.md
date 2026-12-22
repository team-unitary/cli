# @unitary/cli

Rent GPUs, host AI agents and use AI models on [Unitary](https://unitary.cloud) from your terminal.

```bash
unitary rent 4090 --hours 2 --template jupyter
```

One command picks the cheapest free machine that matches, shows the price, locks the credits and prints the SSH command and the Jupyter link once the machine is up. You pay per minute, and the minutes you do not use are refunded when you stop.

- **Per-minute billing.** Prepay any number of minutes; stop any time and get the rest back.
- **No account, no card.** A wallet is your login. Prices are in Compute Credits (CC): 1 CC is always $0.01.
- **Browse without a wallet.** `gpus`, `quote`, `templates` and `models` need nothing at all.
- **Scriptable.** Every command takes `--json`, and exit codes are stable.

## Install

Needs Node.js 20 or newer.

```bash
npm install -g https://github.com/team-unitary/cli/archive/refs/heads/main.tar.gz
unitary --help
```

Or run it once without installing:

```bash
npx github:team-unitary/cli gpus
```

The package is not on npm yet. Once it is, the install will be `npm install -g @unitary/cli`.

## Quick start

**1. See what is on offer.** No wallet needed.

```console
$ unitary gpus --max-price 0.4
GPU                VRAM   $/HOUR  CC/HOUR  SOURCE    FREE
-----------------  -----  ------  -------  --------  ----
A4000 16GB         16 GB  $0.18   18       provider  yes
RTX 2000 Ada 16GB  16 GB  $0.29   28.8     provider  yes
RTX A4000 16GB     16 GB  $0.30   30       provider  yes

$ unitary quote 4090 --hours 2
RTX4090 24GB for 2 h: 144 CC ($1.44)
```

**2. Create a wallet.**

```console
$ unitary wallet new
New wallet: 0x92d3…Bd04
Key saved at ~/.unitary/wallet.json (only you can read it). Back this file up: it is the only copy.
```

Send that address a little ETH (for gas) and some USDG on Robinhood Chain. Already have a wallet? Use `unitary wallet import` and type the key at the hidden prompt.

**3. Buy credits.** 1 USDG buys 100 CC.

```console
$ unitary buy 20
Buy 2000 CC for 20 USDG from 0x92d3…Bd04? [y/N] y
Bought 2000 CC. Tx: 0x3e7d…0980
```

**4. Rent.**

```console
$ unitary rent 4090 --minutes 30
Rent on RTX 4090 24GB for 30 min: 24 CC ($0.24). Unused minutes are refunded. Go ahead? [y/N] y
Job 1 is paid for. Waiting for the machine (if it never starts you are refunded in full)...
Job 1 is running on RTX 4090 24GB.
SSH:  ssh root@203.0.113.7 -p 23079

Stop it and get the unused minutes back: unitary stop 1
```

**5. Stop when you are done.**

```console
$ unitary stop 1
Job 1 is stopping. Unused minutes go back to your wallet; see the receipt with: unitary status 1

$ unitary status 1
Job 1: closed on RTX 4090 24GB (gpu)
Used 3 of 30 prepaid minutes. Auto-renew is off.
Price: 48 CC ($0.48) per hour.
Closed. Spent 2.4 CC ($0.024), refunded 21.6 CC ($0.22). Receipt tx: 0x0f9e…c4ae
```

## Commands

### Browse (no wallet needed)

| Command | What it does |
|---|---|
| `unitary gpus [search]` | GPUs on offer, cheapest first. Filters: `--min-vram <GB>`, `--max-price <$/hour>`, `--source provider\|community`, `--all` to include busy machines. |
| `unitary quote <gpu> [--hours N]` | What a rental costs. |
| `unitary templates` | One-click setups. |
| `unitary models` | Hosted AI models and their price per 1M tokens. |

### Wallet and credits

| Command | What it does |
|---|---|
| `unitary wallet new` | Creates a wallet on this computer. |
| `unitary wallet import` | Saves an existing key. Typed at a hidden prompt, or piped in. |
| `unitary wallet show` | The address, and where the key comes from. |
| `unitary balance` | Credits, bonus credits, USDG and ETH for gas. |
| `unitary buy <usd>` | Buys credits with USDG. |
| `unitary send <address> <cc>` | Sends credits to another wallet. That wallet can rent with them. |

### Rent a GPU

```bash
unitary rent <gpu> [options]
```

`<gpu>` is words from the GPU's name (`4090`, `"rtx 4090"`, `h100`) or an exact listing id. The cheapest free match is used.

| Option | Meaning |
|---|---|
| `--minutes N`, `--hours N`, `--days N` | Time to prepay. Default: 1 hour. |
| `--template jupyter\|comfyui\|llm` | Start from a one-click setup (see below). |
| `--model <id>`, `--hf-token <token>` | For the `llm` template: which model to serve, and a Hugging Face token for gated ones. |
| `--image <image>` | Run your own container image. |
| `--port 8080/http` | Open a port. Repeat for more. `22/tcp` style for raw TCP. |
| `--env KEY=VALUE` | Environment variable for the container. Repeat for more. |
| `--ssh-key <file.pub>` | Public key that gets SSH access. Default: your `~/.ssh` key. |
| `--auto-renew` | Top up from the wallet when the prepaid time runs low. |
| `--min-vram`, `--max-price`, `--source` | Narrow the choice, same as in `gpus`. |
| `--no-wait` | Return right after the payment instead of waiting for the machine. |

| Command | What it does |
|---|---|
| `unitary jobs` | Your rentals. |
| `unitary status <job>` | One rental: minutes used, time left, and the receipt once it is closed. |
| `unitary access <job>` | SSH command and links of a running rental. |
| `unitary ssh <job>` | Opens an SSH session to it. |
| `unitary topup <job> --hours N` | Adds time. |
| `unitary renew <job> on\|off` | Turns auto-renew on or off. |
| `unitary stop <job>` | Stops the machine and refunds the unused minutes. |

### One-click templates

| Template | What you get |
|---|---|
| `jupyter` | JupyterLab with PyTorch and CUDA, plus SSH. |
| `comfyui` | ComfyUI for image generation, plus Jupyter and SSH. Needs 12 GB of GPU memory. |
| `llm` | An OpenAI-compatible API serving an open model. Needs 16 GB or more, depending on the model. |

```bash
unitary rent 4090 --hours 1 --template jupyter
unitary rent a6000 --hours 4 --template llm --model Qwen/Qwen2.5-7B-Instruct
```

For `llm`, the address, the model name and an API key are printed once the machine runs. `unitary templates` lists the models.

### Host an AI agent 24/7

A container that runs nonstop, with auto-renew on by default.

```bash
unitary keys add openai                 # connect your LLM key once (typed hidden)
unitary keys                            # shows its id

unitary agent deploy ghcr.io/you/your-agent:latest \
  --days 7 --env MODE=production --port 8080 --llm-key <key id>
```

| Option | Meaning |
|---|---|
| `--gpu <search>` | The machine type. Default: the cheapest free one. |
| `--minutes`, `--hours`, `--days` | Time to prepay. Default: 1 day. |
| `--env`, `--port` | As in `rent`. |
| `--llm-key <key id>` | Your connected LLM key is injected into the container. The key itself is never shown again by the API. |
| `--no-auto-renew` | Let it end when the prepaid time runs out. |

Supported LLM providers: `openai`, `anthropic`, `openrouter`, `google`, `groq`.

### AI models, paid with credits

Lock a budget once, then call any listed model until it is used up. What you do not use comes back when you stop the budget.

```bash
unitary ai lock 500                      # lock 500 CC ($5)
unitary ai chat "Explain CUDA in one line" --model <model id>
unitary ai key laptop                    # API key for OpenAI-compatible clients
unitary ai account                       # budgets, usage, keys
unitary stop <budget job>                # close it and get the rest back
```

`unitary ai key` prints a key and a base URL (`https://api.unitary.cloud/v1/ai`). Put those two into any OpenAI client to use the models from your own code.

## Scripting

Add `--json` to any command for machine-readable output, and `--yes` to skip the confirmation.

```bash
JOB=$(unitary rent 4090 --hours 1 --yes --json | jq -r .jobId)
unitary access "$JOB" --json | jq -r .ssh
unitary stop "$JOB"
```

Without a terminal attached, a command that spends credits refuses to run unless `--yes` is given.

| Exit code | Meaning |
|---|---|
| `0` | Done. |
| `1` | The API or the chain refused (for example: job not found, not enough gas). |
| `2` | The command was not right (unknown flag, missing value, cancelled, no wallet). |

## Configuration

| Variable | Meaning |
|---|---|
| `UNITARY_PRIVATE_KEY` | Use this key instead of the saved wallet. Handy in CI and for agents. |
| `UNITARY_API` | Another API address. Default: `https://api.unitary.cloud`. Same as `--api`. |
| `UNITARY_HOME` | Where the wallet and session are kept. Default: `~/.unitary`. |

## Your key stays on your computer

- The key is stored in `~/.unitary/wallet.json`, readable by your user only (mode `600`). It is never sent anywhere: the CLI signs locally.
- The CLI never prints the key and never accepts it as a command-line argument, so it cannot land in your shell history or process list.
- Signing in is one free signature (no gas). The session is kept for 6 days, so most commands need no new signature.
- Back up `wallet.json`. If you lose it, the credits in that wallet are gone.
- Keep only what you plan to spend in this wallet. It is a hot wallet on your disk.

## How billing works

1. `rent` registers what you want to run, then calls the `JobEscrow` contract from your wallet. The credits for the prepaid minutes are locked there, not held by Unitary. Bonus credits are used first.
2. The machine starts. If it never does, the job is cancelled and you are refunded in full.
3. You are charged per started minute, settled onchain every 15 minutes.
4. `stop` shuts the machine down. The unused credits return to your wallet, and a public receipt is written onchain.

If the platform ever went silent, you can still close a job yourself from your wallet after 30 minutes; see the [docs](https://unitary.cloud/docs).

## Troubleshooting

| Message | What to do |
|---|---|
| `No wallet yet` | Run `unitary wallet new`, or set `UNITARY_PRIVATE_KEY`. |
| `This wallet has no ETH` | Send the wallet a little ETH on Robinhood Chain. Every purchase, rental and top-up is a transaction. |
| `This costs … and the wallet holds …` | Buy more with `unitary buy <usd>`, or prepay fewer minutes. |
| `No free GPU matches` | Run `unitary gpus --all` to see busy machines too, or loosen the filters. |
| `No SSH key found in ~/.ssh` | Create one with `ssh-keygen -t ed25519`, or pass `--ssh-key path/to/key.pub`. |
| `job is not running (409)` | The job already ended. `unitary status <job>` shows its receipt. |

## Related

- [`@unitary/sdk`](https://github.com/team-unitary/sdk): the same features from TypeScript.
- [`@unitary/agent`](https://github.com/team-unitary/agent): an AI agent in your terminal that picks and rents the GPU for you.
- [`@unitary/agent-kit`](https://github.com/team-unitary/agent-kit): tools that let an AI agent rent GPUs by itself.
- [`unitary-mcp`](https://github.com/team-unitary/unitary-mcp): browse GPUs and prices from any MCP client.
- Docs: https://unitary.cloud/docs

## Develop

```bash
npm install
npm run typecheck
npm test          # 16 tests
npm run build     # writes dist/cli.js
```

## License

Proprietary, all rights reserved. See [LICENSE](LICENSE).
