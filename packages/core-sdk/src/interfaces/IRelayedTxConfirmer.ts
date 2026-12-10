import type { Hex, TxLog, TxReceipt } from "../internal.js";

/**
 * Confirms a RELAYER-submitted transaction without naming its hash to the RPC. Generic over
 * the chain's raw log type `TLog`.
 *
 * Waiting on a relayed transaction via {@link ITxReceiptWaiter.waitForTransactionReceipt}
 * sends that exact hash from the user's client to a public RPC, linking the user to the spend
 * (withdrawal, register-and-withdraw, transfer, batch) the relayer submitted on their behalf.
 * An implementation instead confirms from a
 * bulk read that every client makes anyway (e.g. the pool's contract events since the
 * pre-submit position, matched by the spent nullifiers). Self-submitted transactions don't need
 * this — the user's own wallet already broadcast them.
 */
export interface IRelayedTxConfirmer<TLog = TxLog> {
    /**
     * Captures the chain position just before the proof is handed to the relayer.
     * @returns An opaque, chain-specific cursor to pass back to {@link confirmRelayedTransaction}.
     * @throws {Error}
     */
    markSubmission(): Promise<Hex>;

    /**
     * Waits until the relayed transaction that spends `spentNullifiers` is observed on-chain.
     * @param params.txHash - The hash the relayer reported (used for the receipt/logging only,
     *   never sent to the RPC).
     * @param params.spentNullifiers - Nullifier hashes the relayed proof spends.
     * @param params.fromCursor - The value {@link markSubmission} returned.
     * @returns A receipt whose `logs` carry the matching pool event(s).
     * @throws {Error} On timeout.
     */
    confirmRelayedTransaction(params: {
        txHash: Hex;
        spentNullifiers: Hex[];
        fromCursor: Hex;
    }): Promise<TxReceipt<TLog>>;
}
