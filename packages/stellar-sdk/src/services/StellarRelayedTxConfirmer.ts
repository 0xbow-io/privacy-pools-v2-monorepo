import type {
    Hex,
    ILogger,
    IRelayedTxConfirmer,
    IStellarRPCInteractor,
    StellarLog,
    StellarRelayedTxConfirmerConfig,
    StellarRelayedTxConfirmerDependencies,
    TxReceipt,
} from "../internal.js";
import { sleep, StellarTransactionTimedOut } from "../internal.js";

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Stellar {@link IRelayedTxConfirmer}: confirms a relayer-submitted spend by polling the pool
 * contract's events (a bulk `getEvents` read, the same one note discovery and leaf scans already
 * make) from the pre-submit ledger until `Transacted` events spend every expected nullifier (one
 * event for a withdrawal or transfer, one per item for a batch) — never calling
 * `getTransaction(hash)`, which would name the relayed transaction to the public RPC from the
 * user's client.
 *
 * A relayed transaction that fails on-chain emits nothing, so a revert surfaces as a timeout
 * here (the relayer's own response is the only fail-fast signal). The returned receipt's `logs`
 * are the matching `Transacted` events, so `persistNoteUpdates`' nullifier check passes.
 */
export class StellarRelayedTxConfirmer implements IRelayedTxConfirmer<StellarLog> {
    private readonly rpcInteractor: IStellarRPCInteractor;
    private readonly poolContractId: string;
    private readonly nullifierExtractor: StellarRelayedTxConfirmerConfig["nullifierExtractor"];
    private readonly pollIntervalMs: number;
    private readonly timeoutMs: number;
    private readonly logger?: ILogger;

    constructor(config: StellarRelayedTxConfirmerConfig, deps?: StellarRelayedTxConfirmerDependencies) {
        this.rpcInteractor = config.rpcInteractor;
        this.poolContractId = config.poolContractId;
        this.nullifierExtractor = config.nullifierExtractor;
        this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
        this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.logger = deps?.logger;
    }

    /** @inheritdoc IRelayedTxConfirmer.markSubmission */
    async markSubmission(): Promise<Hex> {
        return this.rpcInteractor.getLatestLedger();
    }

    /**
     * @inheritdoc IRelayedTxConfirmer.confirmRelayedTransaction
     * @throws {StellarTransactionTimedOut} If no pool event spends the nullifiers within the timeout.
     */
    async confirmRelayedTransaction(params: {
        txHash: Hex;
        spentNullifiers: Hex[];
        fromCursor: Hex;
    }): Promise<TxReceipt<StellarLog>> {
        // A batch spends its nullifiers across several `Transacted` events (one per item) of the
        // same transaction, possibly delivered over more than one poll: collect every event that
        // spends any expected nullifier until together they cover all of them.
        const pending = new Set(params.spentNullifiers.map((n) => BigInt(n)));
        const matched: StellarLog[] = [];
        const start = Date.now();
        let cursor: string | undefined;
        while (pending.size > 0 && Date.now() - start < this.timeoutMs) {
            const result = await this.rpcInteractor.getEvents(
                cursor
                    ? { contractId: this.poolContractId, cursor }
                    : { contractId: this.poolContractId, startLedger: params.fromCursor },
            );
            cursor = result.cursor ?? cursor;

            for (const event of result.events) {
                const spent = this.nullifierExtractor.extractSpentNullifiers([event]).map((n) => BigInt(n));
                if (!spent.some((n) => pending.has(n))) continue;
                matched.push(event);
                for (const n of spent) pending.delete(n);
            }
            if (pending.size > 0) await sleep(this.pollIntervalMs);
        }
        const last = matched.at(-1);
        if (pending.size > 0 || !last) {
            throw new StellarTransactionTimedOut(params.txHash, this.timeoutMs);
        }

        const observed = new Set(matched.map((event) => event.transactionHash.toLowerCase()));
        if (observed.size !== 1 || !observed.has(params.txHash.toLowerCase())) {
            this.logger?.warn("Relayer-reported tx hash differs from the one spending the nullifiers", {
                reported: params.txHash,
                observed: [...observed],
            });
        }
        return {
            status: true,
            blockNumber: last.ledger,
            txHash: last.transactionHash,
            logs: matched,
        };
    }
}
