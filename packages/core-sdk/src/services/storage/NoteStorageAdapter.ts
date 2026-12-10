import type { ZodType } from "zod";

import type {
    Address,
    INoteStorageAdapter,
    IStorageService,
    NoteManagerState,
} from "../../internal.js";
import {
    AddressSchema,
    InvalidStorageStateError,
    makeNoteManagerStateSchema,
    STORAGE_KEYS,
} from "../../internal.js";

/**
 * Domain-specific storage adapter for NoteManager.
 * Wraps IStorageService with typed methods, hiding raw storage key details.
 *
 * Storage key includes `ownerAddress` so multi-account sessions sharing a
 * single storage backend never collide on a chain-only key (paired fix
 * with the PaymentRequest adapter; see M-5 line 536 / L-17 line 3231).
 *
 * Generic over the chain's address type `TAddress`, like `NoteManager`: the load path validates
 * persisted notes with `makeNoteManagerStateSchema(addressSchema)`, so a non-EVM chain must pass
 * its own address schema (e.g. `StellarAddressSchema`) or its notes (`G…` owner, `C…` token)
 * save fine but fail validation on reload. Defaults to the EVM {@link AddressSchema}.
 */
export class NoteStorageAdapter<TAddress = Address> implements INoteStorageAdapter<TAddress> {
    private readonly version = "v1";
    private readonly key: string;
    private readonly stateSchema: ZodType<NoteManagerState<TAddress>>;
    private readonly defaultState: NoteManagerState<TAddress> = {
        notes: [],
        syncCursor: "0x0",
    };
    constructor(
        private readonly chainId: number,
        private readonly storage: IStorageService,
        private readonly ownerAddress: string,
        addressSchema: ZodType<TAddress> = AddressSchema as unknown as ZodType<TAddress>,
    ) {
        const owner = ownerAddress.toLowerCase();
        this.key = `${this.version}:${STORAGE_KEYS.NOTE_MANAGER_STATE}:${this.chainId}:${owner}`;
        this.stateSchema = makeNoteManagerStateSchema(addressSchema) as unknown as ZodType<
            NoteManagerState<TAddress>
        >;
    }

    // -------------------------------------------------------------------------
    // Full-state operations
    // -------------------------------------------------------------------------

    /** @inheritdoc INoteStorageAdapter.saveState */
    async saveState(state: NoteManagerState<TAddress>): Promise<void> {
        return await this.storage.set(this.key, state);
    }

    /**
     * @inheritdoc INoteStorageAdapter.getState
     * @throws {InvalidStorageStateError} If persisted data fails schema validation.
     */
    async getState(): Promise<NoteManagerState<TAddress> | null> {
        const raw = await this.storage.get<unknown>(this.key);
        if (raw === null) return null;

        const result = this.stateSchema.safeParse(raw);
        if (!result.success) throw new InvalidStorageStateError(this.key);

        return result.data;
    }

    /** @inheritdoc INoteStorageAdapter.clearState */
    async clearState(): Promise<void> {
        return await this.storage.delete(this.key);
    }
}
