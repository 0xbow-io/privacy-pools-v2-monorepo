import { defineChainE2E } from "@privacy-pools-v2/e2e-suite";

import { EVM_E2E } from "./harness/context.js";
import { EvmDriver } from "./driver/EvmDriver.js";

/**
 * The EVM chain as the shared conformance suite sees it. EVM supports every capability, so nothing is
 * opted out. `e2e/vitest.config.ts` runs the shared suites against it (`defineChainVitestConfig`).
 */
export const evmE2E = defineChainE2E({
    name: "evm",
    enabled: EVM_E2E,
    unsupported: {
        // EVM sessions configure no IRelayedTxConfirmer: a relayed spend is awaited with
        // waitForTransactionReceipt(relayer's hash), so the RPC learns which spend the client waits on.
        privateRelayConfirmation: "relayed spends are awaited by the relayer's tx hash (no IRelayedTxConfirmer on EVM)",
    },
    createDriver: () => EvmDriver.fromInjected(),
});

// The suite entries import the chain through the `@e2e/chain` alias `defineChainVitestConfig` sets up.
export default evmE2E;
