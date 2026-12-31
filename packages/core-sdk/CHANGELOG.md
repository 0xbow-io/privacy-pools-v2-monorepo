# Changelog

All notable changes to `@privacy-pools-v2/core-sdk` are documented in this file.

## Unreleased

- A leaf written without its leading zeros (`0xa` for `0x00…0a`) is found again: `MerkleService.generateMerkleProof` compares leaves by value, and `keystoreLeafCacheSeed` / `stateLeafCacheSeed` leaves are stored as 32-byte hex. Before, a seed built with such leaves was accepted and the withdrawal then failed with `LeafNotFound`. Rotating a revocable key also finds the current keystore leaf by value. A seed leaf that is not 0x-prefixed hex, or is not below the BN254 modulus, now throws `InvalidLeaves`.

## 1.0.2 — 2026-10-20

- `NativeDestinationDepositUnsupported` is now a runtime export of the public barrel. It was exported type-only, so it was `undefined` in the built dist and an `instanceof` check against it was always false. A test now fails if any error class under `src/errors/` is not a runtime export.

## 1.0.1 — 2026-10-20

- `DEFAULT_CIRCUIT_MANIFEST` now points at the trusted-setup ceremony bundle (root `QmWPCQmvkJMtFEyQ94MU2CFniH6u1sbq1AQYDjj4HFpWDX`). The proving and verification key CIDs and digests changed; the wasm entries are unchanged. Proofs built with the 1.0.0 manifest stop verifying once a chain's verifiers are rotated.

## 1.0.0 — 2026-10-19

Initial release.

- Chain-agnostic SDK core: protocol logic, cryptography, note and keystore management, and the generic contract-interactor abstractions that `evm-sdk` and `stellar-sdk` build on.
- Not published on its own: it ships inlined in `@0xbow/privacy-pools-v2-sdk@1.0.0`, the npm package built from `evm-sdk`.
