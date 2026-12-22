// Builds the SDK client the commands use: chain details come from the API, the key from the local wallet,
// and the sign-in session is kept between runs so most commands need no new signature.
import { Unitary, UnitaryError } from "@unitary/sdk";
import { createPublicClient, createWalletClient, defineChain, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { UsageError } from "./select.ts";
import { clearSession, loadKey, loadSession, saveSession, walletPath } from "./store.ts";

export const DEFAULT_API = "https://api.unitary.cloud";

export type ApiConfig = {
  chainId: number;
  network: string;
  chain: { id: number; name: string; rpcUrl: string; explorer?: string };
  contracts: Record<string, `0x${string}`>;
};

export function apiBase(flag?: string): string {
  const url = (flag || process.env.UNITARY_API || DEFAULT_API).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(url)) throw new UsageError(`The API address must start with http:// or https://, got "${url}".`);
  return url;
}

/** One call to the public API. No wallet and no session. */
export async function publicApi<T>(api: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(api + path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new UnitaryError(0, `Could not reach ${api}: ${(e as Error).message}`);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string | { message?: string } };
  if (!res.ok) throw new UnitaryError(res.status, (typeof data.error === "object" ? data.error?.message : data.error) ?? res.statusText);
  return data as T;
}

export type Client = { unitary: Unitary; pub: PublicClient; config: ApiConfig; address: `0x${string}`; api: string };

/** A signed-in client. Signs in once (free, no gas) and reuses the session on later runs. */
export async function connect(api: string): Promise<Client> {
  const k = loadKey();
  if (!k) {
    throw new UsageError(
      `No wallet yet. Run "unitary wallet new" to create one (saved at ${walletPath()}), or set UNITARY_PRIVATE_KEY.`,
    );
  }
  const config = await publicApi<ApiConfig>(api, "/v1/config");
  const chain = defineChain({
    id: config.chain.id,
    name: config.chain.name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.chain.rpcUrl] } },
  });
  // The public RPC answers "too many requests" in short bursts, so retry a few more times than the default.
  const transport = http(config.chain.rpcUrl, { retryCount: 6, retryDelay: 400 });
  const account = privateKeyToAccount(k.key);
  const wallet = createWalletClient({ account, chain, transport });
  const pub = createPublicClient({ chain, transport }) as PublicClient;
  const token = loadSession(api, account.address);
  const unitary = new Unitary({ api, wallet, publicClient: pub, token });
  if (!token) await signIn(unitary, api);
  return { unitary, pub, config, address: account.address, api };
}

async function signIn(unitary: Unitary, api: string) {
  const token = await unitary.signIn();
  saveSession({ api, address: unitary.address, token, at: Date.now() });
}

/** Runs a call and, if the saved session was rejected, signs in again and retries once. */
export async function authed<T>(c: Client, fn: (u: Unitary) => Promise<T>): Promise<T> {
  try {
    return await fn(c.unitary);
  } catch (e) {
    if (!(e instanceof UnitaryError) || e.status !== 401) throw e;
    clearSession();
    await signIn(c.unitary, c.api);
    return fn(c.unitary);
  }
}
