import { Gas } from "./unit.types";

/**
 * Gas budgets the relayer prices each on-chain action at (EvmQuoteService) AND caps the
 * broadcast at (EVMChainService.writeWithGasCap). One module so quote and cap cannot drift:
 * the fee a user pre-pays is derived from these numbers, and the relayer refuses to sign a
 * transaction whose gas estimate exceeds `budget × relay_gas_cap_multiplier`.
 *
 * Why the cap exists: PrivacyPoolRelay pays native recipients with Solady `safeTransferETH`,
 * which forwards all remaining gas. A recipient contract whose `receive()` spins until gas
 * runs out makes `eth_estimateGas` return ~the block limit; without a cap viem would put
 * that on the transaction and the relayer would pay ~45× the priced gas for a fixed fee.
 */
/*
 * Calibration (2026-09-25): execution gas of every relayed op on our PoolVaults, prod (mainnet,
 * BSC) + testing stacks (mainnet, Optimism, Arbitrum), 185 relays, collected with
 * `scripts/relay-gas-samples.ts`. Budgets are the observed p90 for the ONE-input-note case,
 * rounded up. The quote does not know the input-note count (each extra input adds ~170-250k),
 * keystore registration, or same- vs cross-chain, so where two variants share a quote the
 * budget covers the more expensive one. Re-run the sampler and `scripts/relayer-profitability.ts`
 * after contract or circuit changes.
 *
 *   op (1 input)                     p50     p90     max     budget
 *   shielded transfer                799k    835k    874k    850k
 *   relay (plain)                    737k    764k    764k    } 1,050k (quote can't tell them apart)
 *   registerAndRelay                 956k   1044k   1044k    }
 *   PPRouter yield withdraw         1046k   1085k   1085k   } 1,300k (see 2026-11-19 below)
 *   PPRouter ppETH (native unwrap)  1181k   1209k   1251k   }
 *   RelaySwaps same-chain           1421k   1740k   2229k   } 1,750k
 *   RelaySwaps cross-chain           978k   1417k   1834k   }
 *   executeUnwrapped (same-chain)   2038k   2157k   2157k   1,750k + 450k unwrap surcharge
 *   relayBatch, per item (4 items)   611k    —       —        650k
 *
 * Recalibration (2026-11-19): the 2026-09-25 PPRouter sample was ppUSDC/ppUSDT only. The ppETH
 * router (WETH underlying, Aave redeem + WETH unwrap to native) measured 1,145k-1,251k across 45
 * mainnet prod withdrawals (row above), so the 1,100k budget under-priced every ppETH withdrawal
 * and the relayer lost gas on each one. The quote cannot tell the yield-share routers apart, so
 * the budget covers the more expensive path (ppUSDC/ppUSDT now overpay by ~200k).
 *
 * Recalibration (2026-11-19, `scripts/relay-gas-samples.ts --stacks prod`, 6 prod chains incl.
 * OP/Base/Arbitrum/Robinhood): one-input gas per op is about the same on every chain; what moves
 * it is the INPUT-NOTE COUNT (~+200-260k per extra input). Base's refused ppRouter withdrawals
 * (1.46-1.49M) were multi-input proofs priced as one input. So the quote now takes `inputs` and
 * adds `extraInput` per extra note (now withNotes, with `extraOutput` per extra output). One-input budgets that measured short were raised:
 * shielded transfer 850k → 950k (mainnet p90 896k, max 935k), relay 1.05M → 1.17M
 * (registerAndRelay p90 1149k, max 1162k), unwrap surcharge 450k → 550k. Table above is the
 * 2026-09-25 sample and predates these changes.
 *
 * ESTIMATE UNITS (2026-11-22): every budget below is in `eth_estimateGas` units, not receipt
 * `gasUsed`. The broadcast cap and the strict fee check (assertFeeCoversGas) compare against the
 * estimate, which runs above gasUsed by refunds and the 63/64 reserve: ~1.02× for transfers and
 * plain relays, ~1.08× (max 1.11×) for PPRouter withdrawals, ~1.13× (max 1.25×) for swaps. The
 * gasUsed-calibrated budgets refused ~31% of 1-input mainnet yield withdrawals in prod
 * (2026-11-20..22 logs). Recalibrated from 1303 prod relays re-estimated at their parent block:
 * each one-input budget is the sample's estimate max plus ~3-4%, so a small gas-price rise after
 * the quote does not refuse a relay that sits at the top of its range.
 */
export const RELAY_GAS_BUDGET = {
    /// Shielded transfer: PoolVault.transact with the relayer as processor (1 input, 2 outputs).
    /// 990k: 1-input/2-output estimate p95 920k / max 953k (2026-11-22, 209 prod transfers).
    shieldedTransfer: Gas(990_000n),
    /// Single withdrawal through PrivacyPoolRelay.relay / registerAndRelay / relayAndAnnounce.
    /// Covers registerAndRelay (keystore registration + relay, ~1.04M at p90): the withdrawal
    /// quote cannot tell the two apart, and a plain relay (~0.76M at p90) priced here only
    /// overpays; the reverse under-prices every registering withdrawal.
    /// 1.22M: registerAndRelay 1-input estimate p95 1178k / max 1183k (2026-11-22 sample).
    relay: Gas(1_220_000n),
    /// Per-item budget of a relayBatch (N transacts in one call share the call overhead).
    /// 680k: no batch relays in the sample; 650k gasUsed calibration + the transfer-path
    /// estimate overshoot (~1.04× max), rounded up.
    relayBatchItem: Gas(680_000n),
    /// PPRouter.withdrawToUnderlying (a yield-share withdrawal: transact + redeem + unwrap).
    /// Sized for the ppETH router (redeem + WETH unwrap to native, ~1.25M max), the most
    /// expensive yield-share path; the quote cannot tell the routers apart.
    /// 1.42M: 1-input estimate p95 1302k / max 1375k (2026-11-22, 594 prod PPRouter withdrawals;
    /// the 1.3M gasUsed budget refused the top ~5% and every quote near it on a small gas rise).
    yieldRelay: Gas(1_420_000n),
    /// RelaySwaps.execute (withdraw + DEX aggregator / bridge call). Same-chain routes are the
    /// expensive ones (the DEX runs on this chain); cross-chain is cheaper but not quotable apart.
    /// 2.0M: swap estimates run ~1.13× gasUsed (max 1.25×); 1.75M gasUsed → 2.0M estimate.
    /// Long DEX routes (2.6-3.8M estimate) stay over budget: route-driven, not priceable flat.
    relaySwap: Gas(2_000_000n),
    /// RelaySwaps.executeUnwrapped surcharge: redeeming a yield share before the swap.
    /// 550k gasUsed (same-chain unwrap swaps p90 2.25M on mainnet, 2026-11-19) → 650k estimate.
    yieldUnwrapSurcharge: Gas(650_000n),
    /// RelaySwaps surcharge for a same-chain reshield whose route deposits the swap output back
    /// into the pool inside the aggregator call (LiFi Executor destination call). Priced from the
    /// swap quote's client-declared `deposit` (SWAP_DEPOSIT_KINDS). 2026-11-21 callTracer sample of
    /// 225 prod relaySwap txs (gasUsed): Entrypoint.deposit leg 480k median / 535k p90;
    /// PPRouter yield deposit (zap into the share + Entrypoint.deposit) 940k / 1.01M.
    /// Estimate units (2026-11-22): ×~1.13 swap overshoot → 650k / 1.2M.
    reshieldDepositSurcharge: Gas(650_000n),
    reshieldYieldDepositSurcharge: Gas(1_200_000n),
    /// Per input note beyond the first, and per output note beyond the action's base shape
    /// (RELAY_BASE_OUTPUTS). Every budget above is sized for ONE input and its base outputs.
    /// Least-squares fit over the 2026-11-19 sample (6 prod chains, 1034 relays): transfer
    /// +104k/input +123k/output, yield withdraw +105k/+118k, plain relay +84k/+150k (n=32),
    /// the same on every chain. The quote prices the declared `inputs`/`outputs` (SDK; omitted
    /// outputs = base + inputs − 1, the common shape); the broadcast cap and fee check use the
    /// proof's real nullifier / commitment counts, so under-declaring is refused, never relayed.
    extraInput: Gas(110_000n),
    extraOutput: Gas(135_000n),
    /// B2 — marginal gas for the extra in-contract gas swap plus its two ERC-20 approvals
    /// (approve gasSwapMaxInput, reset to 0). Added to relaySwap only when the request
    /// carries swapValue > 0, so the user pre-pays the extra relayer gas; the LZ fee itself
    /// is NOT added to feeAmount — it comes from the reshielded principal via the gas swap.
    b2GasSwapSurcharge: Gas(180_000n),
    /// Approximate value of an extraGas send (1 ETH send + what the relayer operator needs
    /// to swap the ERC20 fee back to eth later).
    extraGasTx: Gas(30_000n),
    /// Gas the extraGas top-up funds; transformed into native units at fund-swap time.
    extraGasFund: Gas(600_000n),
} as const;

/// The budgets a chain may scale or override (relayer config `gas_budget`). The extraGas
/// entries are left out: extraGasFund is native value handed to the user, not gas the relayer
/// burns, and the extraGas send is the same transfer on every chain.
export const SCALABLE_GAS_ACTIONS = [
    "shieldedTransfer",
    "relay",
    "relayBatchItem",
    "yieldRelay",
    "relaySwap",
    "yieldUnwrapSurcharge",
    "b2GasSwapSurcharge",
    "reshieldDepositSurcharge",
    "reshieldYieldDepositSurcharge",
    "extraInput",
    "extraOutput",
] as const;

/// Most input / output notes one transact proof can have (circuit arity; core-sdk MAX_INPUTS /
/// MAX_OUTPUTS).
export const MAX_RELAY_INPUTS = 5;
export const MAX_RELAY_OUTPUTS = 5;

/// Output notes each one-input budget already covers. A withdrawal creates one change note per
/// input label; a shielded transfer one change + one recipient note per label.
export const RELAY_BASE_OUTPUTS = { transfer: 2, withdrawal: 1 } as const;

/// Pool deposit a swap route runs inside its aggregator call (same-chain reshield): straight into
/// the Entrypoint ("pool") or through a PPRouter into a yield share ("yield").
export const SWAP_DEPOSIT_KINDS = ["pool", "yield"] as const;
export type SwapDeposit = (typeof SWAP_DEPOSIT_KINDS)[number];

/// The pool deposit a committed swap route runs, read from its proof-bound aggregator calldata:
/// "yield" when it names one of this chain's PPRouters (allowed_processors), else "pool" when it
/// names this chain's Entrypoint, else none. Relay time only (broadcast cap + fee-check budget),
/// never the client's quote field. A cross-chain route whose destination call names the same
/// CREATE2 Entrypoint on another chain reads as "pool": that only raises the cap, never the fee.
export function routeDeposit(
    swapCalldata: string,
    entrypoint: string,
    yieldRouters: readonly string[]
): SwapDeposit | undefined {
    const data = swapCalldata.toLowerCase();
    const names = (address: string) => data.includes(address.toLowerCase().replace(/^0x/, ""));
    if (yieldRouters.some(names)) return "yield";
    if (names(entrypoint)) return "pool";
    return undefined;
}
export type ScalableGasAction = (typeof SCALABLE_GAS_ACTIONS)[number];
export type GasBudgetOverrides = Partial<Record<ScalableGasAction, bigint>>;

/// Smallest allowed scale: 1×. A chain runs a path with more gas than mainnet (e.g. Base's
/// ppRouter withdraw: 1.46-1.49M vs 1.25M), never with a budget below the calibrated one.
/// Use an exact `overrides` entry to lower one action on purpose.
export const MIN_GAS_BUDGET_SCALE_BPS = 10_000n;

/// Per-chain gas budgets: RELAY_GAS_BUDGET (calibrated on mainnet) × `scaleBps / 10_000`,
/// with exact per-action `overrides` taking precedence over the scale. The quote service
/// (fee) and the chain service (broadcast cap + fee check) both resolve budgets through the
/// chain's instance, so quote and cap stay in sync per chain.
///
/// A spare per-chain knob (2026-11-19): the 6-chain gas sample found one-input gas about the same
/// everywhere (the Base refusals were multi-input proofs, fixed by `extraInput` pricing), so no
/// chain needs it today. It exists for a chain or path that genuinely burns more gas, where
/// raising the global budget would overcharge mainnet; defaults leave every chain unchanged.
export class RelayGasBudgets {
    constructor(
        readonly scaleBps: bigint = MIN_GAS_BUDGET_SCALE_BPS,
        readonly overrides: GasBudgetOverrides = {}
    ) {
        if (scaleBps < MIN_GAS_BUDGET_SCALE_BPS) {
            throw new Error(`gas_budget.scale_bps must be >= ${MIN_GAS_BUDGET_SCALE_BPS}, got ${scaleBps}`);
        }
        for (const [action, gas] of Object.entries(overrides)) {
            if (!(SCALABLE_GAS_ACTIONS as readonly string[]).includes(action)) {
                throw new Error(`gas_budget.overrides: unknown action "${action}"`);
            }
            if (gas === undefined || gas <= 0n) throw new Error(`gas_budget.overrides.${action} must be > 0, got ${gas}`);
        }
    }

    /// One action's budget on this chain.
    get(action: ScalableGasAction): Gas {
        const override = this.overrides[action];
        if (override !== undefined) return Gas(override);
        return Gas((RELAY_GAS_BUDGET[action] * this.scaleBps) / 10_000n);
    }

    /// `base` (sized for one input and `baseOutputs` outputs) plus `extraInput` per input beyond
    /// the first and `extraOutput` per output beyond `baseOutputs` (fewer outputs are not
    /// discounted). Counts are clamped to the circuit bounds (the quote schema already bounds
    /// them; the relay side passes the proof's real counts). `outputs` omitted = the common
    /// shape, one more output per extra input (baseOutputs + inputs − 1).
    withNotes(base: Gas, baseOutputs: number, inputs = 1, outputs?: number): Gas {
        const n = clamp(inputs, MAX_RELAY_INPUTS);
        const m = outputs === undefined ? baseOutputs + n - 1 : clamp(outputs, MAX_RELAY_OUTPUTS);
        const extraOutputs = Math.max(0, m - baseOutputs);
        return Gas(base + this.get("extraInput") * BigInt(n - 1) + this.get("extraOutput") * BigInt(extraOutputs));
    }

    /// Shielded transfer (PoolVault.transact) spending `inputs` notes into `outputs` notes.
    shieldedTransfer(inputs = 1, outputs?: number): Gas {
        return this.withNotes(this.get("shieldedTransfer"), RELAY_BASE_OUTPUTS.transfer, inputs, outputs);
    }

    /// Whole-batch budget: N single relays (relayBatch spends N transacts in one call).
    /// Items are priced as one input each (the batch commitment signs one per-item relayCost).
    relayBatch(itemCount: number): Gas {
        return Gas(this.get("relayBatchItem") * BigInt(Math.max(1, itemCount)));
    }

    /// Single-withdrawal budget: a yield share leaves through its PPRouter (redeem + unwrap).
    relay(yieldShare: boolean, inputs = 1, outputs?: number): Gas {
        return this.withNotes(this.get(yieldShare ? "yieldRelay" : "relay"), RELAY_BASE_OUTPUTS.withdrawal, inputs, outputs);
    }

    /// RelaySwaps budget: base swap, plus the B2 gas-swap surcharge when swapValue > 0, plus
    /// the unwrap surcharge when the input is a yield share (executeUnwrapped), plus the
    /// reshield deposit surcharge when the route deposits into the pool (`deposit`). Outputs are
    /// not declared on swap quotes (swap gas is route-driven; see the 2026-11-19 backtest), so
    /// the common shape is assumed.
    relaySwap(b2Active: boolean, yieldShareInput = false, inputs = 1, deposit?: SwapDeposit): Gas {
        let budget = this.get("relaySwap");
        if (b2Active) budget = Gas(budget + this.get("b2GasSwapSurcharge"));
        if (yieldShareInput) budget = Gas(budget + this.get("yieldUnwrapSurcharge"));
        if (deposit === "pool") budget = Gas(budget + this.get("reshieldDepositSurcharge"));
        if (deposit === "yield") budget = Gas(budget + this.get("reshieldYieldDepositSurcharge"));
        return this.withNotes(budget, RELAY_BASE_OUTPUTS.withdrawal, inputs);
    }
}

function clamp(count: number, max: number): number {
    return Math.min(max, Math.max(1, Math.trunc(count)));
}

/// Budgets of a chain with no `gas_budget` config: RELAY_GAS_BUDGET as is (mainnet calibration).
export const DEFAULT_RELAY_GAS_BUDGETS = new RelayGasBudgets();

/// Default-chain shorthands (DEFAULT_RELAY_GAS_BUDGETS). Relay paths resolve budgets through
/// the chain's RelayGasBudgets (EvmConfigService.relayGasBudgets()), not these.
export function relayBatchGasBudget(itemCount: number): Gas {
    return DEFAULT_RELAY_GAS_BUDGETS.relayBatch(itemCount);
}
export function relayGasBudget(yieldShare: boolean): Gas {
    return DEFAULT_RELAY_GAS_BUDGETS.relay(yieldShare);
}
export function relaySwapGasBudget(b2Active: boolean, yieldShareInput = false): Gas {
    return DEFAULT_RELAY_GAS_BUDGETS.relaySwap(b2Active, yieldShareInput);
}

/// What a relay costs the relayer in native wei: the gas it will burn at the price it
/// will pay, plus any native value it fronts (extraGas / swap nativeGas msg.value).
/// The pre-broadcast fee check refuses the relay when the committed fee is below this.
export function relayCostWei(estimatedGas: bigint, gasPrice: bigint, value: bigint): bigint {
    return estimatedGas * gasPrice + value;
}

/// The broadcast ceiling for a priced action. Throws on a non-positive multiplier so a
/// mis-set config can never silently disable the cap.
export function relayGasCap(budget: Gas, multiplier: bigint): Gas {
    if (multiplier <= 0n) throw new Error(`relay_gas_cap_multiplier must be >= 1, got ${multiplier}`);
    return Gas(budget * multiplier);
}

/// Headroom added on top of eth_estimateGas for the broadcast gas limit, in basis points.
/// The estimate is the minimum gas that succeeds against the *previous* block's state; the
/// yield-router and RelaySwaps paths cost a fixed ~0.8% more once included (mainnet nonces
/// 19, 53, 57, 88, 107-109 ran out of gas with the bare estimate, each short by 9.6k-17k).
/// Unused gas is refunded, so the headroom only costs anything on a reverting call.
export const RELAY_GAS_HEADROOM_BPS = 500n;

/// The gas limit a broadcast is sent with: the estimate plus RELAY_GAS_HEADROOM_BPS, never
/// above the cap. The over-cap refusal still compares the raw estimate, so the headroom
/// cannot turn a refused call into a relayed one; at most it hands a hostile gas-burning
/// recipient 5% over its own estimate, bounded by the cap either way.
export function relayGasLimit(estimate: bigint, cap: Gas): Gas {
    const padded = (estimate * (10_000n + RELAY_GAS_HEADROOM_BPS)) / 10_000n;
    return Gas(padded > cap ? cap : padded);
}
