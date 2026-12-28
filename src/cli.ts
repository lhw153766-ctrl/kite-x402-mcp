#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { loadConfig, validateConfig } from "./config.js";
import { resolveKiteNetwork } from "./kite/chains.js";
import {
  getKiteWalletBalances,
  verifyKiteStablecoinContract,
  verifyKiteTransactionReceipt,
} from "./kite/onchain.js";
import {
  KiteServiceRegistryClient,
  SERVICE_CATEGORIES,
  SERVICE_STATUSES,
  filterDiscoveredServices,
  type ServiceCategory,
  type ServiceStatus,
} from "./kite/registry.js";
import { SessionBudgetGuard } from "./policy/budget.js";
import { SpendAuditLedger, emptyLedgerSummary } from "./policy/ledger.js";
import { parsePaymentRequiredHeader } from "./x402/challenge.js";
import { signEip3009Authorization } from "./x402/eip3009.js";
import { runLocalSimulation } from "./x402/mock-server.js";
import {
  PAYMENT_SIGNATURE_HEADER_NAMES,
  parsePassportExecutionOutput,
  parsePaymentSignatureHeader,
  type PaymentSignatureHeaderName,
} from "./x402/passport.js";
import {
  checkKiteNetworkStatus,
  inspectEndpointQuote,
} from "./x402/probe.js";
import {
  PAYMENT_SELECTION_STRATEGIES,
  selectPaymentOption,
  type PaymentSelectionStrategy,
} from "./x402/selector.js";
import { startStdioMcpServer } from "./mcp/server.js";

// Load .env silently so stdio MCP transport stdout is never polluted.
dotenv.config({ quiet: true });

function readPackageVersion(): string {
  try {
    const pkgRaw = readFileSync(
      new URL("../package.json", import.meta.url),
      "utf8",
    );
    const pkg = JSON.parse(pkgRaw) as { version?: string };
    return pkg.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function printHelp(): void {
  console.log(`Usage: kite-x402-mcp [command|options]

Commands:
  serve                        Start the MCP server over stdio
  doctor [--offline] [--json]  Run config, simulation, ledger, and optional network checks

Options:
  --help                       Show this help message
  --version                    Show package version
  --check-config [--json]      Validate configuration offline
  --ledger [--ledger-path P]   Show redacted spend ledger summary
  --limit <n>                  Max ledger entries to return (default: 50)
  --simulate-local [--json]    Run loopback simulated x402 acceptance check
  --check-network [--json]     Probe Kite RPC and Pieverse Facilitator status
  --verify-contract            Verify RPC chainId and canonical stablecoin contract
  --print-mcp-config [--json]  Print ready-to-paste MCP client config (no secrets)
  --balance <0xAddress>        Read native KITE & stablecoin balances (read-only)
  --verify-tx <0xHash>         Verify Kite receipt & canonical Transfer logs
  --pay-to <0xAddress>         Expected recipient for --verify-tx
  --min-amount <atomic>        Minimum atomic transfer amount for --verify-tx
  --discover-services          Fetch & validate gokite-ai/kite-x402-services
  --network <id>               Network filter for --discover-services
  --status <draft|testnet|live> Status filter for --discover-services
  --category <name>            Category filter for --discover-services
  --query <text>               Keyword filter for --discover-services
  --max-price-usd <amount>     Max endpoint price filter for --discover-services
  --inspect-header <b64>       Decode and policy-check a PAYMENT-REQUIRED header
  --select-option <b64>        Select optimal allowed option across accepts[]
  --strategy <name>            cheapest-allowed, preferred-network, or first-allowed
  --prefer-network <id>        Preferred Kite network for --select-option
  --inspect-payment-header <b64> Redact and validate PAYMENT-SIGNATURE / X-PAYMENT
  --header-name <name>         Header name (PAYMENT-SIGNATURE or X-PAYMENT)
  --passport-reconcile <json>  Redact and reconcile kpass session JSON output
  --prepare-payment <b64>      Build an unsigned EIP-3009 dry-run preview
  --payer <0xAddress>          Payer address for --prepare-payment
  --option-index <n>           accepts[] option index (default: 0)
  --ttl-seconds <n>            Authorization TTL in seconds (1-3600)
  --inspect-url <url>          Read-only probe of an x402 endpoint quote
  --method <GET|POST>          HTTP method for --inspect-url (default: GET)
  --json                       Output machine-readable JSON`);
}

function outputResult(payload: unknown, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(payload);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");

  if (args.length === 0 || args.includes("--help")) {
    printHelp();
    return;
  }

  if (args.includes("--version")) {
    console.log(readPackageVersion());
    return;
  }

  if (args.includes("--simulate-local")) {
    const report = await runLocalSimulation();
    outputResult(report, asJson);
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--check-config")) {
    const validation = validateConfig(process.env);
    if (!validation.ok) {
      outputResult(validation, asJson);
      process.exitCode = 1;
      return;
    }
    outputResult(
      {
        ok: true,
        network: validation.config!.defaultNetwork.network,
        allowedNetworks: validation.config!.allowedNetworks,
        maxCallUsd: validation.config!.maxCallUsd,
        sessionBudgetUsd: validation.config!.sessionBudgetUsd,
        warnings: validation.warnings,
      },
      asJson,
    );
    return;
  }

  if (args[0] === "doctor" || args.includes("--doctor")) {
    const offline = args.includes("--offline");
    const validation = validateConfig(process.env);
    const warnings: string[] = [...validation.warnings];
    const simulation = await runLocalSimulation();
    let ledgerCheck: {
      ok: boolean;
      configured: boolean;
      totalEntries?: number;
      skippedLines?: number;
      error?: string;
    } = { ok: true, configured: false };
    let networkCheck: Awaited<ReturnType<typeof checkKiteNetworkStatus>> | { skipped: true } = {
      skipped: true,
    };
    let contractCheck:
      | Awaited<ReturnType<typeof verifyKiteStablecoinContract>>
      | { skipped: true } = { skipped: true };
    let networkOk = true;
    let contractOk = true;

    if (validation.ok && validation.config) {
      if (validation.config.ledgerPath) {
        try {
          const summary = new SpendAuditLedger(validation.config.ledgerPath).summarize({ limit: 0 });
          ledgerCheck = {
            ok: true,
            configured: true,
            totalEntries: summary.totalEntries,
            skippedLines: summary.skippedLines,
          };
          if (summary.skippedLines > 0) {
            warnings.push(`Spend ledger skipped ${summary.skippedLines} invalid line(s).`);
          }
        } catch (err) {
          ledgerCheck = {
            ok: false,
            configured: true,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
      if (!offline) {
        const [status, contract] = await Promise.all([
          checkKiteNetworkStatus(validation.config),
          verifyKiteStablecoinContract(validation.config.defaultNetwork, {
            rpcUrl: validation.config.rpcUrl,
            timeoutMs: validation.config.httpTimeoutMs,
          }).catch((err) => ({
            ok: false as const,
            network: validation.config!.defaultNetwork.network,
            expectedChainId: validation.config!.defaultNetwork.chainId,
            actualChainId: 0,
            chainIdMatched: false,
            blockNumber: "0",
            tokenAddress: validation.config!.defaultNetwork.stablecoin.address,
            bytecodePresent: false,
            expectedSymbol: validation.config!.defaultNetwork.stablecoin.symbol,
            symbolMatched: false,
            expectedDecimals: validation.config!.defaultNetwork.stablecoin.decimals,
            decimalsMatched: false,
            issues: [err instanceof Error ? err.message : String(err)],
          })),
        ]);
        networkCheck = status;
        contractCheck = contract;
        networkOk = status.rpcReachable;
        contractOk = contract.ok;
        if (!status.facilitatorReachable) {
          warnings.push(
            `Facilitator check unreachable (${status.facilitatorError ?? "unknown error"}).`,
          );
        } else if (!status.networkSupportedByFacilitator) {
          warnings.push(
            `Facilitator did not advertise support for ${status.network}.`,
          );
        }
      }
    }

    const ok = validation.ok && simulation.ok && ledgerCheck.ok && networkOk && contractOk;
    outputResult(
      {
        ok,
        offline,
        nodeVersion: process.version,
        config: {
          ok: validation.ok,
          network: validation.config?.defaultNetwork.network,
          allowedNetworks: validation.config?.allowedNetworks,
          errors: validation.errors,
        },
        localSimulation: {
          ok: simulation.ok,
          scope: simulation.scope,
          checks: simulation.checks,
        },
        ledger: ledgerCheck,
        network: networkCheck,
        contract: contractCheck,
        warnings,
      },
      asJson,
    );
    if (!ok) {
      process.exitCode = 1;
    }
    return;
  }

  const config = loadConfig(process.env);

  if (args.includes("--ledger")) {
    const ledgerPath = getFlagValue(args, "--ledger-path") ?? config.ledgerPath;
    const network = getFlagValue(args, "--network");
    const rawLimit = getFlagValue(args, "--limit");
    const limit = rawLimit !== undefined ? Number(rawLimit) : 50;
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new Error("--limit must be a non-negative integer");
    }
    if (!ledgerPath) {
      outputResult(emptyLedgerSummary(), asJson);
      return;
    }
    const ledger = new SpendAuditLedger(ledgerPath);
    outputResult(ledger.summarize({ network, limit }), asJson);
    return;
  }

  if (args.includes("--print-mcp-config")) {
    const cliEntry = fileURLToPath(import.meta.url).replace(/\\/g, "/");
    const env: Record<string, string> = {
      KITE_NETWORK: config.defaultNetwork.name,
      KITE_ALLOWED_NETWORKS: config.allowedNetworks.join(","),
      KITE_MAX_CALL_USD: config.maxCallUsd,
      KITE_SESSION_BUDGET_USD: config.sessionBudgetUsd,
      KITE_ALLOW_PRIVATE_URLS: String(Boolean(config.allowPrivateUrls)),
    };
    if (config.allowedPayTo.length > 0) {
      env.KITE_ALLOWED_PAY_TO = config.allowedPayTo.join(",");
    }
    if (config.ledgerPath) {
      env.KITE_LEDGER_PATH = config.ledgerPath;
    }
    outputResult(
      {
        mcpServers: {
          "kite-x402": {
            command: "node",
            args: [cliEntry, "serve"],
            env,
          },
        },
      },
      true,
    );
    return;
  }

  if (args.includes("--verify-contract")) {
    const network = getFlagValue(args, "--network");
    const chain = network ? resolveKiteNetwork(network) : config.defaultNetwork;
    if (!chain) {
      throw new Error(`Unsupported --network "${network}"`);
    }
    const report = await verifyKiteStablecoinContract(chain, {
      rpcUrl: !network ? config.rpcUrl : undefined,
      timeoutMs: config.httpTimeoutMs,
    });
    outputResult(report, asJson);
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--check-network")) {
    const status = await checkKiteNetworkStatus(config);
    outputResult(status, asJson);
    if (!status.rpcReachable || !status.facilitatorReachable) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--balance")) {
    const address = getFlagValue(args, "--balance")!;
    const network = getFlagValue(args, "--network");
    const chain = network ? resolveKiteNetwork(network) : config.defaultNetwork;
    if (!chain) {
      throw new Error(`Unsupported --network "${network}"`);
    }
    const report = await getKiteWalletBalances(address, chain, {
      rpcUrl: !network ? config.rpcUrl : undefined,
      timeoutMs: config.httpTimeoutMs,
    });
    outputResult(report, asJson);
    return;
  }

  if (args.includes("--verify-tx")) {
    const txHash = getFlagValue(args, "--verify-tx")!;
    const network = getFlagValue(args, "--network");
    const expectedPayTo = getFlagValue(args, "--pay-to");
    const expectedMinAtomicAmount = getFlagValue(args, "--min-amount");
    const chain = network ? resolveKiteNetwork(network) : config.defaultNetwork;
    if (!chain) {
      throw new Error(`Unsupported --network "${network}"`);
    }
    const report = await verifyKiteTransactionReceipt(txHash, chain, {
      expectedPayTo,
      expectedMinAtomicAmount,
      rpcUrl: !network ? config.rpcUrl : undefined,
      timeoutMs: config.httpTimeoutMs,
    });
    outputResult(report, asJson);
    if (!report.found || report.settlementMatched === false) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--discover-services")) {
    const network = getFlagValue(args, "--network");
    const status = getFlagValue(args, "--status");
    if (status && !SERVICE_STATUSES.includes(status as ServiceStatus)) {
      throw new Error(
        `Invalid --status "${status}" (expected ${SERVICE_STATUSES.join(", ")})`,
      );
    }
    const category = getFlagValue(args, "--category");
    if (category && !SERVICE_CATEGORIES.includes(category as ServiceCategory)) {
      throw new Error(
        `Invalid --category "${category}" (expected ${SERVICE_CATEGORIES.join(", ")})`,
      );
    }
    const query = getFlagValue(args, "--query");
    const maxPriceUsd = getFlagValue(args, "--max-price-usd");
    const registry = new KiteServiceRegistryClient();
    const snapshot = await registry.fetchSnapshot({
      timeoutMs: config.httpTimeoutMs,
      githubToken: process.env.GITHUB_TOKEN,
    });
    const matched = filterDiscoveredServices(snapshot.services, {
      network,
      status: status as ServiceStatus | undefined,
      category: category as ServiceCategory | undefined,
      query,
      maxPriceUsd,
    });
    outputResult(
      {
        repository: snapshot.repository,
        commit: snapshot.commit,
        fetchedAt: snapshot.fetchedAt,
        totalRegistered: snapshot.services.length,
        matchedCount: matched.length,
        services: matched,
        validationErrors: snapshot.errors,
      },
      asJson,
    );
    return;
  }

  if (args.includes("--prepare-payment")) {
    const header = getFlagValue(args, "--prepare-payment")!;
    const payerAddress = getFlagValue(args, "--payer");
    if (!payerAddress) {
      throw new Error("--payer <0xAddress> is required for --prepare-payment");
    }
    const rawIdx = getFlagValue(args, "--option-index");
    const optionIndex = rawIdx !== undefined ? Number(rawIdx) : 0;
    if (!Number.isSafeInteger(optionIndex) || optionIndex < 0) {
      throw new Error("--option-index must be a non-negative integer");
    }
    const rawTtl = getFlagValue(args, "--ttl-seconds");
    const ttlSeconds = rawTtl !== undefined ? Number(rawTtl) : undefined;
    const challenge = parsePaymentRequiredHeader(header);
    const option = challenge.options[optionIndex];
    if (!option) {
      throw new Error(
        `Option index ${optionIndex} out of range (${challenge.options.length} option(s))`,
      );
    }
    const guard = new SessionBudgetGuard(config);
    const prepared = await signEip3009Authorization(option, guard, {
      payerAddress,
      dryRun: true,
      authorization: ttlSeconds !== undefined ? { ttlSeconds } : undefined,
    });
    outputResult(
      {
        optionIndex,
        allowed: prepared.allowed,
        dryRun: prepared.dryRun,
        signed: prepared.signed,
        policy: prepared.policy,
        ...(prepared.preview ? { typedDataPreview: prepared.preview } : {}),
      },
      asJson,
    );
    if (!prepared.allowed) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--inspect-payment-header")) {
    const header = getFlagValue(args, "--inspect-payment-header")!;
    const rawHeaderName = getFlagValue(args, "--header-name") ?? "PAYMENT-SIGNATURE";
    if (
      !PAYMENT_SIGNATURE_HEADER_NAMES.includes(
        rawHeaderName as PaymentSignatureHeaderName,
      )
    ) {
      throw new Error(
        `Invalid --header-name "${rawHeaderName}" (expected ${PAYMENT_SIGNATURE_HEADER_NAMES.join(" or ")})`,
      );
    }
    const summary = parsePaymentSignatureHeader(
      header,
      rawHeaderName as PaymentSignatureHeaderName,
    );
    outputResult(summary, asJson);
    if (!summary.validForKite) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--passport-reconcile")) {
    const rawJson = getFlagValue(args, "--passport-reconcile")!;
    const summary = parsePassportExecutionOutput(rawJson);
    outputResult(summary, asJson);
    if (summary.warnings.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--select-option")) {
    const header = getFlagValue(args, "--select-option")!;
    const rawStrategy = getFlagValue(args, "--strategy") ?? "cheapest-allowed";
    if (
      !PAYMENT_SELECTION_STRATEGIES.includes(
        rawStrategy as PaymentSelectionStrategy,
      )
    ) {
      throw new Error(
        `Invalid --strategy "${rawStrategy}" (expected ${PAYMENT_SELECTION_STRATEGIES.join(", ")})`,
      );
    }
    const preferNetwork = getFlagValue(args, "--prefer-network");
    const challenge = parsePaymentRequiredHeader(header);
    const guard = new SessionBudgetGuard(config);
    const selection = selectPaymentOption(challenge, guard, {
      strategy: rawStrategy as PaymentSelectionStrategy,
      preferNetwork,
    });
    outputResult(selection, asJson);
    if (selection.selectedIndex === null) {
      process.exitCode = 1;
    }
    return;
  }

  if (args.includes("--inspect-header")) {
    const header = getFlagValue(args, "--inspect-header")!;
    const challenge = parsePaymentRequiredHeader(header);
    const guard = new SessionBudgetGuard(config);
    const policyEvaluations = challenge.options.map((option) => ({
      optionIndex: option.index,
      evaluation: guard.evaluateOption(option),
    }));
    outputResult({ challenge, policyEvaluations }, asJson);
    return;
  }

  if (args.includes("--inspect-url")) {
    const url = getFlagValue(args, "--inspect-url")!;
    const rawMethod = getFlagValue(args, "--method") ?? "GET";
    if (rawMethod !== "GET" && rawMethod !== "POST") {
      throw new Error("--method must be GET or POST");
    }
    const report = await inspectEndpointQuote(url, config, rawMethod);
    outputResult(report, asJson);
    return;
  }

  if (args[0] === "serve") {
    await startStdioMcpServer(config, { version: readPackageVersion() });
    return;
  }

  throw new Error(`Unknown command or arguments: ${args.join(" ")}. Run --help for usage.`);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ok: false, error: message }));
  } else {
    console.error(`Error: ${message}`);
  }
  process.exitCode = 1;
});
