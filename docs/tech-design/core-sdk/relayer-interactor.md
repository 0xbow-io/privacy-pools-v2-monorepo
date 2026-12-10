# RelayerInteractor (shared interface)

### IRelayerInteractor&lt;TAddress&gt;

`IRelayerInteractor<TAddress>` (`packages/core-sdk/src/interfaces/IRelayerInteractor.ts`) is the chain-agnostic interface for the relayer interaction lifecycle: discovering configured relayers, requesting fee quotes, and submitting transactions through them so `msg.sender` (or the chain's equivalent) is the relayer's address rather than the user's — preserving sender privacy. It is generic over the chain's address type `TAddress` (defaults to EVM's `Address`).

Two concrete implementations exist:

| Implementation | Package | Transport |
| --- | --- | --- |
| `RelayerInteractor` | `packages/evm-sdk` | HTTP client against the relayer's REST API — see [evm-sdk/relayer-interactor.md](../evm-sdk/relayer-interactor.md) for the full method/endpoint/type reference. |
| `StellarRelayerInteractor` | `packages/stellar-sdk` | HTTP client against the same relayer REST routes (`/v1/{quote,relay,details}/stellar/:chainId/...`) — see [relayer/stellar-relayer.md](../relayer/stellar-relayer.md) for the server side (commitment layouts, checks). |

# Dependencies

Implementations inject their own HTTP/transport client (e.g. `IHTTPClient` in the EVM implementation).

# Interface shape

The interface declares the relayer lifecycle methods used across both chains — quoting and relaying for transfers, withdrawals, batch withdrawals, keystore registration (standalone and combined with a withdrawal), stealth withdraw-and-announce, and swaps:

- `getRelayers(): Promise<RelayerInfo<TAddress>[]>`
- `getTransferQuote(relayer, params): Promise<TransferRelayerQuote<TAddress>>`
- `getWithdrawalQuote(relayer, params): Promise<WithdrawalRelayerQuote<TAddress>>`
- `getBatchWithdrawalQuote(relayer, params): Promise<BatchWithdrawalRelayerQuote>`
- `relayBatchWithdrawal(relayer, params): Promise<Hex>`
- `relayTransfer(relayer, params): Promise<Hex>`
- `relayWithdrawal(relayer, params): Promise<Hex>`
- `submitRelayedRegistration(relayer, params): Promise<Hex>`
- `relayRegisterAndWithdrawal(relayer, params): Promise<Hex>`
- `relayWithAnnounce(relayer, params): Promise<Hex>`
- `getSwapQuote(relayer, params): Promise<SwapRelayerQuote | UncommittedQuote>`
- `relaySwap(relayer, params): Promise<Hex>`

**Stellar support (2026-10-01).** `StellarRelayerInteractor` implements quoting (`getWithdrawalQuote` → `/receive`, `getTransferQuote` → `/transfer`, `getBatchWithdrawalQuote` → `/batch`), `relayWithdrawal` (forwards the optional `processorAddress` + `minUnderlyingOut` of a yield withdrawal, routed by the relayer to `router.withdraw_to_underlying`), `relayTransfer` (the relayer submits the pool's own `transact` as gated processor; `amountOut == feeAmount` exactly), `relayBatchWithdrawal` (`relay.relay_batch`), and `relayRegisterAndWithdrawal` (`relay.register_and_relay`; `registration.signature` is the owner's signed Soroban auth entry). Not supported on Stellar (throw): `submitRelayedRegistration` (standalone relayed registration), `relayWithAnnounce` (no ERC-5564), `getSwapQuote` / `relaySwap` (swap subsystem is EVM-only); `extraGas` is rejected (Stellar's `PayoutRouting` has no native-gas leg).

Every method's exact parameter/return shapes, HTTP endpoints, and the EVM-specific quote/commitment semantics (fee drift, zero-recipient sentinel, stealth binding, etc.) are documented per-implementation — see [evm-sdk/relayer-interactor.md](../evm-sdk/relayer-interactor.md), which is the only implementation with a full narrative spec today.

**Quote note counts (2026-11-19).** `TransferQuoteParams` (shared, and so inherited by `WithdrawalQuoteParams`) carries an optional `inputs` — the number of input notes the proof will spend, integer 1..`MAX_INPUTS` — and an optional `outputs` — the number of output notes it will create (change + recipient), integer 1..`MAX_OUTPUTS`; both validated by `makeRelayerAddressSchemas`. Sessions compute `outputs` with `ITransactOrchestrator.previewOutputCount` (see [pool-session.md](pool-session.md) §prepareTransfer). `SwapQuoteParams` is `Omit<TransferQuoteParams, "outputs"> & …` (its schema `.omit({ outputs: true })`): swap quotes take `inputs` only. Swap/reshield sessions send `inputs` only when the caller passes `inputCommitments` at quote time (2026-11-22), with the same count on every quote of the flow. The EVM relayer prices gas per extra input and per output beyond the action's base shape (see [evm-sdk/relayer-interactor.md](../evm-sdk/relayer-interactor.md) `getTransferQuote`); relayers that do not know the fields, including the Stellar quote routes, strip them and price as before. `BatchWithdrawalQuoteParams` takes neither.

**Swap deposit hint (2026-11-21).** `SwapQuoteParams` also carries an optional `deposit: "pool" | "yield"` (schema `z.enum(["pool", "yield"]).optional()`): set when the swap route deposits its output back into the pool inside the aggregator call (same-chain reshield) — `"pool"` into the Entrypoint, `"yield"` through a PPRouter. The EVM relayer adds a reshield deposit surcharge to the swap budget (see [evm-sdk/relayer-interactor.md](../evm-sdk/relayer-interactor.md) `getSwapQuote`); relayers that do not know it strip it. Only `PoolSessionReshield` sends it, on both its preliminary and committed quotes (see [pool-session.md](pool-session.md) §prepareReshieldQuote).

Confirmation is not part of `IRelayerInteractor`: callers watch the returned transaction hash via the chain's own RPC/wait-for-receipt mechanism. A relayer's returned hash is not guaranteed to be the hash that mines — see [evm-sdk/relayer-interactor.md](../evm-sdk/relayer-interactor.md) (1.9.0) for the EVM relayer's stuck-nonce cancel/replace behavior and its `202 Accepted` response-code fix.

---

**Version History**

| Version | Change |
| --- | --- |
| 1.6 | 2026-11-22 — "Quote note counts": swap/reshield sessions now send `SwapQuoteParams.inputs` when the caller passes quote-time `inputCommitments`. |
| 1.5 | 2026-11-21 — New "Swap deposit hint" paragraph: optional `deposit` (`"pool" | "yield"`) on `SwapQuoteParams` and `swapQuoteParamsSchema`; EVM relayer adds a reshield deposit surcharge, sent by `PoolSessionReshield` only. |
| 1.4 | 2026-11-19 — "Quote input count" paragraph becomes "Quote note counts": optional `outputs` on `TransferQuoteParams` (1..`MAX_OUTPUTS`, inherited by withdrawal quote params; omitted from `SwapQuoteParams` and its schema; not batch), computed by `ITransactOrchestrator.previewOutputCount`; EVM relayer prices per extra input and per output beyond the base shape. |
| 1.3 | 2026-11-19 — New "Quote input count" paragraph: optional `inputs` on `TransferQuoteParams` (inherited by withdrawal and swap quote params, not batch), schema-validated 1..`MAX_INPUTS`; EVM relayer prices per input note, other relayers ignore it. |
| 1.2 | 2026-10-01 — `StellarRelayerInteractor` row and new "Stellar support" paragraph: batch quote/relay, yield withdrawal fields, relayed transfer, register-and-withdrawal now implemented on Stellar; unsupported methods listed. Server side documented in the new [relayer/stellar-relayer.md](../relayer/stellar-relayer.md). |
| 1.1 | 2026-09-25 — Doc-only: corrected the "never replaces it" claim above — see evm-sdk/relayer-interactor.md 1.9.0 for the EVM relayer's stuck-nonce cancel/replace behavior and its 202 Accepted response-code fix. |
| 1.0 | 2026-09-16 — Split out of `sdk/relayer-interactor.md` as part of the `packages/sdk` → `core-sdk`/`evm-sdk`/`stellar-sdk` package split. Documents only the shared `IRelayerInteractor<TAddress>` interface shape; the full method/endpoint reference and its version history live in [evm-sdk/relayer-interactor.md](../evm-sdk/relayer-interactor.md) (primary lineage — the original doc's 1.0.0–1.6.1 history). |
