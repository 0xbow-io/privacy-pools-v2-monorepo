import { describe, expect, it, vi } from "vitest";

import type { Hex, IStellarRPCInteractor, StellarLog } from "../../../src/internal.js";
import { StellarRelayedTxConfirmer, StellarTransactionTimedOut } from "../../../src/internal.js";

const POOL = "CPOOL";
const RELAYED_HASH = `0x${"ab".repeat(32)}` as Hex;

function transacted(nullifiers: Hex[], txHash: Hex = RELAYED_HASH): StellarLog {
    return {
        id: "1",
        type: "Transacted",
        ledger: "0x20" as Hex,
        ledgerClosedAt: "2026-09-26T00:00:00Z",
        contractId: POOL,
        topics: [],
        // The fake extractor below reads nullifiers straight from `data`.
        data: nullifiers.join(","),
        transactionHash: txHash,
    };
}

const nullifierExtractor = {
    extractSpentNullifiers: (logs: StellarLog[]) => logs.flatMap((l) => (l.data ? (l.data.split(",") as Hex[]) : [])),
};

function makeRpc(getEvents: IStellarRPCInteractor["getEvents"]): IStellarRPCInteractor {
    return {
        getLatestLedger: vi.fn(async () => "0x1f" as Hex),
        getFinalizedBlockNumber: vi.fn(),
        getAccount: vi.fn(),
        getNativeBalance: vi.fn(),
        simulateRead: vi.fn(),
        buildTransaction: vi.fn(),
        buildUnsimulatedTransaction: vi.fn(),
        buildTransactionWithAuth: vi.fn(),
        submitTransaction: vi.fn(),
        waitForTransactionReceipt: vi.fn(),
        getEvents: vi.fn(getEvents),
    };
}

describe("StellarRelayedTxConfirmer", () => {
    it("confirm from bulk pool events by nullifier, never looking the relayed hash up", async () => {
        const getEvents = vi
            .fn()
            .mockResolvedValueOnce({ events: [transacted(["0x9"])], latestLedger: "0x20", cursor: "c1" })
            .mockResolvedValueOnce({ events: [transacted(["0x1", "0x2"])], latestLedger: "0x21", cursor: "c2" });
        const rpc = makeRpc(getEvents);
        const confirmer = new StellarRelayedTxConfirmer({
            rpcInteractor: rpc,
            poolContractId: POOL,
            nullifierExtractor,
            pollIntervalMs: 1,
        });

        const fromCursor = await confirmer.markSubmission();
        const receipt = await confirmer.confirmRelayedTransaction({
            txHash: RELAYED_HASH,
            spentNullifiers: ["0x01" as Hex, "0x2" as Hex],
            fromCursor,
        });

        expect(receipt).toMatchObject({ status: true, txHash: RELAYED_HASH, blockNumber: "0x20" });
        expect(receipt.logs).toHaveLength(1);
        expect(getEvents.mock.calls[0][0]).toEqual({ contractId: POOL, startLedger: "0x1f" });
        expect(getEvents.mock.calls[1][0]).toEqual({ contractId: POOL, cursor: "c1" });
        expect(rpc.waitForTransactionReceipt).not.toHaveBeenCalled();
        // The relayed hash never reaches any RPC call's arguments.
        expect(JSON.stringify(vi.mocked(rpc.getEvents).mock.calls)).not.toContain(RELAYED_HASH.slice(2));
    });

    it("confirm a batch once its per-item events together spend every nullifier, across polls", async () => {
        const first = { ...transacted(["0x1"]), id: "a" };
        const second = { ...transacted(["0x2"]), id: "b", ledger: "0x21" as Hex };
        const getEvents = vi
            .fn()
            .mockResolvedValueOnce({ events: [first], latestLedger: "0x20", cursor: "c1" })
            .mockResolvedValueOnce({ events: [transacted(["0x9"]), second], latestLedger: "0x21", cursor: "c2" });
        const confirmer = new StellarRelayedTxConfirmer({
            rpcInteractor: makeRpc(getEvents),
            poolContractId: POOL,
            nullifierExtractor,
            pollIntervalMs: 1,
        });

        const receipt = await confirmer.confirmRelayedTransaction({
            txHash: RELAYED_HASH,
            spentNullifiers: ["0x1" as Hex, "0x2" as Hex],
            fromCursor: "0x1f" as Hex,
        });

        expect(receipt).toMatchObject({ status: true, txHash: RELAYED_HASH, blockNumber: "0x21" });
        expect(receipt.logs).toEqual([first, second]);
        expect(getEvents).toHaveBeenCalledTimes(2);
    });

    it("keep waiting while only part of a batch has been observed", async () => {
        const rpc = makeRpc(async () => ({ events: [transacted(["0x1"])], latestLedger: "0x20" as Hex, cursor: "c" }));
        const confirmer = new StellarRelayedTxConfirmer({
            rpcInteractor: rpc,
            poolContractId: POOL,
            nullifierExtractor,
            pollIntervalMs: 1,
            timeoutMs: 10,
        });

        await expect(
            confirmer.confirmRelayedTransaction({
                txHash: RELAYED_HASH,
                spentNullifiers: ["0x1" as Hex, "0x2" as Hex],
                fromCursor: "0x1f" as Hex,
            }),
        ).rejects.toThrow(StellarTransactionTimedOut);
    });

    it("report the hash of the event that spent the nullifiers, not the relayer-reported one", async () => {
        const OBSERVED_HASH = `0x${"cd".repeat(32)}` as Hex;
        const rpc = makeRpc(async () => ({
            events: [transacted(["0x1"], OBSERVED_HASH)],
            latestLedger: "0x20" as Hex,
            cursor: "c",
        }));
        const confirmer = new StellarRelayedTxConfirmer({
            rpcInteractor: rpc,
            poolContractId: POOL,
            nullifierExtractor,
            pollIntervalMs: 1,
        });

        const receipt = await confirmer.confirmRelayedTransaction({
            txHash: RELAYED_HASH,
            spentNullifiers: ["0x1" as Hex],
            fromCursor: "0x1f" as Hex,
        });

        expect(receipt.txHash).toBe(OBSERVED_HASH);
    });

    it("throw StellarTransactionTimedOut when no event spends the nullifiers in time", async () => {
        const rpc = makeRpc(async () => ({ events: [], latestLedger: "0x20" as Hex, cursor: "c" }));
        const confirmer = new StellarRelayedTxConfirmer({
            rpcInteractor: rpc,
            poolContractId: POOL,
            nullifierExtractor,
            pollIntervalMs: 1,
            timeoutMs: 10,
        });

        await expect(
            confirmer.confirmRelayedTransaction({
                txHash: RELAYED_HASH,
                spentNullifiers: ["0x1" as Hex],
                fromCursor: "0x1f" as Hex,
            }),
        ).rejects.toThrow(StellarTransactionTimedOut);
    });
});
