# Changelog

All notable changes to `@privacy-pools-v2/evm-sdk` are documented in this file.

## 1.2.0 — 2026-11-23

- Ships core-sdk 1.2.0: same-chain reshield sized from one exact-input executor swap (dust ~12 bps on stablecoin pairs, was ~70-90 bps), the new `ReshieldQuoteMoved` error (re-estimate and re-prove), `inputCommitments` on swap/reshield estimate and prepare, and the reshield `deposit` hint on relayer swap quotes.
- Published as `@0xbow/privacy-pools-v2-sdk@1.2.0`.

## 1.1.0 — 2026-11-20

- Ships core-sdk 1.1.0: relayer quotes carry the `inputs`/`outputs` note counts the relayer prices on since #539, and withdraw/transfer sessions send them. Without them a multi-note withdrawal or transfer is quoted as one note and refused.
- LiFi quote and status requests go through an injected `fetch` (#505), so an app can route them like its other traffic; `@lifi/sdk` is no longer a dependency.
- Published as `@0xbow/privacy-pools-v2-sdk@1.1.0` (npm already has 1.0.2 from 2026-10-20).

## 1.0.1 — 2026-10-20

- Ships the core-sdk 1.0.1 `DEFAULT_CIRCUIT_MANIFEST` (trusted-setup ceremony keys). Published as `@0xbow/privacy-pools-v2-sdk@1.0.1`. Integrators on the IPFS path should upgrade before the on-chain verifiers are rotated.

## 1.0.0 — 2026-10-19

Initial release.

- EVM SDK built on `@privacy-pools-v2/core-sdk`: viem- and LiFi-backed chain adapters, pool sessions and the stealth-address module.
- Published to npmjs.org as `@0xbow/privacy-pools-v2-sdk@1.0.0`, with `core-sdk` inlined. Entry points: `.`, `./batch-fee` and `./stealth`.
