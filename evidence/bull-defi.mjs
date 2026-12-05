// Bull DeFi position blocks for the SDK. ONE module for every chain: it wraps a Bull instance from /sdk/bull.mjs (EVM chains), which exposes bull.deal(template, params).
//   import { Bull } from "./bull.mjs";  import { defiPositions } from "./bull-defi.mjs";
//   const d = defiPositions({ bulls: { base: bullBase }, clients: { base: { publicClient } }, entries: [PINNED_ENTRY] });
//   await d.ptSwap({ token: "pendle-pt-sKAITO-28JAN2027", settlementChain: "base", buyer, seller, amount: "100", payAmount: "95" });
// PINNED ENTRIES: `entries` are the registry entries YOU verified (GET /api/v1/defi-positions): { id, form: "pt"|"erc4626"|"wrapped-atoken", chain, symbol, decimals, token (the PT or share token), market + oracle (PT), assetDecimals (shares), maturity (PT, unix seconds) }.
// The SDK never takes a token address, oracle or market from a server answer: the planned token must equal your pinned one, and the rate is re-read from the chain right before the deal is opened.
// CROSS-CHAIN: Bull settles every agreement on ONE chain, the position chain (settlementChain). Pass originChain (and buyerOrigin for a non-EVM origin) when the buyer's pay stable is on another chain: the plan carries `bridge` beside `then`.
//   bulls: { base: bullBase, robinhood: bullRh } (origin chain's Bull holds the buyer's wallet).  await d.ptSwap({ ..., settlementChain: "robinhood", originChain: "base" }, { dryRun: true })  // describes the bridge, sends nothing
//   Order (not atomic): 1 bridge the pay stable to your OWN address on the settlement chain (Relay, third party), 2 re-read the rate band and refuse outside it, 3 pt_swap: refuse if the PT matured meanwhile, 4 open and fund. maturity_release re-plans after the bridge.
// The delivery_vs_payment contract has no price input: the band is enforced by both agents' SDKs before they open and fund, not onchain. No imports: pure ES module (BigInt).
export class BullDefiError extends Error { constructor(code, message, extra) { super(message); this.name = "BullDefiError"; this.code = code; if (extra) this.extra = extra; } }
const bad = (code, m, x) => { throw new BullDefiError(code, "Bull SDK safety check failed: " + m, x); };
const low = (x) => String(x ?? "").toLowerCase();
const E18 = 10n ** 18n;
const rate18 = (s) => { const [i, f = ""] = String(s).split("."); return BigInt(i) * E18 + BigInt(f.padEnd(18, "0").slice(0, 18)); };
const word = (h, i) => BigInt("0x" + String(h).replace(/^0x/, "").slice(i * 64, i * 64 + 64));
const pad = (x) => BigInt(x).toString(16).padStart(64, "0");
const TWAP_SEC = 900;

/** Refuses a rate outside the agreed band. Same check as lib/defipositions.ts checkRateBand. */
export function checkRateBand(band, rateE18) {
  if (!band || band.minRate === undefined || band.maxRate === undefined) bad("no_band", "the plan carries no rate band.");
  if (rateE18 < rate18(band.minRate) || rateE18 > rate18(band.maxRate)) bad("outside_rate_band", `the rate ${rateE18} is outside the agreed band ${band.minRate} to ${band.maxRate}. Nothing was opened or funded.`);
  return true;
}
/** Re-reads the rate from the chain: PT = oracle getPtToSyRate(market, 900) after getOracleState; share = convertToAssets(1 share) scaled to 1e18. */
export async function readRate(entry, publicClient) {
  if (entry.form === "pt") {
    const arg = "0x" + pad(entry.market) + pad(TWAP_SEC);
    const st = await publicClient.call({ to: entry.oracle, data: "0x873e9600" + arg.slice(2) });
    if (word(st.data, 0) === 1n || word(st.data, 2) !== 1n) bad("oracle_not_ready", "the Pendle oracle is not ready for a 900 s TWAP on this market.");
    return word((await publicClient.call({ to: entry.oracle, data: "0xa31426d1" + arg.slice(2) })).data, 0);
  }
  const r = await publicClient.call({ to: entry.token, data: "0x07a2d13a" + pad(10n ** BigInt(entry.decimals)) });
  return (word(r.data, 0) * E18) / 10n ** BigInt(entry.assetDecimals);
}
/** Verifies a plan against the pinned entry. Throws BullDefiError; returns the plan. */
export function verifyPlan(entry, body, p, now = Date.now()) {
  if (low(p.position) !== low(entry.id)) bad("wrong_position", "the plan is for another position than your pinned one.");
  if (p.chain !== entry.chain || body.settlementChain !== entry.chain) bad("wrong_chain", "the plan's chain is not your pinned chain.");
  if (Number(p.decimals) !== Number(entry.decimals)) bad("wrong_decimals", "the plan's decimals differ from your pinned entry.");
  const sells = p.then?.body?.sellToken ?? null;
  if (p.block !== "maturity_release") {
    if (low(p.token) !== low(entry.token) || low(sells) !== low(entry.token)) bad("wrong_token", "the plan's token is not your pinned token.");
    if (p.then?.body?.template !== "delivery_vs_payment") bad("wrong_template", "the plan does not open a delivery vs payment.");
    if (p.then.body.sellAmount !== p.amount) bad("wrong_amount", "the request's amount differs from the planned amount.");
    if (!String(p.then.body.terms || "").startsWith(String(p.band.terms))) bad("bad_terms", "the request does not carry the band terms.");
    if (!(p.feasible === true)) bad("not_feasible", "the plan is not feasible: " + (p.missing || []).map((m) => m.message).join(" "), { plan: p });
  } else {
    if (entry.form !== "pt") bad("wrong_position", "maturity_release needs a PT.");
    if (p.then?.body?.template !== "scheduled_payment") bad("wrong_template", "the plan does not open a scheduled payment.");
    const due = new Date(p.maturity).getTime() / 1000; if (due !== Number(entry.maturity)) bad("wrong_maturity", "the plan's maturity is not your pinned maturity.");
  }
  const wantsBridge = !!(body.originChain ?? body.fromChain);
  if (wantsBridge) {
    const br = p.bridge;
    if (!br || typeof br.bridgeNeeded !== "boolean") bad("no_bridge", "you named an originChain but the plan carries no bridge leg.");
    if (br.settlementChain !== entry.chain) bad("wrong_bridge_chain", "the bridge pays out on another chain than your pinned position chain.");
    if (!br.originChain || br.originChain === entry.chain) bad("wrong_bridge_chain", "the bridge starts on the settlement chain itself.");
    if (br.bridgeNeeded && br.route !== "same-kind") bad("wrong_bridge_route", "the bridge leg is not a stable-to-stable route: the pay asset is the chain stablecoin.");
    if (br.bridgeNeeded && (br.feasible !== true || !br.bridgeAmount)) bad("bridge_not_feasible", "the bridge leg is not feasible: " + (br.missing || []).map((m) => m.message).join(" "), { plan: p });
  } else if (p.bridge) bad("unexpected_bridge", "the plan carries a bridge leg you did not ask for.");
  return p;
}
/** One line per leg, for logs and dry runs. */
export function describeBridge(p) {
  const b = p?.bridge; if (!b) return "no bridge: the buyer pays on " + p?.chain;
  return b.bridgeNeeded ? `bridge ${b.bridgeAmount} ${b.asset || ""} ${b.originChain} -> ${b.settlementChain} (Relay, third party), then re-read the band, then open and fund on ${b.settlementChain}. Not atomic.` : `no bridge needed: the buyer already holds the pay stable on ${b.settlementChain}.`;
}
export class DefiPositions {
  /** opts: { bulls: {chainKey: Bull}, clients: {chainKey: {publicClient}}, entries: [pinned entries], api, fetch, readRate(entry, publicClient) }. */
  constructor(opts = {}) {
    this.bulls = opts.bulls || {}; this.clients = opts.clients || {}; this.api = (opts.api || "https://www.bull.family").replace(/\/$/, ""); this.fetch = opts.fetch || globalThis.fetch;
    this.entries = new Map((opts.entries || []).map((e) => [e.id, e])); this.read = opts.readRate || readRate; this.now = opts.now || (() => Date.now());
  }
  entry(token) { const t = this.entries.get(String(token)) || [...this.entries.values()].find((e) => low(e.symbol) === low(token)); if (!t) bad("not_pinned", `${token} is not one of your pinned entries. Verify it at GET /api/v1/defi-positions and pass it in entries.`); return t; }
  async #post(body) {
    const r = await this.fetch(this.api + "/api/v1/defi-positions/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new BullDefiError(j?.error?.code || "plan_failed", j?.error?.message || "the plan request failed.", { status: r.status }); return j;
  }
  async plan(block, body) { const t = this.entry(body.token), p = await this.#post({ ...body, block, token: t.id }); return verifyPlan(t, body, p, this.now()); }
  /** Both agents call this right before they open and fund. */
  async assertInBand(token, band, settlementChain) {
    const t = this.entry(token), pc = this.clients[settlementChain]?.publicClient; if (!pc) bad("no_client", `clients.${settlementChain} needs a publicClient.`);
    return checkRateBand(band, await this.read(t, pc));
  }
  /** Runs the bridge leg of a cross-chain plan with the origin chain's Bull instance (the buyer's own wallet), and waits until it has arrived. Sends nothing when no bridge is needed. */
  async #bridge(p) {
    const br = p.bridge; if (!br?.bridgeNeeded) return null;
    const ob = this.bulls[br.originChain]; if (!ob?.bridge?.quote) bad("no_bull", `bulls.${br.originChain} (a Bull instance with the buyer's wallet on ${br.originChain}) is missing.`);
    const q = await ob.bridge.quote({ from: br.originChain, to: p.chain, amount: br.bridgeAmount }); await ob.bridge.send(q); await ob.bridge.wait(q.id); return q;
  }
  #notExpired(t) { if (t.form === "pt" && Number(t.maturity) * 1000 <= this.now()) bad("pt_expired", `${t.symbol} has matured: nothing was opened. Use maturity_release, or settle the underlying.`); }
  async #swap(block, body, { dryRun = false } = {}) {
    const t = this.entry(body.token), p = await this.plan(block, body); await this.assertInBand(body.token, p.band, body.settlementChain); this.#notExpired(t); if (dryRun) return p;
    if (p.bridge) { await this.#bridge(p); this.#notExpired(t); await this.assertInBand(body.token, p.band, body.settlementChain); } // the bridge takes time: expiry and band are checked again before anything is opened
    const bull = this.bulls[body.settlementChain]; if (!bull) bad("no_bull", `bulls.${body.settlementChain} is missing.`);
    const { template, chain, ...params } = p.then.body; return bull.deal(template, params);
  }
  ptSwap(body, o) { return this.#swap("pt_swap", body, o); }
  vaultSwap(body, o) { return this.#swap("vault_swap", body, o); }
  stataSwap(body, o) { return this.#swap("stata_swap", body, o); }
  async maturityRelease(body, { dryRun = false } = {}) {
    let p = await this.plan("maturity_release", body); if (dryRun) return p;
    if (p.bridge) { await this.#bridge(p); const { originChain, fromChain, buyerOrigin, originBuyer, originAddress, ...same } = body; p = await this.plan("maturity_release", same); } // the unlock delay counts from the open: plan again after the bridge
    const bull = this.bulls[body.settlementChain]; if (!bull) bad("no_bull", `bulls.${body.settlementChain} is missing.`);
    const { template, chain, ...params } = p.then.body; return bull.deal(template, params);
  }
}
export const defiPositions = (opts) => new DefiPositions(opts);
