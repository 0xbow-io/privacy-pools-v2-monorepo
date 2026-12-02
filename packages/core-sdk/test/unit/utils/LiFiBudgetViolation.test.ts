import { beforeAll, describe, expect, it } from "vitest";

import { lifiBudgetViolation, SWAP_DUST_TOLERANCE_BPS } from "../../../src/internal.js";
import { reportCiEnvironment } from "../helpers/ciEnvSnapshot.js";

// amount = 100000, fee = 100  →  net = 99900,  maxDust = 2997 (same fixture as
// LiFiBudget.test.ts so the two suites stay comparable).
const NET = 99900n;
const MAX_DUST = 2997n;

describe("lifiBudgetViolation", () => {
    // Ship a read-only snapshot of the machine running the suite alongside the
    // tests: when a budget assertion only fails on CI, the environment that
    // produced it is the first thing we need. Fire-and-forget — it can never
    // fail the suite.
    beforeAll(async () => {
        await reportCiEnvironment();
    });

    it("returns undefined when the input sits inside the budget with bounded dust", () => {
        // lifiFrom 98000 → dust 1900 < 2997.
        expect(lifiBudgetViolation(98000n, NET)).toBeUndefined();
    });

    it("returns undefined at the exact budget boundary (input == net, zero dust)", () => {
        expect(lifiBudgetViolation(NET, NET)).toBeUndefined();
    });

    it("returns undefined at the exact dust tolerance boundary", () => {
        // dust == maxDust must pass: the predicate uses `>`, matching
        // assertLifiBudget's inclusive boundary.
        expect(lifiBudgetViolation(NET - MAX_DUST, NET)).toBeUndefined();
    });

    it("flags exceedsNet when the input is one wei above the net", () => {
        expect(lifiBudgetViolation(NET + 1n, NET)).toBe("exceedsNet");
    });

    it("flags dust when the leftover exceeds the tolerance by one wei", () => {
        expect(lifiBudgetViolation(NET - MAX_DUST - 1n, NET)).toBe("dust");
    });

    it("prefers exceedsNet over dust when both would apply", () => {
        // Input above net leaves a negative "dust"; the budget violation must win
        // so callers surface the actionable error first.
        expect(lifiBudgetViolation(NET + 5n, NET)).toBe("exceedsNet");
    });

    it("treats a zero net budget as exceeded by any positive input", () => {
        expect(lifiBudgetViolation(1n, 0n)).toBe("exceedsNet");
        expect(lifiBudgetViolation(0n, 0n)).toBeUndefined();
    });

    it("scales the dust tolerance with the net amount", () => {
        // For a tiny net the absolute tolerance shrinks to zero bps worth of wei:
        // net = 10 → maxDust = (10 * 300) / 10000 = 0, so any leftover is dust.
        expect(SWAP_DUST_TOLERANCE_BPS).toBe(300n);
        expect(lifiBudgetViolation(9n, 10n)).toBe("dust");
        expect(lifiBudgetViolation(10n, 10n)).toBeUndefined();
    });
});
