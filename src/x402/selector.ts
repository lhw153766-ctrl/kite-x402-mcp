import { resolveKiteNetwork, type KiteCaip2Network } from "../kite/chains.js";
import type {
  PolicyEvaluationResult,
  SessionBudgetGuard,
} from "../policy/budget.js";
import type {
  NormalizedPaymentOption,
  ParsedX402Challenge,
} from "./challenge.js";

export const PAYMENT_SELECTION_STRATEGIES = [
  "cheapest-allowed",
  "preferred-network",
  "first-allowed",
] as const;

export type PaymentSelectionStrategy =
  (typeof PAYMENT_SELECTION_STRATEGIES)[number];

export interface PaymentSelectionOptions {
  readonly strategy?: PaymentSelectionStrategy;
  readonly preferNetwork?: string;
}

export interface EvaluatedPaymentCandidate {
  readonly optionIndex: number;
  readonly option: NormalizedPaymentOption;
  readonly normalizedAmount18: string | null;
  readonly evaluation: PolicyEvaluationResult;
}

export interface PaymentSelectionResult {
  readonly strategy: PaymentSelectionStrategy;
  readonly preferredNetwork?: KiteCaip2Network;
  readonly selectedIndex: number | null;
  readonly selectedOption?: NormalizedPaymentOption;
  readonly selectedEvaluation?: PolicyEvaluationResult;
  readonly candidates: readonly EvaluatedPaymentCandidate[];
  readonly reason: string;
}

function normalizeTo18Decimals(option: NormalizedPaymentOption): bigint | null {
  if (!option.kiteChain) return null;
  try {
    const raw = BigInt(option.atomicAmount);
    if (raw < 0n) return null;
    const scale = 10n ** BigInt(18 - option.kiteChain.stablecoin.decimals);
    return raw * scale;
  } catch {
    return null;
  }
}

function compareCandidates(
  a: { readonly candidate: EvaluatedPaymentCandidate; readonly amount: bigint },
  b: { readonly candidate: EvaluatedPaymentCandidate; readonly amount: bigint },
  strategy: PaymentSelectionStrategy,
  preferredNetwork?: KiteCaip2Network,
): number {
  const aPref =
    preferredNetwork !== undefined &&
    a.candidate.option.kiteChain?.network === preferredNetwork;
  const bPref =
    preferredNetwork !== undefined &&
    b.candidate.option.kiteChain?.network === preferredNetwork;

  if (strategy === "preferred-network") {
    if (aPref !== bPref) return aPref ? -1 : 1;
    if (a.amount !== b.amount) return a.amount < b.amount ? -1 : 1;
    return a.candidate.optionIndex - b.candidate.optionIndex;
  }

  if (strategy === "cheapest-allowed") {
    if (a.amount !== b.amount) return a.amount < b.amount ? -1 : 1;
    if (aPref !== bPref) return aPref ? -1 : 1;
    return a.candidate.optionIndex - b.candidate.optionIndex;
  }

  // "first-allowed": keep advertised order from the server's accepts[] array.
  return a.candidate.optionIndex - b.candidate.optionIndex;
}

/**
 * Evaluates every option in an x402 `PAYMENT-REQUIRED` challenge against
 * `SessionBudgetGuard` and selects the best allowed option using exact BigInt
 * cross-decimal normalization (18-dec pieUSD vs 6-dec USDC.e).
 */
export function selectPaymentOption(
  challenge: ParsedX402Challenge,
  guard: SessionBudgetGuard,
  options: PaymentSelectionOptions = {},
): PaymentSelectionResult {
  const strategy = options.strategy ?? "cheapest-allowed";
  if (!PAYMENT_SELECTION_STRATEGIES.includes(strategy)) {
    throw new Error(
      `Unsupported selection strategy "${strategy}" (expected ${PAYMENT_SELECTION_STRATEGIES.join(", ")})`,
    );
  }

  let preferredNetwork: KiteCaip2Network | undefined;
  if (options.preferNetwork !== undefined && options.preferNetwork.trim() !== "") {
    const resolved = resolveKiteNetwork(options.preferNetwork);
    if (!resolved) {
      throw new Error(
        `Unsupported preferNetwork "${options.preferNetwork}" (expected testnet, mainnet, 2368, 2366, eip155:2368, or eip155:2366)`,
      );
    }
    preferredNetwork = resolved.network;
  }

  const candidates: EvaluatedPaymentCandidate[] = challenge.options.map(
    (option) => {
      const norm = normalizeTo18Decimals(option);
      return {
        optionIndex: option.index,
        option,
        normalizedAmount18: norm !== null ? norm.toString() : null,
        evaluation: guard.evaluateOption(option),
      };
    },
  );

  const allowedEntries = candidates
    .map((candidate) => {
      const amount = candidate.normalizedAmount18
        ? BigInt(candidate.normalizedAmount18)
        : null;
      return { candidate, amount };
    })
    .filter(
      (
        entry,
      ): entry is { readonly candidate: EvaluatedPaymentCandidate; readonly amount: bigint } =>
        entry.candidate.evaluation.allowed && entry.amount !== null,
    );

  if (allowedEntries.length === 0) {
    return {
      strategy,
      ...(preferredNetwork ? { preferredNetwork } : {}),
      selectedIndex: null,
      candidates,
      reason:
        candidates.length === 0
          ? "Challenge did not advertise any payment options"
          : `No allowed payment option found among ${candidates.length} candidate(s)`,
    };
  }

  const sorted = [...allowedEntries].sort((a, b) =>
    compareCandidates(a, b, strategy, preferredNetwork),
  );
  const winner = sorted[0]!.candidate;
  const matchedPreferred =
    preferredNetwork !== undefined &&
    winner.option.kiteChain?.network === preferredNetwork;

  const reason =
    strategy === "first-allowed"
      ? `Selected first policy-allowed option #${winner.optionIndex} (${winner.option.kiteChain?.network})`
      : strategy === "preferred-network"
        ? matchedPreferred
          ? `Selected preferred network option #${winner.optionIndex} (${winner.option.kiteChain?.network})`
          : `Preferred network unavailable; selected cheapest allowed option #${winner.optionIndex} (${winner.option.kiteChain?.network})`
        : `Selected cheapest policy-allowed option #${winner.optionIndex} (${winner.option.formattedAmount ?? winner.option.atomicAmount} ${winner.option.tokenSymbol ?? ""})`.trim();

  return {
    strategy,
    ...(preferredNetwork ? { preferredNetwork } : {}),
    selectedIndex: winner.optionIndex,
    selectedOption: winner.option,
    selectedEvaluation: winner.evaluation,
    candidates,
    reason,
  };
}
