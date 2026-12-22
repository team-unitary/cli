// Where the CLI keeps its wallet and sign-in session: ~/.unitary (or $UNITARY_HOME), readable by the owner only.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UsageError } from "./select.ts";

export type Hex = `0x${string}`;
export type Session = { api: string; address: string; token: string; at: number };

export const home = () => process.env.UNITARY_HOME || join(homedir(), ".unitary");
export const walletPath = () => join(home(), "wallet.json");
const sessionPath = () => join(home(), "session.json");

function writePrivate(path: string, data: unknown) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600); // the mode above is ignored when the file already exists
}

export function isPrivateKey(v: string): v is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(v);
}

/** Accepts a key with or without the 0x prefix. */
export function normalizeKey(raw: string): Hex {
  const v = raw.trim();
  const key = v.startsWith("0x") ? v : `0x${v}`;
  if (!isPrivateKey(key)) throw new UsageError("That is not a private key: expected 64 hex characters.");
  return key;
}

/** The key to sign with: UNITARY_PRIVATE_KEY wins, then the saved wallet. */
export function loadKey(): { key: Hex; from: "env" | "file" } | undefined {
  const env = process.env.UNITARY_PRIVATE_KEY;
  if (env) return { key: normalizeKey(env), from: "env" };
  if (!existsSync(walletPath())) return undefined;
  const saved = JSON.parse(readFileSync(walletPath(), "utf8")) as { privateKey?: string };
  if (!saved.privateKey) return undefined;
  return { key: normalizeKey(saved.privateKey), from: "file" };
}

export function saveKey(key: Hex, opts: { force?: boolean } = {}) {
  if (existsSync(walletPath()) && !opts.force) {
    throw new UsageError(`A wallet is already saved at ${walletPath()}. Back it up, then pass --force to replace it.`);
  }
  writePrivate(walletPath(), { privateKey: key });
  clearSession();
}

/** A saved session for this API and wallet, if it is younger than 6 days (tokens last 7). */
export function loadSession(api: string, address: string): string | undefined {
  if (!existsSync(sessionPath())) return undefined;
  try {
    const s = JSON.parse(readFileSync(sessionPath(), "utf8")) as Session;
    const fresh = Date.now() - s.at < 6 * 24 * 3600_000;
    return s.api === api && s.address.toLowerCase() === address.toLowerCase() && fresh ? s.token : undefined;
  } catch {
    return undefined;
  }
}

export function saveSession(s: Session) {
  writePrivate(sessionPath(), s);
}

export function clearSession() {
  rmSync(sessionPath(), { force: true });
}
