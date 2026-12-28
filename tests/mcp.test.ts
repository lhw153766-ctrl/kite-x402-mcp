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
  const sha = "893a27509648b660bbba626b0da59619a94f04ab";
  const server = createKiteMcpServer(config, {
    contractClient: {
      getChainId: async () => 2368,
      getBlockNumber: async () => 22_060_000n,
      getBytecode: async () => "0x60806040",
      readContract: async ({ functionName }) => {
        if (functionName === "symbol") return "pieUSD";
        if (functionName === "decimals") return 18;
        return "pieUSD";
      },
    },
    fetcher: async (input) => {
      const url = String(input);
      if (url.endsWith("/git/ref/heads/main")) {
        return new Response(
          JSON.stringify({ object: { type: "commit", sha } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`/git/trees/${sha}`)) {
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: [
              {
                path: "services/open-meteo-weather/service.yaml",
                type: "blob",
                mode: "100644",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/services/open-meteo-weather/service.yaml")) {
        return new Response(
          `schema: 1
name: open-meteo-weather
display_name: Open-Meteo Weather
description: Current conditions and forecasts from Open-Meteo priced per call on Kite.
maintainer:
  github: lienhage
status: draft
network: eip155:2366
pay_to: "0x0000000000000000000000000000000000000000"
upstream:
  name: Open-Meteo
  url: https://open-meteo.com
endpoints:
  - method: GET
    path: /v1/forecast
    summary: Weather forecast for latitude and longitude coordinates.
    price_usd: "0.001"
categories: [weather, data]
`,
          { status: 200 },
        );
      }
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
      "kite_discover_services",
      "kite_get_network_info",
      "kite_get_spend_ledger",
      "kite_get_wallet_balances",
      "kite_inspect_payment_envelope",
      "kite_inspect_x402_challenge",
      "kite_prepare_eip3009_payment",
      "kite_select_payment_option",
      "kite_verify_receipt",
      "kite_verify_stablecoin_contract",
    ]);

    const ledgerRes = await client.callTool({
      name: "kite_get_spend_ledger",
      arguments: {},
    });
    const ledgerJson = parseToolJson(ledgerRes);
    assert.equal(ledgerJson.configured, false);
    assert.equal(ledgerJson.totalCommittedUsd, "0");

    const discoverRes = await client.callTool({
      name: "kite_discover_services",
      arguments: { category: "weather", maxPriceUsd: "0.002" },
    });
    const discoverJson = parseToolJson(discoverRes);
    assert.equal(discoverJson.matchedCount, 1);
    assert.equal(discoverJson.services[0].manifest.name, "open-meteo-weather");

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

    const prepareRes = await client.callTool({
      name: "kite_prepare_eip3009_payment",
      arguments: {
        header,
        payerAddress: "0x2222222222222222222222222222222222222222",
        ttlSeconds: 120,
      },
    });
    const prepareJson = parseToolJson(prepareRes);
    assert.equal(prepareJson.allowed, true);
    assert.equal(prepareJson.dryRun, true);
    assert.equal(prepareJson.signed, false);
    assert.equal(prepareJson.typedDataPreview.domain.chainId, 2368);

    const paymentHeader = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: KITE_TESTNET.network,
          amount: "1000000000000000",
          asset: KITE_TESTNET.stablecoin.address,
          payTo: "0x1111111111111111111111111111111111111111",
          extra: { name: "pieUSD", version: "1" },
        },
        payload: {
          signature: `0x${"ab".repeat(65)}`,
          authorization: {
            from: "0x2222222222222222222222222222222222222222",
            to: "0x1111111111111111111111111111111111111111",
            value: "1000000000000000",
            validAfter: "1700000000",
            validBefore: "1700000300",
            nonce: `0x${"cd".repeat(32)}`,
          },
        },
      }),
      "utf8",
    ).toString("base64");
    const envelopeRes = await client.callTool({
      name: "kite_inspect_payment_envelope",
      arguments: {
        paymentSignatureHeader: paymentHeader,
        headerName: "X-PAYMENT",
      },
    });
    const envelopeJson = parseToolJson(envelopeRes);
    assert.equal(envelopeJson.mode, "payment-header");
    assert.equal(envelopeJson.summary.validForKite, true);
    assert.equal(envelopeJson.summary.legacyHeader, true);
    assert.equal(JSON.stringify(envelopeJson).includes("abababab"), false);

    const selectRes = await client.callTool({
      name: "kite_select_payment_option",
      arguments: {
        header,
        strategy: "cheapest-allowed",
        preferNetwork: "testnet",
      },
    });
    const selectJson = parseToolJson(selectRes);
    assert.equal(selectJson.selectedIndex, 0);

    const contractRes = await client.callTool({
      name: "kite_verify_stablecoin_contract",
      arguments: { network: "testnet" },
    });
    const contractJson = parseToolJson(contractRes);
    assert.equal(contractJson.ok, true);
    assert.equal(contractJson.symbol, "pieUSD");
    assert.equal(contractJson.decimals, 18);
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

test("CLI doctor --offline --json passes config and local simulation checks", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "doctor", "--offline", "--json"],
    { cwd: process.cwd() },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.offline, true);
  assert.equal(parsed.config.ok, true);
  assert.equal(parsed.localSimulation.ok, true);
  assert.equal(parsed.network.skipped, true);
  assert.equal(parsed.contract.skipped, true);
});

test("CLI --print-mcp-config outputs secret-free MCP server config", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--print-mcp-config"],
    { cwd: process.cwd(), env: { ...process.env, GITHUB_TOKEN: "ghp_should_not_appear" } },
  );
  assert.equal(stdout.includes("ghp_should_not_appear"), false);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.mcpServers["kite-x402"].command, "node");
  assert.equal(parsed.mcpServers["kite-x402"].args[1], "serve");
  assert.equal(parsed.mcpServers["kite-x402"].env.KITE_ALLOW_PRIVATE_URLS, "false");
});
