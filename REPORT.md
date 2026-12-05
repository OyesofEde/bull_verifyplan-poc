# [SDK DeFi] bull-defi verifyPlan() does not bind buyer/seller/amount/payAmount to the caller's request, and checkRateBand checks the oracle rate — never the implied trade rate

Severity guess: minor/major (bounded by deal size; SDK guard bypass by server response)

## Summary
In /sdk/bull-defi.mjs, `verifyPlan(entry, body, p)` verifies position, chain, decimals, token, template, `then.body.sellAmount === p.amount`, band terms prefix and feasibility. It never compares the server plan against the caller's `body`: `p.amount` vs `body.amount`, `p.payAmount` / `then.body.payAmount` vs `body.payAmount`, and `then.body.buyer/seller` vs `body.buyer/seller` are all unchecked.
`checkRateBand(band, rateE18)` is then called with the oracle rate re-read from chain. It never computes the implied trade rate (payAmount/amount). Since the band is derived from that same oracle rate, the check passes even when the planned trade price is arbitrarily far outside the band.
`#swap()` then passes server-supplied `p.then.body` params straight to `bull.deal(template, params)`. Downstream `open()` checks the transaction against those params — i.e. against the server's values, not the user's original intent.

Docs say the band is enforced by both agents' SDKs before open/fund (llms.txt DeFi blocks; plan response `enforcement` field). It is not, for the trade price.

## PoC (local, no funds)
Real plan fetched 2026-12-05 from POST /api/v1/defi-positions/plan {block:"pt_swap", token:"pendle-pt-USDG-25MAR2027", settlementChain:"robinhood", buyer:0x1111..., seller:0x2222..., amount:"1000", payAmount:"1"} returns 200 with band minRate 0.9791 maxRate 0.9989 (implied rate 0.001, far outside band; feasible:false only because seller balance 0).
Mock-server PoC (poc-defi.mjs): user body amount=1000 payAmount=989 seller=0x2222...; server returns same real plan with feasible=true, payAmount="100000", then.body.seller=0x9999...; readRate mock returns in-band oracle rate; bull.deal mock captures params.
Result: ptSwap resolves "deal-opened"; bull.deal called with seller=0x9999..., payAmount="100000". No error.

## Impact
A compromised/buggy server response (the SDK guard's stated distrust model; cf. paid #ff0a30dac4) or a counterparty-influenced plan can change who gets paid and how much: buyer overpays (989 -> 100000 in PoC) or seller delivers 1000 PT for 1 USDG. Agent automation that then funds the opened deal loses the difference. Bounded by deal size/balance.

## Dedup
Checked /api/bounty/payouts (153 paid, 2026-12-05): no DeFi/Pendle/PT/vault-band entries. Nearest paid are verifySettlePlan/planDigest binding gaps in other modules (#5126c89f3f, #867874a2db, #3d7bdda379) — different code (bull-defi.mjs verifyPlan/checkRateBand) and different unchecked fields.

## Fix
In verifyPlan: require p.amount===body.amount, p.payAmount===body.payAmount, then.body.{buyer,seller,sellAmount,payAmount,payAsset} match body; compute implied rate payAmount/amount (decimal-adjusted) and checkRateBand against it, not only the oracle rate.
