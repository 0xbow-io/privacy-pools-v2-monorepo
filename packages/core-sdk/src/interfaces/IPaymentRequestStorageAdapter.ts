import type { Address, PaymentRequestServiceState } from "../internal.js";

/**
 * Domain-specific storage interface for PaymentRequestService state.
 * Wraps IStorageService with typed, named methods.
 * Persists open + fulfilled payment requests as a single atomic state blob. Generic over the
 * chain's address type `TAddress` (defaults to EVM `Address`).
 */
export interface IPaymentRequestStorageAdapter<TAddress = Address> {
    /**
     * Persists the full PaymentRequestService state atomically.
     * @param state - The service's request list.
     * @throws {StorageAdapterBaseError}
     */
    saveState(state: PaymentRequestServiceState<TAddress>): Promise<void>;

    /**
     * Retrieves the persisted PaymentRequestService state.
     * @returns The stored state, or null if none exists.
     * @throws {StorageAdapterBaseError} On storage errors or if persisted data fails schema validation.
     */
    getState(): Promise<PaymentRequestServiceState<TAddress> | null>;

    /**
     * Removes the persisted PaymentRequestService state.
     * @throws {StorageAdapterBaseError}
     */
    clearState(): Promise<void>;
}
