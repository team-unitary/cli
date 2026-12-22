// Bundles the CLI and the SDK into one file, dist/cli.js. viem stays a normal dependency.
import { build } from "esbuild";
import { chmodSync, readFileSync, rmSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/cli.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["viem", "viem/*"],
  define: { __VERSION__: JSON.stringify(pkg.version) },
  legalComments: "none",
});
chmodSync(new URL("../dist/cli.js", import.meta.url), 0o755);
