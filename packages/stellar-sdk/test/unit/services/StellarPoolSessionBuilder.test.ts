import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type {
    Hex,
    IStellarRPCInteractor,
} from "../../../src/internal.js";
import {
    FileStorageService,
    InvalidBuilderConfig,
    NoteStatus,
    StellarPoolSessionBuilder,
} from "../../../src/internal.js";
import { cidFor } from "../helpers/ipfsContent.js";
import {
    KEYSTORE_CONTRACT_ID,
    minimalBuilderConfig,
    POOL_CONTRACT_ID,
} from "../helpers/stellarBuilderConfig.js";

const DEPOSIT_WASM_CID = cidFor(new Uint8Array([0xa1]));
const DEPOSIT_PKEY_CID = cidFor(new Uint8Array([0xa2]));
const DEPOSIT_VKEY_CID = cidFor(new Uint8Array([0xa3]));

const OWNER = Keypair.random().publicKey();

function minimalConfig(overrides: Partial<Parameters<typeof StellarPoolSessionBuilder.create>[0]> = {}) {
    return { ...minimalBuilderConfig(OWNER), ...overrides };
}

describe("StellarPoolSessionBuilder", () => {
    describe("create", () => {
        it("build a PoolSession from minimal config", async () => {
            const session = await StellarPoolSessionBuilder.create(minimalConfig());

            expect(session).toBeDefined();
            expect(session.prepareDeposit).toBeTypeOf("function");
            expect(session.prepareTransfer).toBeTypeOf("function");
            expect(session.prepareRageQuit).toBeTypeOf("function");
            expect(session.discoverNotes).toBeTypeOf("function");
            expect(session.exportAccount).toBeTypeOf("function");
        });

        it("build a working session with a keypair wallet interactor configured", async () => {
            const signer = Keypair.random();
            const session = await StellarPoolSessionBuilder.create(
                minimalConfig({
                    walletInteractor: { type: "keypair", secretKey: signer.secret() },
                }),
            );

            expect(session).toBeDefined();
        });

        it("build a session with a freighter wallet interactor defaulting to createFreighterProvider", async () => {
            // No `provider` override — proves the builder wires createFreighterProvider() as the
            // default rather than requiring every caller to build their own adapter.
            const session = await StellarPoolSessionBuilder.create(
                minimalConfig({
                    walletInteractor: { type: "freighter" },
                }),
            );

            expect(session).toBeDefined();
        });

        it("build a session using the IPFS circuit path when circuitGatewayUrls/circuitManifest are supplied", async () => {
            const session = await StellarPoolSessionBuilder.create(
                minimalConfig({
                    circuitArtifactsDir: undefined,
                    circuitGatewayUrls: ["https://ipfs.example.com"],
                    circuitManifest: {
                        deposit: {
                            wasm: DEPOSIT_WASM_CID,
                            provingKey: DEPOSIT_PKEY_CID,
                            verificationKey: DEPOSIT_VKEY_CID,
                        },
                    } as never,
                }),
            );

            expect(session).toBeDefined();
        });

        it("throw InvalidBuilderConfig when protocolKeys is missing and no keystoreManager override", async () => {
            await expect(
                StellarPoolSessionBuilder.create(
                    minimalConfig({ protocolKeys: undefined }),
                ),
            ).rejects.toThrow(InvalidBuilderConfig);
        });

        it("throw InvalidBuilderConfig when no circuit path is configured", async () => {
            await expect(
                StellarPoolSessionBuilder.create(
                    minimalConfig({ circuitArtifactsDir: undefined }),
                ),
            ).rejects.toThrow(InvalidBuilderConfig);
        });

        it("build a session wired to a real StellarRelayerInteractor when relayers is supplied", async () => {
            const relayer = {
                url: "https://relayer1.example.com",
                name: "Test Stellar Relayer",
                chainId: 1,
                chainType: "stellar",
                status: "active" as const,
                address: Keypair.random().publicKey(),
                processorAddress: Keypair.random().publicKey(),
            };

            // Regression coverage for wiring StellarRelayerInteractor (not the EVM-shaped
            // RelayerInteractor) into the builder: its constructor needs the internally-built
            // `proofService`, a config field the generic class's constructor doesn't take, so a
            // wiring mistake that dropped it would surface here as a missing-dependency error.
            const session = await StellarPoolSessionBuilder.create(
                minimalConfig({ relayers: [relayer] }),
            );

            expect(session).toBeDefined();
        });

        it("reload persisted Stellar notes (strkey owner/token) without failing schema validation", async () => {
            const dirPath = mkdtempSync(join(tmpdir(), "stellar-note-storage-"));
            const storage = new FileStorageService({ dirPath, filename: "notes" });
            // NoteStorageAdapter's key layout (`STORAGE_KEYS` is not on core-sdk's public surface).
            const key = `v1:note-manager-state:1:${OWNER.toLowerCase()}`;
            await storage.set(key, {
                notes: [
                    {
                        noteAddressHash: `0x${"11".repeat(32)}`,
                        commitment: "0x2",
                        value: "0x64",
                        tokenId: StrKey.encodeContract(Buffer.alloc(32, 9)),
                        label: "0x3",
                        status: NoteStatus.ACTIVE,
                        ownerAddress: OWNER,
                        noteSecret: "0x4",
                        isOwned: true,
                        createdAtBlock: "0x5",
                        spentAtBlock: null,
                        txHash: "0x6",
                    },
                ],
                syncCursor: "0x5",
            });

            // Before the fix the builder's NoteStorageAdapter validated with the EVM address
            // schema, so `loadFromStorage()` threw InvalidStorageStateError here.
            const session = await StellarPoolSessionBuilder.create(
                minimalConfig({ persistentStorage: { type: "file", dirPath, filename: "notes" } }),
            );

            expect(session).toBeDefined();
        });

        it("route contract event scans through an injected rpcInteractor", async () => {
            const getEvents = vi.fn().mockResolvedValue({ events: [], latestLedger: "0x10" as Hex });
            const rpcInteractor = {
                getLatestLedger: vi.fn().mockResolvedValue("0x10" as Hex),
                getAccount: vi.fn(),
                simulateRead: vi.fn(),
                buildTransaction: vi.fn(),
                submitTransaction: vi.fn(),
                waitForTransactionReceipt: vi.fn(),
                getEvents,
            } as unknown as IStellarRPCInteractor;

            await StellarPoolSessionBuilder.create(minimalConfig({ rpcInteractor }));

            // The builder fires keystore + state-tree leaf warm-ups at construction; both must hit
            // the injected interactor (e.g. an indexer-backed one), not a fresh SorobanRPCInteractor.
            await vi.waitFor(() => {
                const contractIds = getEvents.mock.calls.map(([p]) => p.contractId);
                expect(contractIds).toEqual(expect.arrayContaining([KEYSTORE_CONTRACT_ID, POOL_CONTRACT_ID]));
            });
        });
    });
});
