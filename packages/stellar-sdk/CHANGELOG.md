# Changelog

All notable changes to `@privacy-pools-v2/stellar-sdk` are documented in this file.

## 1.2.0 — 2026-11-23

- Picks up core-sdk 1.2.0 (exact-input reshield sizing, `ReshieldQuoteMoved`, `inputCommitments` on swap/reshield quotes, reshield `deposit` quote hint). No Stellar-specific changes.

## 1.1.0 — 2026-11-20

- Stellar fixes and blind payment requests on Stellar (#527); persisted Stellar notes now reload, validated with the Stellar address schema.
- Picks up core-sdk 1.1.0 (relayer quote note counts, #539).

## 1.0.1 — 2026-10-20

- Picks up the core-sdk 1.0.1 circuit manifest (trusted-setup ceremony keys). No other changes.

## 1.0.0 — 2026-10-19

Initial release.

- Stellar SDK built on `@privacy-pools-v2/core-sdk`: Soroban- and Freighter-backed chain adapters and pool sessions.
- Not published in this release.
