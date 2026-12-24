import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { loadConfig } from "../src/config.js";
import { KITE_TESTNET } from "../src/kite/chains.js";
import {
  checkKiteNetworkStatus,
  inspectEndpointQuote,
} from "../src/x402/probe.js";

test("inspectEndpointQuote parses 402 quote from a local HTTP server without signing", async () => {
  const encoded = Buffer.from(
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

  const server = http.createServer((_req, res) => {
    res.writeHead(402, {
      "content-type": "application/json",
      "payment-required": encoded,
    });
    res.end(JSON.stringify({ error: "Payment Required" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const config = loadConfig({ KITE_NETWORK: "testnet" });
    await assert.rejects(
      () => inspectEndpointQuote(`http://127.0.0.1:${addr.port}/v1/forecast`, config),
      /loopback IPv4/,
    );
    const report = await inspectEndpointQuote(
      `http://127.0.0.1:${addr.port}/v1/forecast`,
      config,
      "GET",
      fetch,
      { allowPrivateNetwork: true },
    );
    assert.equal(report.httpStatus, 402);
    assert.equal(report.challenge?.options[0]?.formattedAmount, "0.001");
    assert.equal(report.policyEvaluations[0]?.evaluation.allowed, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("checkKiteNetworkStatus checks RPC block height and facilitator /supported", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/supported")) {
      return new Response(
        JSON.stringify({
          kinds: [
            { x402Version: 2, scheme: "exact", network: "eip155:2368" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x100" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const config = loadConfig({ KITE_NETWORK: "testnet" });
  const status = await checkKiteNetworkStatus(config, mockFetch);
  assert.equal(status.rpcReachable, true);
  assert.equal(status.latestBlockNumber, "256");
  assert.equal(status.facilitatorReachable, true);
  assert.equal(status.networkSupportedByFacilitator, true);
});
