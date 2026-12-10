import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type {
    EventSnapshot,
    Hash,
    Hex,
    ICryptoService,
    IKeystoreManager,
    KeyPair,
    Note,
    NoteData,
    NoteEvent,
    Secret,
    StellarAddress,
    StellarPoolSession,
    StellarPoolSessionConfig,
} from "../../../src/internal.js";
import {
    createStellarPoolSession,
    decodeNoteData,
    InMemoryStorageService,
    InvalidStorageStateError,
    makePaymentRequestSchemas,
    NoteComputationService,
    NoteManager,
    NoteStatus,
    parsePaymentRequest,
    PaymentRequestService,
    PaymentRequestStorageAdapter,
    PoseidonHashService,
    serializePaymentRequest,
    StellarAddressFieldConverter,
    StellarAddressSchema,
    StellarCryptoService,
    TokenIdFieldSchema,
} from "../../../src/internal.js";

// ─────────────────────────────────────────────────────────────────────────────
// Blind payment requests on Stellar, end to end at the SDK level:
//   recipient generatePaymentRequest -> link -> payer prepareFulfillPaymentRequest
//   -> the Note data the payer's transact would publish -> recipient discoverNotes.
//
// Both sides are real `createStellarPoolSession` sessions: the real PaymentRequestService the
// factory builds, the real TransactOrchestrator (output notes + encrypted note data), real
// StellarCryptoService / Poseidon / NoteComputationService, real NoteDiscoveryService and
// PoolSessionNoteDiscovery. Only chain and prover I/O is stubbed: no proof is generated, and the
// Note event the recipient scans is built from the exact `noteData` the payer handed to
// `encodeTransact`, which is what the pool contract emits.
// ─────────────────────────────────────────────────────────────────────────────

const NETWORK = "Test SDF Network ; September 2015";
const CHAIN_ID = 1;
const RECIPIENT = Keypair.random().publicKey();
const PAYER = Keypair.random().publicKey();
const ASSET = StrKey.encodeContract(Buffer.alloc(32, 7));
const POOL = StrKey.encodeContract(Buffer.alloc(32, 9));
const CURSOR = "0x20" as Hex;
const COMMITMENT_TIMESTAMP = "0x68000000" as Hex;
const REQUESTED = 40_000_000n;
const PAYER_NOTE_VALUE = 100_000_000n;
const LABEL = ("0x" + "00".repeat(31) + "2a") as Hash;

const converter = new StellarAddressFieldConverter();
const hex = (n: bigint): Hex => `0x${n.toString(16)}` as Hex;

let cryptoService: ICryptoService;
let hashService: PoseidonHashService;
let noteComputationService: NoteComputationService;
let recipientViewingKey: KeyPair;
let payerViewingKey: KeyPair;

beforeAll(async () => {
    cryptoService = new StellarCryptoService() as unknown as ICryptoService;
    hashService = await PoseidonHashService.create();
    noteComputationService = new NoteComputationService({
        hashService,
        cryptoService,
        tokenIdFieldSchema: TokenIdFieldSchema,
    });
    recipientViewingKey = cryptoService.generateEphemeralKeyPair();
    payerViewingKey = cryptoService.generateEphemeralKeyPair();
});

function keystoreManager(viewingKey: KeyPair): IKeystoreManager {
    const nullifying = cryptoService.generateSecret();
    return {
        getViewingKeyPair: () => viewingKey,
        getPrivateNullifyingKey: () => nullifying,
        getPrivateRevocableKey: () => nullifying,
        getRevocableKeyIndex: () => "0x0" as Hex,
        applyRotation: vi.fn(),
        isRegistered: () => true,
        markRegistered: vi.fn(),
    } as unknown as IKeystoreManager;
}

/** Bulk-only chain stub: events and leaves by range, never a read keyed on a note. */
function chain(noteEvents: NoteEvent[] = []) {
    const encodeTransact = vi.fn(
        async (_proof: unknown, _signals: unknown, _params: unknown, _noteData: NoteData[]) =>
            "transact-xdr",
    );
    const poolVaultInteractor = {
        getAddress: () => POOL,
        getCurrentCursor: vi.fn(async () => CURSOR),
        // The field-converted tokenId in a decrypted payload is a one-way hash on Stellar; the
        // real adapter resolves it against assets seen on-chain.
        resolveTokenId: vi.fn(async (field: Hex) =>
            field === converter.toTokenIdField(ASSET) ? ASSET : null,
        ),
        getCommitmentTimestamp: vi.fn(async () => COMMITMENT_TIMESTAMP),
        getNullifierTimestamp: vi.fn(async () => "0x0" as Hash),
        isKnownRoot: vi.fn(),
        getStateLeaves: vi.fn(async () => []),
        exportLeafCache: vi.fn(),
        getNoteEvents: vi.fn(async () => noteEvents),
        getTransactedEvents: vi.fn(async () => []),
        extractSpentNullifiers: vi.fn(() => []),
        getDepositedEvents: vi.fn(async () => []),
        getRagequitEvents: vi.fn(async () => []),
        encodeRagequit: vi.fn(),
        encodeTransact,
        submitTransaction: vi.fn(),
    };
    return { poolVaultInteractor, encodeTransact };
}

const emptySnapshot: EventSnapshot = {
    chainId: "0x1" as Hex,
    snapshotBlockNumber: "0x0" as Hex,
    generatedAt: "1970-01-01T00:00:00.000Z",
    deposits: [],
    transacts: [],
    ragequits: [],
    leaves: [],
    keystoreLeaves: [],
};

function session(opts: {
    owner: StellarAddress;
    viewingKey: KeyPair;
    noteManager?: NoteManager<StellarAddress>;
    noteEvents?: NoteEvent[];
}) {
    const { poolVaultInteractor, encodeTransact } = chain(opts.noteEvents);
    const keystoreInteractor = {
        // Registration read for the SPENDER's own account, as every transact does.
        getNullifyingKeyHash: vi.fn(async () => "0x1" as Hex),
        // A blind request must never look the recipient up: there is no address to look up.
        getViewingKey: vi.fn(),
        getKeystoreLeaves: vi.fn(async () => []),
    };
    const relayerInteractor = { getRelayers: vi.fn(async () => []) };
    const aspDataProvider = {
        getRoot: vi.fn(async () => "0x0" as Hash),
        getLeaves: vi.fn(async () => []),
        getLabelStatus: vi.fn(),
        getASPPublicKey: vi.fn(),
        getEventSnapshot: vi.fn(async () => emptySnapshot),
        // Range-based, like the chain read it stands in for.
        getNoteEvents: vi.fn(async () => ({ events: opts.noteEvents ?? [], lastSyncedBlock: CURSOR })),
    };
    const aspClient = {
        getAssociationSetRoot: vi.fn(async () => "0x0" as Hash),
        getAssociationSetLeaves: vi.fn(async () => []),
        getMerkleProof: vi.fn(),
        getLabelStatus: vi.fn(),
        getASPPublicKey: vi.fn(),
    };
    const proofService = {
        proveTransact: vi.fn(async () => ({
            proof: { pi_a: [], pi_b: [], pi_c: [], protocol: "groth16", curve: "bn128" },
            publicSignals: Array.from({ length: 16 }, (_, i) => String(i + 1)),
        })),
        formatForChain: vi.fn(() => ({ a: "0xaa", b: "0xbb", c: "0xcc" })),
    };
    const config = {
        ownerAddress: opts.owner,
        chainId: CHAIN_ID,
        networkPassphrase: NETWORK,
        cryptoService,
        witnessPreparationService: { buildTransactWitness: vi.fn(async () => ({})) },
        proofService,
        entrypointInteractor: {},
        noteManager:
            opts.noteManager ??
            new NoteManager<StellarAddress>({ addressSchema: StellarAddressSchema }),
        keystoreManager: keystoreManager(opts.viewingKey),
        keystoreInteractor,
        hashService,
        merkleService: {},
        poolVaultInteractor,
        aspClient,
        relayerInteractor,
        aspDataProvider,
        rpcInteractor: { waitForTransactionReceipt: vi.fn() },
        noteComputationService,
        // paymentRequestService deliberately omitted: the factory's own default is under test.
    } as unknown as StellarPoolSessionConfig;
    const built: StellarPoolSession = createStellarPoolSession(config);
    return { session: built, encodeTransact, keystoreInteractor, relayerInteractor, aspDataProvider };
}

/** The payer's spendable note: a real Stellar commitment over the payer's field-converted owner. */
function payerNoteManager(): { noteManager: NoteManager<StellarAddress>; note: Note<StellarAddress> } {
    const noteSecret = cryptoService.generateSecret();
    const noteAddressHash = noteComputationService.computeNoteAddressHash(
        converter.toField(PAYER),
        noteSecret,
    );
    const commitment = noteComputationService.computeFullCommitment({
        noteAddressHash,
        tokenId: converter.toTokenIdField(ASSET),
        value: hex(PAYER_NOTE_VALUE),
        label: LABEL,
    });
    const note: Note<StellarAddress> = {
        noteAddressHash,
        commitment,
        value: hex(PAYER_NOTE_VALUE),
        tokenId: ASSET,
        label: LABEL,
        status: NoteStatus.ACTIVE,
        ownerAddress: PAYER,
        noteSecret,
        isOwned: true,
        createdAtBlock: COMMITMENT_TIMESTAMP,
        spentAtBlock: null,
        txHash: ("0x" + "ab".repeat(32)) as Hash,
    };
    const noteManager = new NoteManager<StellarAddress>({ addressSchema: StellarAddressSchema });
    noteManager.addNote(note);
    return { noteManager, note };
}

/** The Note events the pool contract emits for a transact carrying `noteData`. */
function noteEventsFrom(noteData: NoteData[]): NoteEvent[] {
    return noteData.map((d, i) => {
        const { ephemeralPubKey, encryptedPayload } = decodeNoteData(d.data);
        return {
            blockNumber: "0x10" as Hex,
            txHash: ("0x" + (i + 1).toString(16).padStart(2, "0").repeat(32)) as Hash,
            hint: d.hint,
            ephemeralPubKey,
            encryptedPayload,
        };
    });
}

/** Payer side: decode the link, prepare the fulfilling transfer, return what goes on-chain. */
async function pay(link: string) {
    const { noteManager, note } = payerNoteManager();
    const payer = session({ owner: PAYER, viewingKey: payerViewingKey, noteManager });
    const prepared = await payer.session.prepareFulfillPaymentRequest({
        paymentRequest: parsePaymentRequest(link, StellarAddressSchema),
        inputCommitments: [note.commitment],
    });
    const call = payer.encodeTransact.mock.calls.at(-1);
    if (!call) throw new Error("prepareFulfillPaymentRequest never encoded a transact");
    const noteData = call[3];
    return { payer, prepared, noteData };
}

describe("Stellar blind payment requests", () => {
    it("create, pay and discover a request whose link carries no recipient address", async () => {
        const recipient = session({ owner: RECIPIENT, viewingKey: recipientViewingKey });

        // 1. Recipient creates the request; the link is the SDK's own encoding.
        const request = await recipient.session.generatePaymentRequest({
            amount: hex(REQUESTED),
            tokenId: ASSET,
            slots: 2,
        });
        const link = serializePaymentRequest(request);
        expect(link).not.toContain(RECIPIENT);
        expect(Object.keys(JSON.parse(link)).sort()).toEqual(
            ["amount", "expiresAt", "noteAddressHashes", "paymentId", "paymentPubKey", "tag", "tokenId"],
        );
        expect(request.tokenId).toBe(ASSET);

        // 2. Payer fulfils it from the link alone.
        const { payer, prepared, noteData } = await pay(link);
        const [recipientNote] = prepared.executeOptions.recipientPendingNotes;
        expect(BigInt(recipientNote.value)).toBe(REQUESTED);
        expect(request.noteAddressHashes).toContain(recipientNote.noteAddressHash);
        // The payer never resolved the recipient: no keystore lookup, nothing keyed on them.
        expect(payer.keystoreInteractor.getViewingKey).not.toHaveBeenCalled();
        expect(payer.keystoreInteractor.getNullifyingKeyHash).toHaveBeenCalledWith(PAYER);
        // The payment-request note carries the request's tag as its on-chain hint.
        expect(noteData.map((d) => d.hint)).toContain(request.tag);

        // 3. Recipient discovers it from a bulk range scan of those Note events.
        const events = noteEventsFrom(noteData);
        const scanner = session({ owner: RECIPIENT, viewingKey: recipientViewingKey, noteEvents: events });
        await scanner.session.importAccount(await recipient.session.exportAccount());
        const discovered = await scanner.session.discoverNotes();

        expect(discovered).toHaveLength(1);
        const [found] = discovered;
        // The commitment the recipient rebuilds is the one the payer's proof committed to.
        expect(found.commitment).toBe(recipientNote.commitment);
        expect(BigInt(found.value)).toBe(REQUESTED);
        expect(found.tokenId).toBe(ASSET);
        expect(found.ownerAddress).toBe(RECIPIENT);
        expect(found.noteAddressHash).toBe(recipientNote.noteAddressHash);
        // Spendable by the recipient: its slot hash is Poseidon(toField(G…), secret).
        expect(
            noteComputationService.computeNoteAddressHash(
                converter.toField(RECIPIENT),
                found.noteSecret,
            ),
        ).toBe(found.noteAddressHash);

        const { paymentRequests } = await scanner.session.exportAccount();
        expect(paymentRequests?.[0].status).toBe("FULFILLED");
        expect(paymentRequests?.[0].consumedSlots).toEqual([found.noteAddressHash]);
        // Discovery read events by range only.
        expect(scanner.aspDataProvider.getNoteEvents).toHaveBeenCalledWith("0x0", CURSOR);
    });

    it("does not discover a payment for another Stellar account's request", async () => {
        const recipient = session({ owner: RECIPIENT, viewingKey: recipientViewingKey });
        const request = await recipient.session.generatePaymentRequest({
            amount: hex(REQUESTED),
            tokenId: ASSET,
        });
        const { noteData } = await pay(serializePaymentRequest(request));

        const stranger = session({
            owner: Keypair.random().publicKey(),
            viewingKey: cryptoService.generateEphemeralKeyPair(),
            noteEvents: noteEventsFrom(noteData),
        });
        await stranger.session.generatePaymentRequest({ amount: hex(REQUESTED), tokenId: ASSET });
        expect(await stranger.session.discoverNotes()).toEqual([]);
    });

    it("refuse a link whose tokenId is not a Stellar address", async () => {
        const recipient = session({ owner: RECIPIENT, viewingKey: recipientViewingKey });
        const request = await recipient.session.generatePaymentRequest({
            amount: hex(REQUESTED),
            tokenId: ASSET,
        });
        const evmToken = { ...request, tokenId: "0x" + "bb".repeat(20) };
        expect(() => parsePaymentRequest(JSON.stringify(evmToken), StellarAddressSchema)).toThrow();
        // And the EVM-default parser refuses the Stellar link.
        expect(() => parsePaymentRequest(serializePaymentRequest(request))).toThrow();
    });
});

describe("Stellar payment-request persistence", () => {
    function service(storage: InMemoryStorageService) {
        return new PaymentRequestService<StellarAddress>({
            ownerAddress: RECIPIENT,
            addressFieldConverter: converter,
            addressSchema: StellarAddressSchema,
            cryptoService,
            hashService,
            noteComputationService,
            keystoreManager: keystoreManager(recipientViewingKey),
            storageAdapter: new PaymentRequestStorageAdapter<StellarAddress>(
                CHAIN_ID,
                storage,
                RECIPIENT,
                StellarAddressSchema,
            ),
        });
    }

    it("reload a saved request with the same slots and re-derived payment key", async () => {
        const storage = new InMemoryStorageService();
        const created = await service(storage).generate({ amount: hex(REQUESTED), tokenId: ASSET });

        const reloaded = service(storage);
        await reloaded.loadFromStorage();
        const [record] = await reloaded.list();
        expect(record.recipientAddress).toBe(RECIPIENT);
        expect(record.noteAddressHashes).toEqual(created.noteAddressHashes);
        expect(record.paymentPrivKey).toBe(created.paymentPrivKey);
        expect(record.paymentPubKey).toBe(created.paymentPubKey);
    });

    it("the EVM default schema would refuse the same persisted Stellar request", async () => {
        const storage = new InMemoryStorageService();
        await service(storage).generate({ amount: hex(REQUESTED), tokenId: ASSET });
        const evmAdapter = new PaymentRequestStorageAdapter(CHAIN_ID, storage, RECIPIENT);
        await expect(evmAdapter.getState()).rejects.toThrow(InvalidStorageStateError);
    });

    it("derive the payment key from the owner's field element, never the raw StrKey", async () => {
        const record = await service(new InMemoryStorageService()).generate({
            amount: hex(REQUESTED),
            tokenId: ASSET,
        });
        expect(record.paymentPrivKey).toBe(
            cryptoService.derivePaymentRequestKeyPair(
                recipientViewingKey.privateKey as Secret,
                converter.toField(RECIPIENT),
                record.paymentId,
            ).privateKey,
        );
        expect(() =>
            cryptoService.derivePaymentRequestKeyPair(
                recipientViewingKey.privateKey as Secret,
                RECIPIENT as Hex,
                record.paymentId,
            ),
        ).toThrow();
    });

    it("validate imported records with the Stellar schema", async () => {
        const { paymentRequestServiceStateSchema } = makePaymentRequestSchemas(StellarAddressSchema);
        const svc = service(new InMemoryStorageService());
        await svc.generate({ amount: hex(REQUESTED), tokenId: ASSET });
        const [record] = svc.exportState();
        // The real record parses; only the swapped field makes it fail.
        expect(paymentRequestServiceStateSchema.safeParse({ requests: [record] }).success).toBe(true);
        expect(
            paymentRequestServiceStateSchema.safeParse({
                requests: [{ ...record, recipientAddress: "0x" + "11".repeat(20) }],
            }).success,
        ).toBe(false);
        expect(
            paymentRequestServiceStateSchema.safeParse({
                requests: [{ ...record, tokenId: "0x" + "22".repeat(20) }],
            }).success,
        ).toBe(false);
    });
});
