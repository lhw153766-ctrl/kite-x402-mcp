import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { KITE_TESTNET } from "../src/kite/chains.js";
import { createKiteMcpServer } from "../src/mcp/server.js";

const execFileAsync = promisify(execFile);

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>) {
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.ok(Array.isArray(content) && content[0]?.text, "Expected text content in MCP tool result");
  return JSON.parse(content[0].text) as Record<string, any>;
}

test("MCP server registers Kite tools and evaluates x402 challenge over InMemoryTransport", async () => {
  const config = loadConfig({ KITE_NETWORK: "testnet", KITE_MAX_CALL_USD: "0.05" });
  const server = createKiteMcpServer(config, {
    fetcher: async (input) => {
      const url = String(input);
      if (url.endsWith("/supported")) {
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:2368" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x2a" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    const tools = await client.listTools();
    const toolNames = tools.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "kite_check_testnet_status",
      "kite_get_network_info",
      "kite_inspect_x402_challenge",
    ]);

    const netRes = await client.callTool({
      name: "kite_get_network_info",
      arguments: { network: "testnet" },
    });
    const netJson = parseToolJson(netRes);
    assert.equal(netJson.chain.chainId, 2368);

    const statusRes = await client.callTool({
      name: "kite_check_testnet_status",
      arguments: {},
    });
    const statusJson = parseToolJson(statusRes);
    assert.equal(statusJson.latestBlockNumber, "42");
    assert.equal(statusJson.networkSupportedByFacilitator, true);

    const header = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: KITE_TESTNET.network,
            asset: KITE_TESTNET.stablecoin.address,
            amount: "1000000000000000",
            payTo: "0x1111111111111111111111111111111111111111",
            extra: { name: "pieUSD", version: "1" },
          },
        ],
      }),
      "utf8",
    ).toString("base64");

    const challengeRes = await client.callTool({
      name: "kite_inspect_x402_challenge",
      arguments: { header },
    });
    const challengeJson = parseToolJson(challengeRes);
    assert.equal(challengeJson.policyEvaluations[0].evaluation.allowed, true);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("CLI --check-config --json succeeds offline", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--check-config", "--json"],
    { cwd: process.cwd() },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.network, "eip155:2368");
});
