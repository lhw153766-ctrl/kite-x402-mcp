import http from "node:http";
import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../config.js";
import { KITE_TESTNET } from "../kite/chains.js";
import { SessionBudgetGuard } from "../policy/budget.js";
import { executePaidRequest } from "./client.js";
import {
  EIP3009_TYPES,
  verifyEip3009Signature,
  type PaymentSignatureEnvelope,
} from "./eip3009.js";

export interface MockX402ServerHandle {
  readonly origin: string;
  readonly payTo: `0x${string}`;
  readonly atomicAmount: string;
  readonly close: () => Promise<void>;
}

export interface LocalSimulationReport {
  readonly ok: boolean;
  readonly scope: "local-simulation-only";
  readonly simulated: true;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly ok: boolean }>;
  readonly ledger: ReturnType<SessionBudgetGuard["getLedgerSnapshot"]>;
}

/**
 * Starts an ephemeral loopback HTTP mock server implementing the Kite x402 v2
 * challenge/signature flow purely for local testing and CI self-checks.
 * Generated transaction hashes are synthetic and never touch a live chain.
 */
export async function createLocalMockX402Server(options: {
  readonly payTo?: `0x${string}`;
  readonly atomicAmount?: string;
} = {}): Promise<MockX402ServerHandle> {
  const payTo = options.payTo ?? "0x1111111111111111111111111111111111111111";
  const atomicAmount = options.atomicAmount ?? "1000000000000000"; // 0.001 pieUSD

  const challengeHeader = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: KITE_TESTNET.network,
          asset: KITE_TESTNET.stablecoin.address,
          amount: atomicAmount,
          payTo,
          maxTimeoutSeconds: 300,
          extra: {
            name: KITE_TESTNET.stablecoin.eip712Name,
            version: KITE_TESTNET.stablecoin.eip712Version,
          },
        },
      ],
    }),
    "utf8",
  ).toString("base64");

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sigHeader = req.headers["payment-signature"];

    if (typeof sigHeader !== "string" || !sigHeader.trim()) {
      res.writeHead(402, {
        "content-type": "application/json",
        "payment-required": challengeHeader,
      });
      res.end(
        JSON.stringify({ error: "Payment Required", simulated: true }),
      );
      return;
    }

    let envelope: PaymentSignatureEnvelope;
    try {
      envelope = JSON.parse(
        Buffer.from(sigHeader, "base64").toString("utf8"),
      ) as PaymentSignatureEnvelope;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Malformed PAYMENT-SIGNATURE" }));
      return;
    }

    const auth = envelope.payload?.authorization;
    const valid =
      envelope.x402Version === 2 &&
      envelope.accepted?.network === KITE_TESTNET.network &&
      envelope.accepted?.asset?.toLowerCase() ===
        KITE_TESTNET.stablecoin.address.toLowerCase() &&
      auth?.to?.toLowerCase() === payTo.toLowerCase() &&
      auth?.value === atomicAmount &&
      (await verifyEip3009Signature(
        {
          domain: {
            name: KITE_TESTNET.stablecoin.eip712Name,
            version: KITE_TESTNET.stablecoin.eip712Version,
            chainId: KITE_TESTNET.chainId,
            verifyingContract: KITE_TESTNET.stablecoin.address,
          },
          types: EIP3009_TYPES,
          primaryType: "TransferWithAuthorization",
          message: {
            from: auth.from,
            to: auth.to,
            value: BigInt(auth.value),
            validAfter: BigInt(auth.validAfter),
            validBefore: BigInt(auth.validBefore),
            nonce: auth.nonce,
          },
        },
        envelope.payload.signature as Hex,
      ));

    if (!valid) {
      res.writeHead(402, {
        "content-type": "application/json",
        "payment-required": challengeHeader,
      });
      res.end(JSON.stringify({ error: "Invalid payment signature" }));
      return;
    }

    if (url.pathname === "/v1/fail") {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Simulated upstream 502", simulated: true }));
      return;
    }

    const fakeTx = `0x${randomBytes(32).toString("hex")}`;
    const paymentResponse = Buffer.from(
      JSON.stringify({
        success: true,
        simulated: true,
        transaction: fakeTx,
        network: KITE_TESTNET.network,
        payer: auth.from,
      }),
      "utf8",
    ).toString("base64");

    res.writeHead(200, {
      "content-type": "application/json",
      "payment-response": paymentResponse,
    });
    res.end(
      JSON.stringify({
        ok: true,
        simulated: true,
        path: url.pathname,
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock server failed to bind loopback port");
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    payTo,
    atomicAmount,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Repeatable offline/loopback acceptance check exercising unpaid 402 discovery,
 * dry-run preview, paid EIP-3009 success, and upstream 502 budget rollback.
 */
export async function runLocalSimulation(): Promise<LocalSimulationReport> {
  const checks: Array<{ name: string; ok: boolean }> = [];
  const server = await createLocalMockX402Server();
  const signer = privateKeyToAccount(generatePrivateKey());
  const config = loadConfig({
    KITE_NETWORK: "testnet",
    KITE_ALLOWED_NETWORKS: "testnet",
    KITE_MAX_CALL_USD: "0.01",
    KITE_SESSION_BUDGET_USD: "0.01",
  });
  const guard = new SessionBudgetGuard(config);

  try {
    const unpaid = await executePaidRequest(
      `${server.origin}/v1/ok`,
      config,
      guard,
      { dryRun: true, payerAddress: signer.address, allowPrivateNetwork: true },
    );
    checks.push({
      name: "unpaid_challenge_402_and_dry_run",
      ok:
        unpaid.status === 402 &&
        unpaid.dryRun === true &&
        unpaid.paid === false &&
        unpaid.policyAllowed === true &&
        guard.getLedgerSnapshot().spentUsd === "0" &&
        guard.getLedgerSnapshot().reservedUsd === "0",
    });

    const paid = await executePaidRequest(
      `${server.origin}/v1/ok`,
      config,
      guard,
      { dryRun: false, signer, allowPrivateNetwork: true },
    );
    checks.push({
      name: "paid_success_commits_budget_and_parses_receipt",
      ok:
        paid.status === 200 &&
        paid.paid === true &&
        paid.receipt?.success === true &&
        Boolean(paid.receipt?.explorerTxUrl?.startsWith("https://testnet.kitescan.ai/tx/")) &&
        guard.getLedgerSnapshot().spentUsd === "0.001" &&
        guard.getLedgerSnapshot().reservedUsd === "0",
    });

    const failed = await executePaidRequest(
      `${server.origin}/v1/fail`,
      config,
      guard,
      { dryRun: false, signer, allowPrivateNetwork: true },
    );
    checks.push({
      name: "upstream_502_releases_budget_reservation",
      ok:
        failed.status === 502 &&
        failed.paid === false &&
        guard.getLedgerSnapshot().spentUsd === "0.001" &&
        guard.getLedgerSnapshot().reservedUsd === "0",
    });

    return {
      ok: checks.every((c) => c.ok),
      scope: "local-simulation-only",
      simulated: true,
      checks,
      ledger: guard.getLedgerSnapshot(),
    };
  } finally {
    await server.close();
  }
}
