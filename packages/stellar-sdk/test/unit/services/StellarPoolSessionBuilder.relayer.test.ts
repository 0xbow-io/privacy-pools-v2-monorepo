import { describe, expect, it, vi } from "vitest";

import type {
    IRelayerInteractor,
    StellarAddress,
} from "../../../src/internal.js";
import {
    InvalidBuilderConfig,
    StellarPoolSessionBuilder,
    StellarRelayedTxConfirmer,
} from "../../../src/internal.js";
import { minimalBuilderConfig } from "../helpers/stellarBuilderConfig.js";

// Capture the dependency graph the builder hands to createStellarPoolSession, so the default
// relayer interactor can be exercised directly (a real prepareWithdraw would need a live RPC).
const captured: { relayerInteractor?: IRelayerInteractor<StellarAddress>; relayedTxConfirmer?: unknown } = {};
vi.mock("../../../src/services/poolSessions/StellarPoolSessionFactory.js", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../../src/services/poolSessions/StellarPoolSessionFactory.js")>();
    return {
        ...actual,
        createStellarPoolSession: (deps: {
            relayerInteractor: IRelayerInteractor<StellarAddress>;
            relayedTxConfirmer?: unknown;
        }) => {
            captured.relayerInteractor = deps.relayerInteractor;
            captured.relayedTxConfirmer = deps.relayedTxConfirmer;
            return {};
        },
    };
});

function minimalConfig() {
    return minimalBuilderConfig();
}

describe("StellarPoolSessionBuilder relayer wiring", () => {
    it("resolve getRelayers() to an empty list so self-submitted withdraw/transfer work", async () => {
        await StellarPoolSessionBuilder.create(minimalConfig());

        // prepareWithdraw/prepareTransfer call getRelayers() unconditionally (settleRelayerQuotes).
        await expect(captured.relayerInteractor!.getRelayers()).resolves.toEqual([]);
    });

    it("throw InvalidBuilderConfig from every other relayer method", async () => {
        await StellarPoolSessionBuilder.create(minimalConfig());

        expect(() => captured.relayerInteractor!.getWithdrawalQuote({} as never, {} as never)).toThrow(
            InvalidBuilderConfig,
        );
        expect(() => captured.relayerInteractor!.relayWithdrawal({} as never, {} as never)).toThrow(
            InvalidBuilderConfig,
        );
    });

    it("wire a StellarRelayedTxConfirmer so relayed withdrawals never wait on the relayed hash", async () => {
        await StellarPoolSessionBuilder.create(minimalConfig());

        expect(captured.relayedTxConfirmer).toBeInstanceOf(StellarRelayedTxConfirmer);
    });
});
