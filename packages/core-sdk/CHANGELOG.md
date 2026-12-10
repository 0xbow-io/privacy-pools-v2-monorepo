# Changelog

All notable changes to `@privacy-pools-v2/core-sdk` are documented in this file.

## 1.2.0 — 2026-11-23

- Same-chain reshield leaves far less dust. On chains with a LiFi Executor, `estimateReshieldAmount` sizes the deposit from ONE exact-input swap of the whole net (after the relayer fee plus a 25% fee headroom) at its guaranteed output less 2 bps (stablecoin pair) or 10 bps, and `prepareReshieldQuote` composes that same exact-input swap. Default executor slippage is per pair: 10 bps for two stablecoins, else 50 bps. Mainnet fork: USDT->USDC dust ~12 bps, was ~70-90 bps (and ~1.5% before the earlier fixes in this release: no 1% seed buffer on executor routes, executor swaps quoted unpadded first).
- New `ReshieldQuoteMoved` error (amounts code `reshieldQuoteMoved`): `prepareReshieldQuote` throws it when the fresh quote no longer fits the deposit proven from the estimate (`direction` `"short"` or `"surplus"`). Re-run `estimateReshieldAmount`, re-prove the deposit and prepare again; nothing is committed.
- Swap and reshield flows take optional `inputCommitments` (`prepareSwapQuote`, `estimateReshieldAmount` / `prepareReshieldQuote`, `estimateReshieldCrosschainAmount` / `prepareReshieldCrosschainQuote`) and send their count as `inputs` on every relayer quote, so multi-note swaps are priced per note instead of refused.
- Same-chain reshield quotes declare the pool deposit their route runs (`deposit: "pool" | "yield"` on `SwapQuoteParams`), so the relayer prices that gas. Relayers that predate the field ignore it.

## 1.1.0 — 2026-11-20

- Relayer quotes carry the note counts the relayer prices on (#539). Transfer and withdrawal quote params take `inputs` (notes the proof spends) and `outputs` (notes it creates); swap quotes take `inputs` only. `prepareWithdraw` and `prepareTransfer` send them, and `ITransactOrchestrator.previewOutputCount` gives the output count without proving. Relayers that predate the fields ignore them; a relayer that has them refuses a relay whose proof spends more than it quoted.
- `NativeDestinationDepositUnsupported` is a runtime export, so `instanceof` checks on it work (#527).
- `NoteStorageAdapter` validates reloaded notes with the chain's own address schema, so non-EVM notes reload (#527).

## 1.0.1 — 2026-10-20

- `DEFAULT_CIRCUIT_MANIFEST` now points at the trusted-setup ceremony bundle (root `QmWPCQmvkJMtFEyQ94MU2CFniH6u1sbq1AQYDjj4HFpWDX`). The proving and verification key CIDs and digests changed; the wasm entries are unchanged. Proofs built with the 1.0.0 manifest stop verifying once a chain's verifiers are rotated.

## 1.0.0 — 2026-10-19

Initial release.

- Chain-agnostic SDK core: protocol logic, cryptography, note and keystore management, and the generic contract-interactor abstractions that `evm-sdk` and `stellar-sdk` build on.
- Not published on its own: it ships inlined in `@0xbow/privacy-pools-v2-sdk@1.0.0`, the npm package built from `evm-sdk`.
