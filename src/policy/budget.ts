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

export interface BudgetReservation {
  commit: () => void;
  release: () => void;
}

export interface BudgetReservationResult {
  readonly allowed: boolean;
  readonly policy: PolicyEvaluationResult;
  readonly reservation?: BudgetReservation;
}

export interface BudgetLedgerSnapshot {
  readonly spentUsd: string;
  readonly reservedUsd: string;
  readonly remainingUsd: string;
  readonly sessionBudgetUsd: string;
  readonly maxCallUsd: string;
}

/**
 * Stateful, fail-closed spending guard for AI Agent x402 payment authorization.
 * Normalizes every quote into 18-decimal USD-equivalent units internally so 6-decimal
 * mainnet USDC.e and 18-decimal testnet pieUSD share one exact session ledger.
 * Supports atomic in-flight reservations to prevent concurrent double-spending.
 */
export class SessionBudgetGuard {
  private readonly allowedNetworks: ReadonlySet<KiteCaip2Network>;
  private readonly maxCallNormalized: bigint;
  private readonly sessionBudgetNormalized: bigint;
  private readonly allowedPayTo: ReadonlySet<string>;
  private spentNormalized = 0n;
  private reservedNormalized = 0n;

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
    const remaining =
      this.sessionBudgetNormalized -
      this.spentNormalized -
      this.reservedNormalized;
    return formatTokenUnits(remaining > 0n ? remaining : 0n, 18);
  }

  public getLedgerSnapshot(): BudgetLedgerSnapshot {
    return {
      spentUsd: formatTokenUnits(this.spentNormalized, 18),
      reservedUsd: formatTokenUnits(this.reservedNormalized, 18),
      remainingUsd: this.getRemainingSessionUsd(),
      sessionBudgetUsd: formatTokenUnits(this.sessionBudgetNormalized, 18),
      maxCallUsd: formatTokenUnits(this.maxCallNormalized, 18),
    };
  }

  private normalizeOptionAmount(option: NormalizedPaymentOption): bigint {
    const rawUnits = BigInt(option.atomicAmount);
    const scaleFactor = 10n ** BigInt(18 - option.kiteChain!.stablecoin.decimals);
    return rawUnits * scaleFactor;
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

    const normalizedUnits = this.normalizeOptionAmount(option);

    if (normalizedUnits > this.maxCallNormalized) {
      reasons.push(
        `Quote ${option.formattedAmount ?? option.atomicAmount} ${chain.stablecoin.symbol} exceeds per-call cap of $${formatTokenUnits(this.maxCallNormalized, 18)}`,
      );
    }

    if (
      this.spentNormalized + this.reservedNormalized + normalizedUnits >
      this.sessionBudgetNormalized
    ) {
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

  /**
   * Atomically evaluates a payment option and reserves its normalized amount so
   * concurrent requests cannot exceed the session budget. Call `commit()` after
   * verified delivery/settlement or `release()` on failure/cancellation.
   */
  public reserveOption(
    option: NormalizedPaymentOption,
  ): BudgetReservationResult {
    const policy = this.evaluateOption(option);
    if (!policy.allowed || !option.kiteChain) {
      return { allowed: false, policy };
    }

    const normalizedUnits = this.normalizeOptionAmount(option);
    this.reservedNormalized += normalizedUnits;
    let settled = false;

    const reservation: BudgetReservation = {
      commit: () => {
        if (settled) return;
        settled = true;
        this.reservedNormalized -= normalizedUnits;
        this.spentNormalized += normalizedUnits;
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.reservedNormalized -= normalizedUnits;
      },
    };

    return {
      allowed: true,
      policy: {
        ...policy,
        remainingSessionUsdEstimate: this.getRemainingSessionUsd(),
      },
      reservation,
    };
  }
}
