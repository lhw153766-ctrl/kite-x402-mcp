import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zeroAddress } from "viem";
import { loadConfig } from "../src/config.js";
import { KITE_TESTNET } from "../src/kite/chains.js";
import { SessionBudgetGuard } from "../src/policy/budget.js";
import { SpendAuditLedger } from "../src/policy/ledger.js";
import {
  parsePaymentRequiredHeader,
  parsePaymentResponseHeader,
} from "../src/x402/challenge.js";
import { executePaidRequest } from "../src/x402/client.js";
import { buildEip3009Authorization } from "../src/x402/eip3009.js";
import { inspectEndpointQuote } from "../src/x402/probe.js";

function validTestnetHeader(overrides: Record<string, unknown> = {}): string {
  return Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: KITE_TESTNET.network,
          asset: KITE_TESTNET.stablecoin.address,
          amount: "1000000000000000",
          payTo: "0x1111111111111111111111111111111111111111",
          maxTimeoutSeconds: 300,
          extra: {
            name: KITE_TESTNET.stablecoin.eip712Name,
            version: KITE_TESTNET.stablecoin.eip712Version,
          },
          ...overrides,
        },
      ],
    }),
    "utf8",
  ).toString("base64");
}

test("challenge decoder rejects empty, oversized, malformed, and invalid-schema headers and supports base64url", () => {
  assert.throws(() => parsePaymentRequiredHeader(""), /empty/);
  assert.throws(() => parsePaymentRequiredHeader("   "), /empty/);
  assert.throws(
    () => parsePaymentRequiredHeader("A".repeat(32 * 1024 + 1)),
    /exceeds maximum size/,
  );
  assert.throws(
    () => parsePaymentRequiredHeader(Buffer.from("{bad-json").toString("base64")),
    /not valid JSON/,
  );
  assert.throws(
    () =>
      parsePaymentRequiredHeader(
        Buffer.from(JSON.stringify({ x402Version: 2, accepts: [] })).toString("base64"),
      ),
    /Invalid PAYMENT-REQUIRED envelope/,
  );
  assert.throws(
    () =>
      parsePaymentResponseHeader(
        Buffer.from(JSON.stringify(["array-not-object"])).toString("base64"),
      ),
    /must be a JSON object/,
  );

  // Base64URL encoding (without trailing padding) must decode cleanly.
  const b64url = validTestnetHeader()
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const decoded = parsePaymentRequiredHeader(b64url);
  assert.equal(decoded.options[0]?.validForKite, true);
});

test("buildEip3009Authorization enforces clock skew, TTL, zero-payer, and nonce bounds", () => {
  const challenge = parsePaymentRequiredHeader(validTestnetHeader());
  const option = challenge.options[0]!;
  const payer = "0x2222222222222222222222222222222222222222";

  const clamped = buildEip3009Authorization(option, payer, {
    nowSeconds: 10,
    clockSkewSeconds: 60,
    ttlSeconds: 120,
  });
  assert.equal(clamped.message.validAfter, 0n);
  assert.equal(clamped.message.validBefore, 130n);

  assert.throws(
    () => buildEip3009Authorization(option, zeroAddress),
    /zero address/,
  );
  assert.throws(
    () => buildEip3009Authorization(option, payer, { ttlSeconds: 0 }),
    RangeError,
  );
  assert.throws(
    () => buildEip3009Authorization(option, payer, { ttlSeconds: 3601 }),
    RangeError,
  );
  assert.throws(
    () => buildEip3009Authorization(option, payer, { clockSkewSeconds: 601 }),
    RangeError,
  );
  assert.throws(
    () => buildEip3009Authorization(option, payer, { nonce: "0x1234" }),
    /32-byte hex/,
  );
  assert.throws(
    () => buildEip3009Authorization(option, payer, { nowSeconds: -1 }),
    RangeError,
  );
});

test("probe and paid client reject oversized response bodies and redirects safely", async () => {
  const config = loadConfig({ KITE_NETWORK: "testnet" });
  const guard = new SessionBudgetGuard(config);
  const bigBody = "x".repeat(130 * 1024);

  const oversizedFetch: typeof fetch = async () =>
    new Response(bigBody, { status: 200, headers: { "content-type": "text/plain" } });

  await assert.rejects(
    () =>
      executePaidRequest("https://api.example.com/v1/huge", config, guard, {
        fetcher: oversizedFetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    /Response exceeded/,
  );

  // inspectEndpointQuote drains bounded body cleanly (<= 64 KiB cap) without crashing on 402 header.
  const quoteFetch: typeof fetch = async () =>
    new Response(bigBody, {
      status: 402,
      headers: { "payment-required": validTestnetHeader() },
    });
  const report = await inspectEndpointQuote(
    "https://api.example.com/v1/quote",
    config,
    "GET",
    quoteFetch,
    { dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }] },
  );
  assert.equal(report.httpStatus, 402);
  assert.equal(report.challenge?.options[0]?.validForKite, true);

  let seenRedirect: RequestRedirect | undefined;
  const redirectCheckFetch: typeof fetch = async (_input, init) => {
    seenRedirect = init?.redirect;
    throw new TypeError("unexpected redirect");
  };
  await assert.rejects(
    () =>
      inspectEndpointQuote(
        "https://api.example.com/v1/redir",
        config,
        "GET",
        redirectCheckFetch,
        { dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }] },
      ),
    /unexpected redirect/,
  );
  assert.equal(seenRedirect, "error");
});

test("SpendAuditLedger preserves all entries under concurrent appends and exact BigInt totals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kite-ledger-concurrent-"));
  const ledgerPath = join(dir, "concurrent.jsonl");
  try {
    const ledger = new SpendAuditLedger(ledgerPath);
    const total = 25;
    await Promise.all(
      Array.from({ length: total }, (_, idx) =>
        Promise.resolve().then(() =>
          ledger.append({
            kind: "payment_committed",
            network: idx % 2 === 0 ? "eip155:2368" : "eip155:2366",
            tokenSymbol: idx % 2 === 0 ? "pieUSD" : "USDC.e",
            payTo: "0x1111111111111111111111111111111111111111",
            atomicAmount: idx % 2 === 0 ? "1000000000000000" : "2000",
            formattedAmount: idx % 2 === 0 ? "0.001" : "0.002",
            simulated: true,
          }),
        ),
      ),
    );
    const summary = ledger.summarize({ limit: 50 });
    assert.equal(summary.totalEntries, total);
    assert.equal(summary.skippedLines, 0);
    // 13 testnet * 0.001 + 12 mainnet * 0.002 = 0.013 + 0.024 = 0.037
    assert.equal(summary.committedByNetwork["eip155:2368"].amount, "0.013");
    assert.equal(summary.committedByNetwork["eip155:2366"].amount, "0.024");
    assert.equal(summary.totalCommittedUsd, "0.037");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
