import { beforeAll, describe, expect, it } from "vitest";

import type { Hex } from "@privacy-pools-v2/core-sdk";
import { bigintToHex, NoteStatus } from "@privacy-pools-v2/core-sdk";

import type { ChainE2E, ChainE2EDriver, ConformanceSession, E2EActor, ObservedSession } from "../internal.js";
import { amountOf, describeSuite, describeWith, exportedNote, need } from "../internal.js";

type PendingNote = Awaited<ReturnType<ConformanceSession["prepareDeposit"]>>["pendingNote"];

/**
 * Relay privacy: a relayer submits the spend so the user's own account never appears on-chain, but
 * the user's client must still learn that it landed. Asking the RPC for the relayer's transaction by
 * hash would tell the RPC operator exactly which spend this client is waiting on. Each rung relays a
 * real spend through a session whose RPC records every hash it is asked about, and asserts the
 * relayed hash is not among them.
 */
export function relayPrivacySuite(chain: ChainE2E): void {
    describeSuite(chain, "relayPrivacy", ["relayer", "privateRelayConfirmation"], (getDriver) => {
        let driver: ChainE2EDriver;
        let fromBlock: Hex;

        const noteValue = () => amountOf(driver.assets.native, 30);
        const relayerFeeHeadroom = () => driver.assets.native.unit * 2n;

        /** An observed relayed session for a fresh, keystore-registered actor holding one ACTIVE note per value. */
        const spender = async (name: string, values: Hex[]) => {
            const actor = await driver.createActor(name);
            const observed = await need(driver, "privateRelayConfirmation").observedRelayedSession(actor);
            const { session } = observed;
            await session.registerKeystore();
            const notes: PendingNote[] = [];
            for (const value of values) {
                const prepared = await session.prepareDeposit({ tokenId: driver.assets.native.id, value });
                await session.executeDeposit(prepared);
                notes.push(prepared.pendingNote);
            }
            for (const note of notes) await driver.asp.approveLabel(note.label);
            await driver.settleFinality();
            await session.discoverNotes({ fromBlock });
            return { actor, observed, notes };
        };

        /** The relayed hash never reached the RPC, while the session's own submissions did (the spy works). */
        const expectNotLookedUp = (observed: ObservedSession, relayedHash: string) => {
            const hashes = observed.lookedUpHashes().map((h) => h.toLowerCase());
            expect(hashes.length).toBeGreaterThan(0);
            expect(hashes).not.toContain(relayedHash.toLowerCase());
        };

        beforeAll(async () => {
            driver = await getDriver();
            fromBlock = await driver.currentBlock();
        });

        describe("a relayed withdrawal", () => {
            it("confirm it without asking the RPC about the relayer's transaction", async () => {
                const { observed, notes } = await spender("alice-private", [noteValue()]);
                const dest = await driver.createActor("dest-private", { funded: false });
                const amount = BigInt(noteValue()) - relayerFeeHeadroom();
                const selectedQuote = await need(driver, "relayer").withdrawalQuote({
                    asset: driver.assets.native,
                    recipient: dest.address,
                    amount,
                });

                const receipt = await observed.session.relayWithdraw({
                    inputCommitments: [notes[0]!.commitment],
                    amount: bigintToHex(amount),
                    tokenId: driver.assets.native.id,
                    recipientAddress: dest.address,
                    selectedQuote,
                });

                expect(receipt.status).toBe(true);
                expect((await exportedNote(observed.session, notes[0]!.commitment))?.status).toBe(NoteStatus.SPENT);
                expectNotLookedUp(observed, receipt.txHash);
            });
        });

        describe("a relayed transfer", () => {
            let bob: E2EActor;

            beforeAll(async () => {
                bob = await driver.createActor("bob-private");
                await (await driver.sessions.selfSubmit(bob)).registerKeystore();
            });

            it("confirm it without asking the RPC about the relayer's transaction", async () => {
                const { observed, notes } = await spender("dave-private", [noteValue()]);
                const prepared = await observed.session.prepareTransfer({
                    tokenId: driver.assets.native.id,
                    amount: amountOf(driver.assets.native, 10),
                    inputCommitments: [notes[0]!.commitment],
                    recipientDiscoveryData: { evmAddress: bob.address },
                });
                expect(prepared.relayOptions.length).toBeGreaterThan(0);

                const result = await observed.session.relayTransfer(prepared.relayOptions[0]!);

                expect(result.txReceipt.status).toBe(true);
                expect(result.spentNullifiersConfirmed).toBe(true);
                expectNotLookedUp(observed, result.txReceipt.txHash);
            });
        });

        describeWith(chain, "batchRelay", "a relayed batch withdrawal", () => {
            it("confirm every item without asking the RPC about the relayer's transaction", async () => {
                // Two deposits are two labels, which forces two items (two pool events) into the batch.
                const { observed, notes } = await spender("carol-private", [noteValue(), noteValue()]);
                const dest = await driver.createActor("dest-batch-private", { funded: false });
                const prepared = await observed.session.prepareBatchWithdraw({
                    tokenId: driver.assets.native.id,
                    recipientAddress: dest.address,
                });
                expect(prepared.items).toHaveLength(2);

                const receipt = await observed.session.relayBatchWithdraw(prepared);

                expect(receipt.status).toBe(true);
                for (const note of notes) {
                    expect((await exportedNote(observed.session, note.commitment))?.status).toBe(NoteStatus.SPENT);
                }
                expectNotLookedUp(observed, receipt.txHash);
            });
        });
    });
}
