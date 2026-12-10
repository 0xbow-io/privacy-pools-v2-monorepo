import { describe, expect, it, vi } from "vitest";

import type { Hex, IRelayedTxConfirmer, ITxReceiptWaiter, TxLog, TxReceipt } from "../../../src/internal.js";
import { relayAndAwaitReceipt } from "../../../src/internal.js";

const RELAYED_HASH = "0xfeed" as Hex;
const NULLIFIERS = ["0x1a", "0x2b"] as Hex[];

function receipt(txHash: Hex): TxReceipt<TxLog> {
    return { status: true, blockNumber: "0x10" as Hex, txHash, logs: [] };
}

function receiptWaiter(): ITxReceiptWaiter<TxLog> {
    return { waitForTransactionReceipt: vi.fn(async (hash: Hex) => receipt(hash)) };
}

describe("relayAndAwaitReceipt", () => {
    it("wait on the relayer's hash when no confirmer is configured", async () => {
        const rpcInteractor = receiptWaiter();

        const result = await relayAndAwaitReceipt({ rpcInteractor }, NULLIFIERS, async () => RELAYED_HASH);

        expect(rpcInteractor.waitForTransactionReceipt).toHaveBeenCalledWith(RELAYED_HASH);
        expect(result.txHash).toBe(RELAYED_HASH);
    });

    it("mark the position before relaying and confirm by nullifiers, never handing the hash to the RPC", async () => {
        const rpcInteractor = receiptWaiter();
        const calls: string[] = [];
        const relayedTxConfirmer: IRelayedTxConfirmer<TxLog> = {
            markSubmission: vi.fn(async () => {
                calls.push("mark");
                return "0x7" as Hex;
            }),
            confirmRelayedTransaction: vi.fn(async ({ txHash }) => receipt(txHash)),
        };

        const result = await relayAndAwaitReceipt({ rpcInteractor, relayedTxConfirmer }, NULLIFIERS, async () => {
            calls.push("relay");
            return RELAYED_HASH;
        });

        expect(calls).toEqual(["mark", "relay"]);
        expect(relayedTxConfirmer.confirmRelayedTransaction).toHaveBeenCalledWith({
            txHash: RELAYED_HASH,
            spentNullifiers: NULLIFIERS,
            fromCursor: "0x7",
        });
        expect(rpcInteractor.waitForTransactionReceipt).not.toHaveBeenCalled();
        expect(result.txHash).toBe(RELAYED_HASH);
    });

    it("not relay when the pre-submit position cannot be read", async () => {
        const relay = vi.fn(async () => RELAYED_HASH);
        const relayedTxConfirmer: IRelayedTxConfirmer<TxLog> = {
            markSubmission: vi.fn(async () => {
                throw new Error("rpc down");
            }),
            confirmRelayedTransaction: vi.fn(),
        };

        await expect(
            relayAndAwaitReceipt({ rpcInteractor: receiptWaiter(), relayedTxConfirmer }, NULLIFIERS, relay),
        ).rejects.toThrow("rpc down");
        expect(relay).not.toHaveBeenCalled();
    });
});
