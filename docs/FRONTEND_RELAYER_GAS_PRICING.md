# Frontend changes for relayer gas pricing

Nov 23, 2026

## Why

Most prod relay refusals are now caused by the frontend not telling the relayer how many notes a proof spends. The relayer prices gas per note, so a quote without counts is priced as 1 input, and the relay is refused when the real proof spends 2+.

Prod triage, 2026-11-21 (44 refusals on mainnet and Base, all browser users via v2.fastrelay.xyz):

| Cause | Refusals | Fix lives in |
| --- | --- | --- |
| 2-input / 2-output withdrawals quoted as 1 input | 30 | Frontend (this doc) |
| Mainnet reshield swaps over the 2.3M swap budget | 7 | Relayer + SDK (done, needs SDK release) |
| Base yield withdraws just over the 1.3M budget | 4 | Relayer (done) |
| Gas moved between quote and relay | 3 | Relayer (separate work) |

The frontend also re-quotes without counts after a refusal, so every retry fails the same way.

## Required: upgrade the SDK and send note counts

Upgrade to SDK v1.1.0 now, then to the next release (v1.2, not cut yet) when it ships. On every relayer quote, pass the notes the proof will spend: the same ones you pass at relay time.

1. **Withdraw and transfer (v1.1.0).** If you use `prepareWithdraw` / `prepareTransfer`, counts are sent for you. If you call the relayer quote yourself, pass `inputs` (notes spent) and `outputs` (notes created) on the quote params. Get `outputs` from `ITransactOrchestrator.previewOutputCount(inputCommitments, amount, …)`, which needs no proof.
2. **Swap, reshield, cross-chain reshield (next release).** Pass `inputCommitments` (the input note hashes) to:
   - `prepareSwapQuote` (withdraw-and-swap)
   - `estimateReshieldAmount` and `prepareReshieldQuote`
   - `estimateReshieldCrosschainAmount` and `prepareReshieldCrosschainQuote`

   The SDK turns them into `inputs` on every relayer quote in the flow. Omit them and the relayer prices 1 input and refuses a multi-note relay.
3. **Same-chain reshield deposit pricing (next release, automatic).** The SDK now tells the relayer the swap ends in a pool deposit (`deposit: "pool" | "yield"`) so it prices that gas. No frontend change if you go through the pool-session methods. If you build swap quotes by hand, send the same `deposit` value on the preliminary and the committed quote.

Rule of thumb: the note set you quote with must be the note set you relay with. A relay that spends more notes than quoted is refused.

## Required: re-quote correctly after a refusal

A retry must re-quote with the same note counts, or it fails identically. The fee is bound into the proof, so a new quote also means a new proof.

- Re-quote with the same `inputCommitments` / `inputs` / `outputs` as the original attempt.
- Re-prove with the new fee before relaying again; don't resend the old proof.
- If refusals repeat, show the user a clear "gas moved, try again" message instead of looping silently.

**New in the next SDK release: `ReshieldQuoteMoved`.** Same-chain reshields now size the deposit from the swap's guaranteed output, so `prepareReshieldQuote` can throw `ReshieldQuoteMoved` when the price moved between estimate and prepare. Handle it by going back to `estimateReshieldAmount`, re-proving the deposit with the new size, and preparing again. Nothing is committed when it throws. Its `direction` is `"short"` (price fell) or `"surplus"` (price rose); both are handled the same way.

## Nice to have: display fixes

These don't cause refusals, but users read them as lost money (found during the 2026-11-18 reshield dust report).

- **ppUSDC priced as 1:1 with USDC.** ppUSDC is an 18-decimal share worth ~1.0069 USDC. Price it from the vault's share rate (`previewRedeem` / `convertToAssets`), not as USDC.
- **Reshield swap output shows "<0.01 USDC".** Likely a decimals mismatch between USDC (6 dp) and ppUSDC shares (18 dp), not yet confirmed. Format with the output token's own decimals.

## Checklist

- [ ] Bump SDK to v1.1.0
- [ ] Withdraw/transfer quotes send `inputs` and `outputs` (or go through `prepareWithdraw` / `prepareTransfer`)
- [ ] Retries re-quote with the same note set and re-prove
- [ ] Bump SDK to the next release once it's cut
- [ ] Swap and reshield flows pass `inputCommitments` on every estimate AND prepare call
- [ ] Handle `ReshieldQuoteMoved` as re-estimate + re-prove
- [ ] Verify: a 2-note withdraw and a 2-note reshield on mainnet both relay. In the relayer request, the quote body should show `inputs: 2`
- [ ] ppUSDC price and swap-output formatting fixed

Open question: the release date for the next SDK version is not set yet. The prod relayer already prices v1.1.0's `inputs`/`outputs`, so the withdraw/transfer changes can ship now. An older relayer ignores the new fields.
