import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type {
    Address,
    Hex,
    IKeystoreManager,
    IPaymentRequestStorageAdapter,
    PaymentRequestServiceState,
    Secret,
} from "../../../src/internal.js";
import {
    CryptoService,
    NoteComputationService,
    PaymentRequestService,
    PoseidonHashService,
} from "../../../src/internal.js";

// ─────────────────────────────────────────────────────────────────────────────
// EVM payment-request byte vectors.
//
// The payment-request subsystem is generic over the chain's address type, and Stellar routes its
// owner address through the chain's field converter before hashing and key derivation. EVM's
// conversion is the identity, so every EVM output must be byte-identical to what the
// EVM-only implementation produced. These vectors were captured from that implementation and
// pin: the derived payment key pair, the slot hashes, the tag, the shareable encoding and the
// persisted/exported record. A drift here breaks every request link already shared and every
// saved request a user restores.
// ─────────────────────────────────────────────────────────────────────────────

const OWNER_CHECKSUMMED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" as Address;
const OWNER_LOWER = OWNER_CHECKSUMMED.toLowerCase() as Address;
const TOKEN_ID = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const VIEWING_PRIV = ("0x" + "11".repeat(32)) as Secret;
const PAYMENT_ID = ("0x" + "22".repeat(32)) as Hex;
const NOW_MS = 1_790_000_000_000;

const EXPECTED_KEY_PAIR = {
    privateKey: "0xc00f42dfa809ecc177518437805f844fbc0ae893f79a2a886b5c998f3f5b7262",
    publicKey: "0x34e51f720b80ed50b39ef256c6cad54fbabf36224c6b1678d4dc5351ad973642",
};

const SLOT_HASHES = [
    "0x1076548ae69492368135c6740353d2081cfa13dfad595c0f69ee62b8d7b4207b",
    "0x256ec12250d9d3d8eb7b92c6b467f56b012647a377e9343000787cfc61daacfb",
    "0x0a098d68f902acf861de6c755c9efee9170bdadf306fe2aa5c1d1aff875449ae",
];
const PAYMENT_ID_1 = "0x" + "01".repeat(32);
const TAG = "0x05bface581ee6177cc19c6c56363a68882f11e8407ac639db991e0d27f1b75e6";
const PAYMENT_PUB_KEY = "0x90edab7358d6b84150764b5b081366cf6f6767801ddc5679106a0d4e68771a22";
const CREATED_AT = "0x000000000000000000000000000000000000000000000000000001a0c4506c00";
const EXPIRES_AT = "0x000000000000000000000000000000000000000000000000000001a0e85cf000";

const EXPECTED_SERIALIZED_REQUEST = JSON.stringify({
    paymentId: PAYMENT_ID_1,
    noteAddressHashes: SLOT_HASHES,
    amount: "0x100",
    tokenId: TOKEN_ID,
    tag: TAG,
    paymentPubKey: PAYMENT_PUB_KEY,
    expiresAt: EXPIRES_AT,
});

const EXPECTED_EXPORT = JSON.stringify([
    {
        paymentId: PAYMENT_ID_1,
        noteAddressHashes: SLOT_HASHES,
        noteSecretsMap: SLOT_HASHES.map((h, i) => [h, "0x" + `0${i + 2}`.repeat(32)]),
        amount: "0x100",
        tokenId: TOKEN_ID,
        tag: TAG,
        paymentPubKey: PAYMENT_PUB_KEY,
        recipientAddress: OWNER_CHECKSUMMED,
        status: "OPEN",
        createdAt: CREATED_AT,
        expiresAt: EXPIRES_AT,
        fulfilledByCommitments: [],
        consumedSlots: [],
    },
]);

let hashService: PoseidonHashService;

beforeAll(async () => {
    hashService = await PoseidonHashService.create();
});

/** Real EVM CryptoService whose secrets are a fixed counter sequence, so outputs are reproducible. */
function deterministicCryptoService(): CryptoService {
    const crypto = new CryptoService();
    let counter = 0;
    crypto.generateSecret = (): Secret => {
        counter += 1;
        return ("0x" + counter.toString(16).padStart(2, "0").repeat(32)) as Secret;
    };
    return crypto;
}

function inMemoryAdapter(): IPaymentRequestStorageAdapter {
    let state: PaymentRequestServiceState | null = null;
    return {
        getState: async () => state,
        saveState: async (s) => {
            state = s;
        },
        clearState: async () => {
            state = null;
        },
    };
}

function keystoreManager(): IKeystoreManager {
    return {
        getViewingKeyPair: () => ({ privateKey: VIEWING_PRIV, publicKey: "0x00" as Hex }),
    } as unknown as IKeystoreManager;
}

function buildService(owner: Address): PaymentRequestService {
    const cryptoService = deterministicCryptoService();
    return new PaymentRequestService({
        ownerAddress: owner,
        cryptoService,
        hashService,
        noteComputationService: new NoteComputationService({ hashService, cryptoService }),
        keystoreManager: keystoreManager(),
        storageAdapter: inMemoryAdapter(),
    });
}

describe("EVM payment-request vectors", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW_MS);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("derive the pinned payment key pair, independent of address case", () => {
        const crypto = new CryptoService();
        const checksummed = crypto.derivePaymentRequestKeyPair(VIEWING_PRIV, OWNER_CHECKSUMMED, PAYMENT_ID);
        const lower = crypto.derivePaymentRequestKeyPair(VIEWING_PRIV, OWNER_LOWER, PAYMENT_ID);
        expect(checksummed).toEqual(EXPECTED_KEY_PAIR);
        expect(lower).toEqual(EXPECTED_KEY_PAIR);
    });

    it("generate the pinned shareable request", async () => {
        const record = await buildService(OWNER_CHECKSUMMED).generate({
            amount: "0x100" as Hex,
            tokenId: TOKEN_ID,
            slots: 3,
        });
        const shareable = {
            paymentId: record.paymentId,
            noteAddressHashes: record.noteAddressHashes,
            amount: record.amount,
            tokenId: record.tokenId,
            tag: record.tag,
            paymentPubKey: record.paymentPubKey,
            expiresAt: record.expiresAt,
        };
        expect(JSON.stringify(shareable)).toBe(EXPECTED_SERIALIZED_REQUEST);
    });

    it("export the pinned persisted record and import it back unchanged", async () => {
        const service = buildService(OWNER_CHECKSUMMED);
        await service.generate({ amount: "0x100" as Hex, tokenId: TOKEN_ID, slots: 3 });
        const exported = service.exportState();
        expect(JSON.stringify(exported)).toBe(EXPECTED_EXPORT);

        const restored = buildService(OWNER_CHECKSUMMED);
        await restored.importState(JSON.parse(EXPECTED_EXPORT));
        // Schema parsing reorders keys, so compare structurally after the round trip.
        expect(restored.exportState()).toEqual(JSON.parse(EXPECTED_EXPORT));
        const [record] = await restored.list();
        // The private key is re-derived on import, never stored; it must match generation.
        expect(record.paymentPrivKey).toBe(
            new CryptoService().derivePaymentRequestKeyPair(
                VIEWING_PRIV,
                OWNER_CHECKSUMMED,
                record.paymentId,
            ).privateKey,
        );
    });
});
