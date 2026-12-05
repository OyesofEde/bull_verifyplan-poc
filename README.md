# Bull DeFi SDK — verifyPlan() binding PoC

Proof of concept for a bug report to Bull (bull.family/bounty).

## Bug

In `evidence/bull-defi.mjs`, `verifyPlan(entry, body, p)` never binds the
server-returned plan to the caller's request: `amount`, `payAmount`, `buyer`,
and `seller` are unchecked. `checkRateBand()` is called with the oracle rate,
never the implied trade rate (`payAmount / amount`), so a plan whose trade
price is far outside the band still passes. `#swap()` then passes the
server-supplied params straight to `bull.deal()`.

## Run

```sh
node poc-defi.mjs
```

No funds, no network: the server plan and oracle rate are mocked locally.
`evidence/defi-plan-pay1.json` is a real plan response captured 2026-12-05
from `POST /api/v1/defi-positions/plan` with `payAmount: "1"` against a band
of 0.9791–0.9989 (implied rate 0.001), returned with HTTP 200.

## Expected output

The user asks for `amount=1000`, `payAmount=989`, `seller=0x2222…`.
The mock server returns `payAmount=100000`, `seller=0x9999…`, `feasible=true`.
The SDK accepts it and calls `bull.deal` with the attacker's seller and the
inflated payAmount:

```
ptSwap result: deal-opened
VULN: SDK accepted server plan changing seller and payAmount 989 -> 100000; band check passed (oracle rate in band, implied trade rate never checked)
```

Full report: [REPORT.md](REPORT.md).
