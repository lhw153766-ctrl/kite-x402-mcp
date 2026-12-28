import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { RuntimeConfig } from "../config.js";
import { resolveKiteNetwork } from "../kite/chains.js";
import {
  getKiteWalletBalances,
  verifyKiteStablecoinContract,
  verifyKiteTransactionReceipt,
  type KiteBalanceReaderClient,
  type KiteContractReaderClient,
  type KiteReceiptReaderClient,
} from "../kite/onchain.js";
import { SessionBudgetGuard } from "../policy/budget.js";
import {
  LEDGER_ENTRY_KINDS,
  SpendAuditLedger,
  emptyLedgerSummary,
} from "../policy/ledger.js";
import { parsePaymentRequiredHeader } from "../x402/challenge.js";
import { signEip3009Authorization } from "../x402/eip3009.js";
import {
  PAYMENT_SIGNATURE_HEADER_NAMES,
  buildKpassSessionCommand,
  parsePassportExecutionOutput,
  parsePaymentSignatureHeader,
} from "../x402/passport.js";
import {
  KiteServiceRegistryClient,
  SERVICE_CATEGORIES,
  SERVICE_STATUSES,
  filterDiscoveredServices,
} from "../kite/registry.js";
import {
  checkKiteNetworkStatus,
  inspectEndpointQuote,
} from "../x402/probe.js";
import {
  PAYMENT_SELECTION_STRATEGIES,
  selectPaymentOption,
} from "../x402/selector.js";

export interface McpServerDependencies {
  readonly fetcher?: typeof fetch;
  readonly version?: string;
  readonly registryClient?: KiteServiceRegistryClient;
  readonly balanceClient?: KiteBalanceReaderClient;
  readonly receiptClient?: KiteReceiptReaderClient;
  readonly contractClient?: KiteContractReaderClient;
}

function jsonToolResponse(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Creates a Kite x402 MCP server configured with read-only inspection and
 * budget-policy verification tools.
 */
export function createKiteMcpServer(
  config: RuntimeConfig,
  deps: McpServerDependencies = {},
): McpServer {
  const fetcher = deps.fetcher ?? fetch;
  const registryClient = deps.registryClient ?? new KiteServiceRegistryClient();
  const server = new McpServer({
    name: "kite-x402-mcp",
    version: deps.version ?? "0.1.0",
  });

  server.registerTool(
    "kite_get_network_info",
    {
      title: "Get Kite Network Info",
      description:
        "Returns canonical Kite chain IDs, stablecoin contracts, EIP-712 domains, RPC URL, Facilitator URL, Faucet URL, and KiteScan explorer URL.",
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe(
            "Optional network identifier: testnet, mainnet, 2368, 2366, eip155:2368, or eip155:2366.",
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ network }) => {
      const target = network
        ? resolveKiteNetwork(network)
        : config.defaultNetwork;
      if (!target) {
        return jsonToolResponse(
          {
            error: `Unsupported Kite network "${network}". Expected testnet, mainnet, 2368, 2366, eip155:2368, or eip155:2366.`,
          },
          true,
        );
      }
      return jsonToolResponse({
        chain: target,
        activePolicy: {
          allowedNetworks: config.allowedNetworks,
          maxCallUsd: config.maxCallUsd,
          sessionBudgetUsd: config.sessionBudgetUsd,
          allowedPayTo: config.allowedPayTo,
        },
      });
    },
  );

  server.registerTool(
    "kite_check_testnet_status",
    {
      title: "Check Kite RPC and Facilitator Status",
      description:
        "Performs read-only checks against the configured Kite JSON-RPC endpoint (eth_blockNumber) and Pieverse x402 Facilitator (/supported).",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const status = await checkKiteNetworkStatus(config, fetcher);
      return jsonToolResponse(status, !status.rpcReachable || !status.facilitatorReachable);
    },
  );

  server.registerTool(
    "kite_inspect_x402_challenge",
    {
      title: "Inspect Kite x402 Payment Challenge",
      description:
        "Decodes a Base64 PAYMENT-REQUIRED header or probes an HTTP endpoint (read-only, without signing or paying) and evaluates quotes against the active budget policy.",
      inputSchema: {
        header: z
          .string()
          .optional()
          .describe("Base64-encoded PAYMENT-REQUIRED header value."),
        url: z
          .string()
          .optional()
          .describe("Target HTTP(S) URL to probe when header is omitted."),
        method: z
          .enum(["GET", "POST"])
          .optional()
          .describe("HTTP method for read-only URL probing (default: GET)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ header, url, method }) => {
      try {
        if (header) {
          const challenge = parsePaymentRequiredHeader(header);
          const guard = new SessionBudgetGuard(config);
          const policyEvaluations = challenge.options.map((option) => ({
            optionIndex: option.index,
            evaluation: guard.evaluateOption(option),
          }));
          return jsonToolResponse({
            mode: "header",
            challenge,
            policyEvaluations,
          });
        }
        if (url) {
          const report = await inspectEndpointQuote(
            url,
            config,
            method ?? "GET",
            fetcher,
          );
          return jsonToolResponse({ mode: "url-probe", ...report });
        }
        return jsonToolResponse(
          { error: "Provide either 'header' or 'url' to inspect an x402 challenge." },
          true,
        );
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_discover_services",
    {
      title: "Discover Registered Kite x402 Services",
      description:
        "Fetches and validates service.yaml manifests from gokite-ai/kite-x402-services and filters them by network, status, category, keyword, and maximum USD price.",
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe("Optional network filter (testnet, mainnet, 2368, 2366, eip155:2368, eip155:2366)."),
        status: z
          .enum(SERVICE_STATUSES)
          .optional()
          .describe("Optional lifecycle status filter: draft, testnet, or live."),
        category: z
          .enum(SERVICE_CATEGORIES)
          .optional()
          .describe("Optional service category filter."),
        query: z
          .string()
          .optional()
          .describe("Optional case-insensitive keyword filter across names, descriptions, tags, and endpoints."),
        maxPriceUsd: z
          .string()
          .optional()
          .describe("Optional maximum endpoint price in USD (exact BigInt comparison)."),
        commit: z
          .string()
          .optional()
          .describe("Optional full 40-character Git SHA to pin the registry snapshot."),
        forceRefresh: z
          .boolean()
          .optional()
          .describe("Bypass the in-memory TTL cache and refresh from GitHub."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ network, status, category, query, maxPriceUsd, commit, forceRefresh }) => {
      try {
        const snapshot = await registryClient.fetchSnapshot({
          commit,
          forceRefresh,
          timeoutMs: config.httpTimeoutMs,
          githubToken: process.env.GITHUB_TOKEN,
          fetcher,
        });
        const matched = filterDiscoveredServices(snapshot.services, {
          network,
          status,
          category,
          query,
          maxPriceUsd,
        });
        return jsonToolResponse({
          repository: snapshot.repository,
          commit: snapshot.commit,
          fetchedAt: snapshot.fetchedAt,
          cached: snapshot.cached,
          totalRegistered: snapshot.services.length,
          matchedCount: matched.length,
          services: matched,
          validationErrors: snapshot.errors,
        });
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_prepare_eip3009_payment",
    {
      title: "Prepare Kite EIP-3009 Authorization (Dry Run)",
      description:
        "Evaluates a PAYMENT-REQUIRED header against the active budget policy and builds an unsigned EIP-712 TransferWithAuthorization preview without accepting private keys or executing payments.",
      inputSchema: {
        header: z
          .string()
          .describe("Base64-encoded PAYMENT-REQUIRED header value."),
        payerAddress: z
          .string()
          .describe("Payer EVM address (0x...) used in the unsigned authorization preview."),
        optionIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Payment option index from accepts[] (default: 0)."),
        ttlSeconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .describe("Authorization TTL in seconds (1-3600)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ header, payerAddress, optionIndex, ttlSeconds }) => {
      try {
        const challenge = parsePaymentRequiredHeader(header);
        const index = optionIndex ?? 0;
        const option = challenge.options[index];
        if (!option) {
          return jsonToolResponse(
            {
              error: `Option index ${index} out of range (challenge has ${challenge.options.length} option(s)).`,
            },
            true,
          );
        }
        const guard = new SessionBudgetGuard(config);
        const prepared = await signEip3009Authorization(option, guard, {
          payerAddress,
          dryRun: true,
          authorization: ttlSeconds !== undefined ? { ttlSeconds } : undefined,
        });
        return jsonToolResponse({
          optionIndex: index,
          allowed: prepared.allowed,
          dryRun: prepared.dryRun,
          signed: prepared.signed,
          policy: prepared.policy,
          ...(prepared.preview ? { typedDataPreview: prepared.preview } : {}),
        });
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_get_spend_ledger",
    {
      title: "Get Kite Spend Audit Ledger Summary",
      description:
        "Reads the configured JSONL spend audit ledger (KITE_LEDGER_PATH) and returns redacted records plus exact per-network committed totals without exposing secrets or signatures.",
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe("Optional network filter (testnet, mainnet, 2368, 2366, eip155:2368, eip155:2366)."),
        kind: z
          .enum(LEDGER_ENTRY_KINDS)
          .optional()
          .describe("Optional event kind filter."),
        includeSimulated: z
          .boolean()
          .optional()
          .describe("Whether to include simulated/mock entries (default: true)."),
        limit: z
          .number()
          .int()
          .min(0)
          .max(200)
          .optional()
          .describe("Maximum number of most recent entries to return (default: 50)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ network, kind, includeSimulated, limit }) => {
      try {
        if (!config.ledgerPath) {
          return jsonToolResponse(emptyLedgerSummary());
        }
        const ledger = new SpendAuditLedger(config.ledgerPath);
        const summary = ledger.summarize({
          network,
          kind,
          includeSimulated,
          limit,
        });
        return jsonToolResponse(summary);
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_get_wallet_balances",
    {
      title: "Get Kite Wallet Balances",
      description:
        "Reads native KITE balance and canonical x402 stablecoin balance (pieUSD on Testnet / USDC.e on Mainnet) for an address without private keys.",
      inputSchema: {
        address: z.string().describe("EVM wallet address (0x...)."),
        network: z
          .string()
          .optional()
          .describe("Optional network identifier (defaults to configured KITE_NETWORK)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ address, network }) => {
      try {
        const chain = network
          ? resolveKiteNetwork(network)
          : config.defaultNetwork;
        if (!chain) {
          return jsonToolResponse({ error: `Unsupported Kite network "${network}".` }, true);
        }
        const report = await getKiteWalletBalances(address, chain, {
          rpcUrl: !network ? config.rpcUrl : undefined,
          timeoutMs: config.httpTimeoutMs,
          client: deps.balanceClient,
        });
        return jsonToolResponse(report);
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_verify_receipt",
    {
      title: "Verify Kite Transaction Receipt",
      description:
        "Fetches an on-chain Kite transaction receipt, extracts canonical stablecoin Transfer events (ignoring spoofed tokens), and optionally verifies recipient/amount.",
      inputSchema: {
        txHash: z.string().describe("32-byte transaction hash (0x...)."),
        network: z
          .string()
          .optional()
          .describe("Optional network identifier (defaults to configured KITE_NETWORK)."),
        expectedPayTo: z
          .string()
          .optional()
          .describe("Optional expected recipient EVM address."),
        expectedMinAtomicAmount: z
          .string()
          .optional()
          .describe("Optional minimum expected atomic transfer amount."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ txHash, network, expectedPayTo, expectedMinAtomicAmount }) => {
      try {
        const chain = network
          ? resolveKiteNetwork(network)
          : config.defaultNetwork;
        if (!chain) {
          return jsonToolResponse({ error: `Unsupported Kite network "${network}".` }, true);
        }
        const report = await verifyKiteTransactionReceipt(txHash, chain, {
          expectedPayTo,
          expectedMinAtomicAmount,
          rpcUrl: !network ? config.rpcUrl : undefined,
          timeoutMs: config.httpTimeoutMs,
          client: deps.receiptClient,
        });
        return jsonToolResponse(report);
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_inspect_payment_envelope",
    {
      title: "Inspect Payment Envelope or Passport Output",
      description:
        "Redacts and validates a PAYMENT-SIGNATURE / legacy X-PAYMENT header, reconciles `kpass session execute --output json` output, or builds a read-only `kpass` command preview without executing payments or echoing secrets.",
      inputSchema: {
        paymentSignatureHeader: z
          .string()
          .optional()
          .describe("Base64 PAYMENT-SIGNATURE or legacy X-PAYMENT header value."),
        headerName: z
          .enum(PAYMENT_SIGNATURE_HEADER_NAMES)
          .optional()
          .describe("Header name for paymentSignatureHeader (default: PAYMENT-SIGNATURE)."),
        passportOutputJson: z
          .string()
          .optional()
          .describe("Raw JSON output emitted by `kpass session execute --output json`."),
        kpassUrl: z
          .string()
          .optional()
          .describe("Target URL to generate a read-only `kpass session execute` command preview."),
        kpassSessionId: z
          .string()
          .optional()
          .describe("Approved Passport session ID for the command preview."),
        kpassMethod: z
          .enum(["GET", "POST"])
          .optional()
          .describe("HTTP method for the `kpass` command preview (default: GET)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({
      paymentSignatureHeader,
      headerName,
      passportOutputJson,
      kpassUrl,
      kpassSessionId,
      kpassMethod,
    }) => {
      try {
        if (paymentSignatureHeader) {
          return jsonToolResponse({
            mode: "payment-header",
            summary: parsePaymentSignatureHeader(
              paymentSignatureHeader,
              headerName ?? "PAYMENT-SIGNATURE",
            ),
          });
        }
        if (passportOutputJson) {
          return jsonToolResponse({
            mode: "passport-reconcile",
            summary: parsePassportExecutionOutput(passportOutputJson),
          });
        }
        if (kpassUrl && kpassSessionId) {
          const preview = await buildKpassSessionCommand({
            url: kpassUrl,
            sessionId: kpassSessionId,
            method: kpassMethod ?? "GET",
            allowPrivateNetwork: Boolean(config.allowPrivateUrls),
          });
          return jsonToolResponse({ mode: "kpass-command-preview", preview });
        }
        return jsonToolResponse(
          {
            error:
              "Provide 'paymentSignatureHeader', 'passportOutputJson', or both 'kpassUrl' and 'kpassSessionId'.",
          },
          true,
        );
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_select_payment_option",
    {
      title: "Select Optimal Kite x402 Payment Option",
      description:
        "Evaluates all accepts[] options in a Base64 PAYMENT-REQUIRED header against SessionBudgetGuard using exact BigInt cross-decimal normalization (18-dec pieUSD vs 6-dec USDC.e) and selects the best allowed option.",
      inputSchema: {
        header: z
          .string()
          .describe("Base64-encoded PAYMENT-REQUIRED header value."),
        strategy: z
          .enum(PAYMENT_SELECTION_STRATEGIES)
          .optional()
          .describe("Selection strategy: cheapest-allowed (default), preferred-network, or first-allowed."),
        preferNetwork: z
          .string()
          .optional()
          .describe("Optional Kite network preference (testnet, mainnet, 2368, 2366, eip155:2368, eip155:2366)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ header, strategy, preferNetwork }) => {
      try {
        const challenge = parsePaymentRequiredHeader(header);
        const guard = new SessionBudgetGuard(config);
        const selection = selectPaymentOption(challenge, guard, {
          strategy,
          preferNetwork,
        });
        return jsonToolResponse(selection);
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  server.registerTool(
    "kite_verify_stablecoin_contract",
    {
      title: "Verify Kite Canonical Stablecoin Contract",
      description:
        "Checks read-only that the connected RPC chainId and canonical stablecoin contract (pieUSD on Testnet / USDC.e on Mainnet) match expected bytecode, symbol, and decimals.",
      inputSchema: {
        network: z
          .string()
          .optional()
          .describe("Optional network identifier (defaults to configured KITE_NETWORK)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ network }) => {
      try {
        const chain = network
          ? resolveKiteNetwork(network)
          : config.defaultNetwork;
        if (!chain) {
          return jsonToolResponse({ error: `Unsupported Kite network "${network}".` }, true);
        }
        const report = await verifyKiteStablecoinContract(chain, {
          rpcUrl: !network ? config.rpcUrl : undefined,
          timeoutMs: config.httpTimeoutMs,
          client: deps.contractClient,
        });
        return jsonToolResponse(report, !report.ok);
      } catch (err) {
        return jsonToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          true,
        );
      }
    },
  );

  return server;
}

/**
 * Starts the Kite x402 MCP server over standard input/output.
 */
export async function startStdioMcpServer(
  config: RuntimeConfig,
  deps: McpServerDependencies = {},
): Promise<void> {
  const server = createKiteMcpServer(config, deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
