import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { RuntimeConfig } from "../config.js";
import { resolveKiteNetwork } from "../kite/chains.js";
import { SessionBudgetGuard } from "../policy/budget.js";
import { parsePaymentRequiredHeader } from "../x402/challenge.js";
import {
  checkKiteNetworkStatus,
  inspectEndpointQuote,
} from "../x402/probe.js";

export interface McpServerDependencies {
  readonly fetcher?: typeof fetch;
  readonly version?: string;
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
