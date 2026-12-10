import type { Hex, IRelayedTxConfirmer, ITxReceiptWaiter, TxReceipt } from "../internal.js";

/**
 * Hands a proof to the relayer (`relay`) and waits for the transaction it submitted.
 *
 * With a {@link IRelayedTxConfirmer}, the pre-submit position is captured before `relay` runs and
 * the transaction is confirmed from bulk reads by `spentNullifiers`, so the relayer's hash never
 * reaches the RPC from the user's client. Without one, it waits on the hash via `rpcInteractor`
 * (the EVM default).
 */
export async function relayAndAwaitReceipt<TLog>(
    deps: {
        rpcInteractor: ITxReceiptWaiter<TLog>;
        relayedTxConfirmer?: IRelayedTxConfirmer<TLog>;
    },
    spentNullifiers: Hex[],
    relay: () => Promise<Hex>,
): Promise<TxReceipt<TLog>> {
    const { rpcInteractor, relayedTxConfirmer } = deps;
    if (!relayedTxConfirmer) {
        return rpcInteractor.waitForTransactionReceipt(await relay());
    }
    const fromCursor = await relayedTxConfirmer.markSubmission();
    const txHash = await relay();
    return relayedTxConfirmer.confirmRelayedTransaction({ txHash, spentNullifiers, fromCursor });
}
