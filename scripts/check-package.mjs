import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const npmExec = process.env.npm_execpath;
assert.ok(npmExec, "Run this check via `npm run test:package`");

function runNode(cwd, args) {
  execFileSync(process.execPath, args, { cwd, stdio: "inherit" });
}

const root = process.cwd();
const packStage = mkdtempSync(join(tmpdir(), "kite-x402-mcp-pack-"));
const consumerDir = mkdtempSync(join(tmpdir(), "kite-x402-mcp-consumer-"));

try {
  // Ensure dist/ is built cleanly before packing.
  if (!existsSync(join(root, "dist", "index.js")) || !existsSync(join(root, "dist", "cli.js"))) {
    throw new Error("dist/ is missing; run `npm run build` before `npm run test:package`.");
  }

  // Pack from a clean copy containing only published inputs plus fake local secrets
  // to prove `.env`, `tests/`, and `data/` are excluded from the tarball.
  const copyItems = ["package.json", "dist", "README.md", "LICENSE", "CHANGELOG.md", "docs", "tests", ".env.example"];
  for (const item of copyItems) {
    if (existsSync(join(root, item))) {
      cpSync(join(root, item), join(packStage, item), { recursive: true });
    }
  }
  writeFileSync(join(packStage, ".env"), "PRIVATE_KEY=synthetic-local-secret\n", "utf8");
  writeFileSync(join(packStage, "data-local.jsonl"), "{}\n", "utf8");

  runNode(packStage, [npmExec, "pack", "--offline", "--silent", "--pack-destination", consumerDir]);
  const tarball = readdirSync(consumerDir).find((f) => f.endsWith(".tgz"));
  assert.ok(tarball, "npm pack did not emit a tarball");

  // Install offline from the local package-lock cache without running install scripts.
  writeFileSync(join(consumerDir, "package.json"), JSON.stringify({ private: true, type: "module" }), "utf8");
  cpSync(join(root, "package-lock.json"), join(consumerDir, "package-lock.json"));
  runNode(consumerDir, [
    npmExec,
    "install",
    "--offline",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-save",
    join(consumerDir, tarball),
  ]);

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const installedRoot = join(consumerDir, "node_modules", pkg.name);
  assert.ok(existsSync(join(installedRoot, "dist", "index.js")), "Missing dist/index.js in tarball");
  assert.ok(existsSync(join(installedRoot, "dist", "index.d.ts")), "Missing dist/index.d.ts in tarball");
  assert.ok(existsSync(join(installedRoot, "dist", "cli.js")), "Missing dist/cli.js in tarball");
  assert.ok(existsSync(join(installedRoot, "LICENSE")), "Missing LICENSE in tarball");
  assert.ok(existsSync(join(installedRoot, "README.md")), "Missing README.md in tarball");

  for (const forbidden of [".env", "data-local.jsonl", "tests"]) {
    assert.ok(!existsSync(join(installedRoot, forbidden)), `Unexpected local/dev artifact shipped: ${forbidden}`);
  }

  // Runtime + ESM import + CLI smoke checks against the installed package.
  writeFileSync(
    join(consumerDir, "smoke.mjs"),
    `import assert from "node:assert/strict";
import { KITE_TESTNET, resolveKiteNetwork, selectPaymentOption, loadConfig, SessionBudgetGuard } from "${pkg.name}";
assert.equal(resolveKiteNetwork("testnet")?.chainId, 2368);
assert.equal(KITE_TESTNET.stablecoin.symbol, "pieUSD");
const cfg = loadConfig({ KITE_NETWORK: "testnet" });
assert.equal(typeof new SessionBudgetGuard(cfg).getRemainingSessionUsd(), "string");
assert.equal(typeof selectPaymentOption, "function");
console.log("Installed package ESM import smoke check passed.");
`,
    "utf8",
  );
  runNode(consumerDir, ["smoke.mjs"]);
  runNode(consumerDir, [join(installedRoot, "dist", "cli.js"), "--version"]);
  runNode(consumerDir, [join(installedRoot, "dist", "cli.js"), "--check-config", "--json"]);
  runNode(consumerDir, [join(installedRoot, "dist", "cli.js"), "doctor", "--offline", "--json"]);

  console.log("kite-x402-mcp tarball passed packaging, isolation, and smoke checks.");
} finally {
  rmSync(packStage, { recursive: true, force: true });
  rmSync(consumerDir, { recursive: true, force: true });
}
