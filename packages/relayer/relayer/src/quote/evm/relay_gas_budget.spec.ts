import { DEFAULT_RELAY_GAS_BUDGETS, MAX_RELAY_INPUTS, MAX_RELAY_OUTPUTS, RELAY_GAS_BUDGET, RelayGasBudgets, SCALABLE_GAS_ACTIONS, routeDeposit } from "./relay_gas_budget";

describe("RelayGasBudgets (per-chain gas_budget)", () => {
    it("defaults to RELAY_GAS_BUDGET exactly (mainnet calibration untouched)", () => {
        for (const action of SCALABLE_GAS_ACTIONS) {
            expect(DEFAULT_RELAY_GAS_BUDGETS.get(action)).toBe(RELAY_GAS_BUDGET[action]);
        }
    });

    it("scales every action by scale_bps", () => {
        const budgets = new RelayGasBudgets(11_000n);
        expect(budgets.get("shieldedTransfer")).toBe((RELAY_GAS_BUDGET.shieldedTransfer * 11n) / 10n);
        expect(budgets.get("yieldRelay")).toBe((RELAY_GAS_BUDGET.yieldRelay * 11n) / 10n);
    });

    it("an override sets one action exactly and beats the scale; the rest keep the scale", () => {
        const budgets = new RelayGasBudgets(11_000n, { yieldRelay: 1_650_000n });
        expect(budgets.relay(true)).toBe(1_650_000n);
        expect(budgets.relay(false)).toBe((RELAY_GAS_BUDGET.relay * 11n) / 10n);
    });

    it("composes the swap budget from the chain's parts and scales the batch per item", () => {
        const budgets = new RelayGasBudgets(10_000n, { relaySwap: 2_000_000n, relayBatchItem: 700_000n });
        expect(budgets.relaySwap(true, true)).toBe(
            2_000_000n + RELAY_GAS_BUDGET.b2GasSwapSurcharge + RELAY_GAS_BUDGET.yieldUnwrapSurcharge
        );
        expect(budgets.relayBatch(3)).toBe(2_100_000n);
        expect(budgets.relayBatch(0)).toBe(700_000n);
    });

    it("refuses a scale below 1×, an unknown action and a non-positive override", () => {
        expect(() => new RelayGasBudgets(9_999n)).toThrow(/scale_bps must be >= 10000/);
        expect(() => new RelayGasBudgets(10_000n, { extraGasFund: 1n } as never)).toThrow(/unknown action "extraGasFund"/);
        expect(() => new RelayGasBudgets(10_000n, { relay: 0n })).toThrow(/overrides.relay must be > 0/);
    });

    describe("note-count pricing (inputs × outputs)", () => {
        const X = RELAY_GAS_BUDGET.extraInput;
        const Y = RELAY_GAS_BUDGET.extraOutput;

        it("adds extraInput per input beyond the first and extraOutput per output beyond the base shape", () => {
            const b = DEFAULT_RELAY_GAS_BUDGETS;
            expect(b.relay(false, 1, 1)).toBe(RELAY_GAS_BUDGET.relay);
            expect(b.relay(true, 3, 3)).toBe(RELAY_GAS_BUDGET.yieldRelay + 2n * X + 2n * Y);
            // Consolidation (2 in → 1 out) pays for the input only.
            expect(b.relay(true, 2, 1)).toBe(RELAY_GAS_BUDGET.yieldRelay + X);
            // Transfer base shape is 1 in / 2 out (change + recipient).
            expect(b.shieldedTransfer(1, 2)).toBe(RELAY_GAS_BUDGET.shieldedTransfer);
            expect(b.shieldedTransfer(2, 4)).toBe(RELAY_GAS_BUDGET.shieldedTransfer + X + 2n * Y);
            // Fewer outputs than the base shape are not discounted.
            expect(b.shieldedTransfer(2, 1)).toBe(RELAY_GAS_BUDGET.shieldedTransfer + X);
        });

        it("assumes one more output per extra input when outputs are not declared", () => {
            const b = DEFAULT_RELAY_GAS_BUDGETS;
            expect(b.relay(true, 3)).toBe(RELAY_GAS_BUDGET.yieldRelay + 2n * (X + Y));
            expect(b.shieldedTransfer(2)).toBe(RELAY_GAS_BUDGET.shieldedTransfer + X + Y);
            expect(b.relaySwap(true, true, 2)).toBe(
                RELAY_GAS_BUDGET.relaySwap + RELAY_GAS_BUDGET.b2GasSwapSurcharge + RELAY_GAS_BUDGET.yieldUnwrapSurcharge + X + Y
            );
        });

        it("clamps both counts to the circuit bounds", () => {
            const b = DEFAULT_RELAY_GAS_BUDGETS;
            expect(b.relay(false, 0, 0)).toBe(RELAY_GAS_BUDGET.relay);
            expect(b.relay(false, 99, 99)).toBe(
                RELAY_GAS_BUDGET.relay + BigInt(MAX_RELAY_INPUTS - 1) * X + BigInt(MAX_RELAY_OUTPUTS - 1) * Y
            );
        });

        it("covers every 2026-11-19 sampled shape's max gas (yield withdraw and transfer)", () => {
            // [inputs, outputs, observed max execution gas], all chains.
            const yieldWithdraw: [number, number, bigint][] = [
                [1, 1, 1_275_000n], [2, 1, 1_296_000n], [2, 2, 1_471_000n], [3, 2, 1_522_000n],
                [3, 3, 1_681_000n], [4, 3, 1_692_000n], [4, 4, 1_843_000n], [5, 4, 1_991_000n], [5, 5, 2_056_000n],
            ];
            const transfer: [number, number, bigint][] = [
                [1, 2, 935_000n], [2, 1, 872_000n], [2, 2, 939_000n], [2, 3, 1_107_000n], [2, 4, 1_231_000n],
                [3, 1, 902_000n], [3, 3, 1_149_000n], [3, 4, 1_298_000n], [5, 1, 1_130_000n], [5, 2, 1_233_000n],
            ];
            for (const [i, o, max] of yieldWithdraw) expect(DEFAULT_RELAY_GAS_BUDGETS.relay(true, i, o)).toBeGreaterThanOrEqual(max);
            for (const [i, o, max] of transfer) expect(DEFAULT_RELAY_GAS_BUDGETS.shieldedTransfer(i, o)).toBeGreaterThanOrEqual(max);
        });

        it("the chain's scale / overrides apply to extraInput and extraOutput too", () => {
            expect(new RelayGasBudgets(12_000n).relay(false, 2, 2)).toBe(((RELAY_GAS_BUDGET.relay + X + Y) * 12n) / 10n);
            expect(new RelayGasBudgets(10_000n, { extraOutput: 200_000n }).relay(false, 1, 3)).toBe(RELAY_GAS_BUDGET.relay + 400_000n);
        });
    });

    describe("reshield deposit surcharge", () => {
        it("adds the Entrypoint or PPRouter deposit leg on top of the unwrap and B2 parts", () => {
            const b = DEFAULT_RELAY_GAS_BUDGETS;
            const base = RELAY_GAS_BUDGET.relaySwap + RELAY_GAS_BUDGET.yieldUnwrapSurcharge;
            expect(b.relaySwap(false, true, 1)).toBe(base);
            expect(b.relaySwap(false, true, 1, "pool")).toBe(base + RELAY_GAS_BUDGET.reshieldDepositSurcharge);
            expect(b.relaySwap(false, true, 1, "yield")).toBe(base + RELAY_GAS_BUDGET.reshieldYieldDepositSurcharge);
            expect(b.relaySwap(true, false, 2, "pool")).toBe(
                RELAY_GAS_BUDGET.relaySwap +
                    RELAY_GAS_BUDGET.b2GasSwapSurcharge +
                    RELAY_GAS_BUDGET.reshieldDepositSurcharge +
                    RELAY_GAS_BUDGET.extraInput +
                    RELAY_GAS_BUDGET.extraOutput
            );
        });

        it("scales and overrides the surcharges like every other action", () => {
            const b = new RelayGasBudgets(12_000n, { reshieldYieldDepositSurcharge: 1_200_000n });
            expect(b.get("reshieldDepositSurcharge")).toBe((RELAY_GAS_BUDGET.reshieldDepositSurcharge * 12n) / 10n);
            expect(b.get("reshieldYieldDepositSurcharge")).toBe(1_200_000n);
        });

        it("reads the deposit from calldata: a PPRouter beats the Entrypoint, case-insensitive", () => {
            const ep = "0xCa1E072236D231130059eEa6BfcEb7F4e9A1F0c3";
            const router = "0x13A0b86BAc3E0C29bd64fED7bcd2ee84f371F41c";
            const lower = (a: string) => a.slice(2).toLowerCase();
            expect(routeDeposit(`0xa83cbaa3${lower(ep)}`, ep, [router])).toBe("pool");
            expect(routeDeposit(`0xa83cbaa3${lower(router)}${lower(ep)}`, ep, [router])).toBe("yield");
            expect(routeDeposit("0x1794958f00", ep, [router])).toBeUndefined();
            expect(routeDeposit(`0x${lower(ep)}`, ep, [])).toBe("pool");
        });
    });
});
