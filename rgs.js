/* =====================================================================
   rgs.js — outcome source for SINGULARITY.

   Stake Engine is server-authoritative: the game must NOT decide outcomes
   locally. It asks the RGS for a pre-computed round and renders it. This
   module exposes one interface with two implementations:

     • StakeRGS — talks to the live Carrot RGS using the documented
       /wallet/authenticate, /wallet/play and /wallet/end-round endpoints.
       Selected automatically when the game is launched with an `rgs_url`
       query param (Stake injects rgs_url, sessionID, currency, mode, lang).

     • LocalRGS — offline fallback that reuses the SAME verified Engine
       (script.js) to produce identical { round: { payoutMultiplier, events } }
       responses, so the game is fully playable without a server during dev.

   Response shapes mirror the RGS (see Stake's simple_example app):
     authenticate -> { balance: { amount, currency } }
     play         -> { round: { payoutMultiplier, events, state }, balance? }
     end-round    -> { balance: { amount } }
   Monetary amounts are integers in millionths (API_MULTIPLIER = 1e6).
   payoutMultiplier is an integer in hundredths (1150 == 11.5×).
   ===================================================================== */
(function (root) {
  const API_MULTIPLIER = 1_000_000;   // balance/bet amounts are in millionths
  const PAYOUT_BASIS    = 100;        // payoutMultiplier 1150 == 11.5x

  const win = () => (typeof window !== 'undefined' && window.location ? window : null);
  const param = (key) => {
    const w = win();
    return w ? new URLSearchParams(w.location.search).get(key) : null;
  };

  /* ---------------- live Stake RGS client ---------------- */
  class StakeRGS {
    constructor() {
      this.base       = `https://${param('rgs_url')}`;
      this.sessionID  = param('sessionID');
      this.currency   = param('currency') || 'USD';
      this.mode       = param('mode') || 'BASE';
      this.language   = param('language') || 'en';
      this.balance    = 0;
      this.kind       = 'rgs';
    }
    async _post(endpoint, body) {
      const res = await fetch(this.base + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`RGS ${endpoint} -> HTTP ${res.status}`);
      return res.json();
    }
    async authenticate() {
      const r = await this._post('/wallet/authenticate', {
        sessionID: this.sessionID, language: this.language,
      });
      this.balance = r.balance.amount / API_MULTIPLIER;
      return this.balance;
    }
    /* Returns { payoutMultiplier, events, win } for a bet in whole credits. */
    async play(bet) {
      const r = await this._post('/wallet/play', {
        mode: this.mode, currency: this.currency,
        sessionID: this.sessionID, amount: Math.round(bet * API_MULTIPLIER),
      });
      const round = r.round || {};
      const pm = round.payoutMultiplier || 0;
      if (r.balance && r.balance.amount != null) this.balance = r.balance.amount / API_MULTIPLIER;
      return { payoutMultiplier: pm, events: round.events || [], win: bet * pm / PAYOUT_BASIS };
    }
    async endRound() {
      const r = await this._post('/wallet/end-round', { sessionID: this.sessionID });
      if (r.balance && r.balance.amount != null) this.balance = r.balance.amount / API_MULTIPLIER;
      return this.balance;
    }
  }

  /* ---------------- offline local mock (uses the real Engine) ---------------- */
  class LocalRGS {
    constructor(engine, startBalance = 1000) {
      this.engine = engine;
      this.balance = startBalance;
      this.pendingWin = 0;
      this.kind = 'local';
    }
    async authenticate() { return this.balance; }
    async play(bet) {
      this.balance = Math.round((this.balance - bet) * 100) / 100;   // debit stake
      const r = this.engine.resolveRound({ bet });
      this.pendingWin = r.totalWin;                                  // credited at end-round
      return { payoutMultiplier: r.payoutMultiplier, events: r.events, win: r.totalWin };
    }
    async endRound() {
      this.balance = Math.round((this.balance + this.pendingWin) * 100) / 100;
      this.pendingWin = 0;
      return this.balance;
    }
  }

  /* Pick the right source. Live RGS when launched inside Stake (rgs_url
     present); otherwise the local mock for standalone dev/play. */
  function createOutcomeSource(engine, startBalance = 1000) {
    if (param('rgs_url')) return new StakeRGS();
    return new LocalRGS(engine, startBalance);
  }

  const api = { StakeRGS, LocalRGS, createOutcomeSource, API_MULTIPLIER, PAYOUT_BASIS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') root.RGS = api;
})(typeof window !== 'undefined' ? window : globalThis);
