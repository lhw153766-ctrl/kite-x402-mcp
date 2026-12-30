import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createKiteMcpServer } from "../src/mcp/server.js";

const ROOT = process.cwd();

function collectMarkdownFiles(): string[] {
  const rootFiles = readdirSync(ROOT)
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(ROOT, name));
  const docsDir = join(ROOT, "docs");
  const docFiles = existsSync(docsDir)
    ? readdirSync(docsDir)
        .filter((name) => name.endsWith(".md"))
        .map((name) => join(docsDir, name))
    : [];
  return [...rootFiles, ...docFiles];
}

test("all relative Markdown links in root and docs resolve to existing files", () => {
  const linkPattern = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
  const files = collectMarkdownFiles();
  assert.ok(files.length >= 6);

  const missing: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(linkPattern)) {
      const target = match[1]?.trim();
      if (!target) continue;
      if (
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:")
      ) {
        continue;
      }
      const resolved = resolve(dirname(file), target);
      if (!existsSync(resolved)) {
        missing.push(`${file}: ${target}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("every registered MCP tool is documented in README.md and docs/TOOLS_AND_CLI.md and version matches package.json", async () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string;
  };
  const lock = JSON.parse(
    readFileSync(join(ROOT, "package-lock.json"), "utf8"),
  ) as { version: string; packages: Record<string, { version?: string }> };
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""]?.version, pkg.version);

  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const toolsDoc = readFileSync(join(ROOT, "docs", "TOOLS_AND_CLI.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  assert.ok(readme.includes(`(v${pkg.version})`), "README must reflect package.json version");
  assert.ok(changelog.includes(`## [${pkg.version}]`), "CHANGELOG must include current version section");

  const config = loadConfig({ KITE_NETWORK: "testnet" });
  const server = createKiteMcpServer(config);
  const client = new Client({ name: "docs-audit", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    const info = client.getServerVersion();
    assert.equal(info?.version, pkg.version);

    const { tools } = await client.listTools();
    assert.ok(tools.length >= 11);
    for (const tool of tools) {
      assert.ok(readme.includes(tool.name), `README.md missing MCP tool ${tool.name}`);
      assert.ok(toolsDoc.includes(tool.name), `docs/TOOLS_AND_CLI.md missing MCP tool ${tool.name}`);
    }
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("package metadata, license, and published files allowlist stay consistent", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    name: string;
    license: string;
    repository?: { url?: string };
    files?: string[];
  };
  assert.equal(pkg.name, "kite-x402-mcp");
  assert.equal(pkg.license, "Apache-2.0");
  assert.match(pkg.repository?.url ?? "", /lhw153766-ctrl\/kite-x402-mcp/);
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0);
  for (const entry of pkg.files) {
    if (entry === "dist") continue;
    assert.ok(existsSync(join(ROOT, entry)), `Published file allowlist entry missing: ${entry}`);
  }
  assert.ok(existsSync(join(ROOT, "docs", "RELEASE_AND_VERIFICATION.md")));
});
