import {
  formatTokenUnits,
  usdToAtomicUnits,
  type KiteCaip2Network,
} from "../kite/chains.js";
import type { RuntimeConfig } from "../config.js";
import type { NormalizedPaymentOption } from "../x402/challenge.js";

export interface PolicyEvaluationResult {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
  readonly evaluatedAtomicAmount: string;
  readonly evaluatedFormattedAmount?: string;
  readonly remainingSessionUsdEstimate: string;
}

/**
 * Stateful, fail-closed spending guard for AI Agent x402 payment authorization.
 * Normalizes every quote into 18-decimal USD-equivalent units internally so 6-decimal
 * mainnet USDC.e and 18-decimal testnet pieUSD share one exact session ledger.
 */
export class SessionBudgetGuard {
  private readonly allowedNetworks: ReadonlySet<KiteCaip2Network>;
  private readonly maxCallNormalized: bigint;
  private readonly sessionBudgetNormalized: bigint;
  private readonly allowedPayTo: ReadonlySet<string>;
  private spentNormalized = 0n;

  constructor(config: RuntimeConfig) {
    this.allowedNetworks = new Set(config.allowedNetworks);
    this.maxCallNormalized = usdToAtomicUnits(config.maxCallUsd, 18);
    this.sessionBudgetNormalized = usdToAtomicUnits(
      config.sessionBudgetUsd,
      18,
    );
    this.allowedPayTo = new Set(
      config.allowedPayTo.map((addr) => addr.toLowerCase()),
    );
  }

  public getRemainingSessionUsd(): string {
    const remaining = this.sessionBudgetNormalized - this.spentNormalized;
    return formatTokenUnits(remaining > 0n ? remaining : 0n, 18);
  }

  public evaluateOption(
    option: NormalizedPaymentOption,
  ): PolicyEvaluationResult {
    const reasons: string[] = [];

    if (!option.validForKite || !option.kiteChain) {
      reasons.push(
        option.warnings.length > 0
          ? `Option failed Kite protocol checks: ${option.warnings.join("; ")}`
          : "Option is not a valid Kite x402 v2 quote",
      );
      return {
        allowed: false,
        reasons,
        evaluatedAtomicAmount: option.atomicAmount,
        evaluatedFormattedAmount: option.formattedAmount,
        remainingSessionUsdEstimate: this.getRemainingSessionUsd(),
      };
    }

    const chain = option.kiteChain;
    if (!this.allowedNetworks.has(chain.network)) {
      reasons.push(
        `Network ${chain.network} (${chain.name}) is blocked by KITE_ALLOWED_NETWORKS`,
      );
    }

    if (
      this.allowedPayTo.size > 0 &&
      !this.allowedPayTo.has(option.payTo.toLowerCase())
    ) {
      reasons.push(
        `Recipient ${option.payTo} is not in KITE_ALLOWED_PAY_TO`,
      );
    }

    const rawUnits = BigInt(option.atomicAmount);
    const scaleFactor = 10n ** BigInt(18 - chain.stablecoin.decimals);
    const normalizedUnits = rawUnits * scaleFactor;

    if (normalizedUnits > this.maxCallNormalized) {
      reasons.push(
        `Quote ${option.formattedAmount ?? option.atomicAmount} ${chain.stablecoin.symbol} exceeds per-call cap of $${formatTokenUnits(this.maxCallNormalized, 18)}`,
      );
    }

    if (this.spentNormalized + normalizedUnits > this.sessionBudgetNormalized) {
      reasons.push(
        `Quote would exceed remaining session budget ($${this.getRemainingSessionUsd()})`,
      );
    }

    return {
      allowed: reasons.length === 0,
      reasons,
      evaluatedAtomicAmount: option.atomicAmount,
      evaluatedFormattedAmount: option.formattedAmount,
      remainingSessionUsdEstimate: this.getRemainingSessionUsd(),
    };
  }
}
