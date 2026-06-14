'use strict';
/* =====================================================================
   SINGULARITY  —  Black Hole Slots
   ---------------------------------------------------------------------
   Architecture
     1. Engine   — pure, DOM-free slot mathematics (also unit-testable
                   in Node). Produces a complete, deterministic result
                   object per spin which the UI merely "plays back".
     2. Utils    — formatting, easing, timing helpers.
     3. Audio    — synthesized WebAudio sound effects (no asset files).
     4. FX       — starfield + particle systems on two canvases.
     5. Reel     — physics-based reel animation (accelerate / cruise /
                   brake / bounce) driven by one shared rAF loop.
     6. UI       — game state, orchestration, overlays, cinematics.
   ===================================================================== */

/* ====================================================================
   1. GAME MATH ENGINE  (inlined so the frontend is self-contained —
      a single missing file can never break the game). The math is
      identical to math/engine.js used to generate the Stake bundle.
   ==================================================================== */

const Engine = (() => {

  const REELS = 5;
  const ROWS = 3;
  const LINE_COUNT = 20;
  const rng = () => Math.random();   // late-bound: single swap point for seeding/tests

  /* ---- Symbol definitions. pays[] is indexed by match count and is
     expressed in LINE-BET multiples (line bet = total bet / 20). ---- */
  const SYMBOLS = {
    ROCK:    { glyph: '🌑', name: 'Dark Moon',        tier: 'low',     pays: [0, 0, 0, 7, 16, 55] },
    COMET:   { glyph: '☄️', name: 'Comet',            tier: 'low',     pays: [0, 0, 0, 8, 20, 65] },
    SAT:     { glyph: '🛰️', name: 'Satellite',        tier: 'low',     pays: [0, 0, 0, 9, 24, 75] },
    SCOPE:   { glyph: '🔭', name: 'Observatory',      tier: 'low',     pays: [0, 0, 0, 11, 30, 90] },
    STAR:    { glyph: '⭐', name: 'Neutron Star',     tier: 'low',     pays: [0, 0, 0, 13, 38, 120] },
    PLANET:  { glyph: '🪐', name: 'Ringed Planet',    tier: 'high',    pays: [0, 0, 0, 22, 60, 200] },
    ROCKET:  { glyph: '🚀', name: 'Launch Vehicle',   tier: 'high',    pays: [0, 0, 0, 30, 80, 300] },
    ALIEN:   { glyph: '🧑‍🚀', name: 'Lone Astronaut',  tier: 'high',    pays: [0, 0, 0, 40, 120, 500] },
    GALAXY:  { glyph: '🌌', name: 'Spiral Galaxy',    tier: 'high',    pays: [0, 0, 0, 50, 200, 1000] },
    WILD:    { glyph: '🕳️', name: 'Black Hole Wild',  tier: 'wild',    pays: [0, 0, 0, 50, 200, 1000] },
    SCATTER: { glyph: '💫', name: 'Singularity Core', tier: 'scatter', pays: [0, 0, 0, 0, 0, 0] },
    WORM:    { glyph: '🌀', name: 'Wormhole Beacon',  tier: 'bonus',   pays: [0, 0, 0, 0, 0, 0] },
  };

  /* Scatter pays are expressed in TOTAL-BET multiples (pay anywhere). */
  const SCATTER_PAYS = [0, 0, 0, 3, 15, 75];

  /* ---- 20 paylines. Each entry: row index (0 top / 2 bottom) per reel. */
  const PAYLINES = [
    [1, 1, 1, 1, 1], [0, 0, 0, 0, 0], [2, 2, 2, 2, 2], [0, 1, 2, 1, 0],
    [2, 1, 0, 1, 2], [0, 0, 1, 0, 0], [2, 2, 1, 2, 2], [1, 0, 0, 0, 1],
    [1, 2, 2, 2, 1], [0, 1, 1, 1, 0], [2, 1, 1, 1, 2], [1, 0, 1, 0, 1],
    [1, 2, 1, 2, 1], [0, 1, 0, 1, 0], [2, 1, 2, 1, 2], [1, 1, 0, 1, 1],
    [1, 1, 2, 1, 1], [0, 2, 0, 2, 0], [2, 0, 2, 0, 2], [0, 2, 2, 2, 0],
  ];

  /* ---- Weighted symbol distribution (per cell). Tuned via Monte Carlo
     simulation so total RTP lands between 94% and 97%. ---- */
  const BASE_WEIGHTS = {
    ROCK: 19, COMET: 18, SAT: 16, SCOPE: 14, STAR: 12,
    PLANET: 7, ROCKET: 5, ALIEN: 3.4, GALAXY: 2.4,
    WILD: 2.1, SCATTER: 2.98, WORM: 1.9,
  };

  /* Event Horizon spins use an enriched strip: more premiums, wilds and
     scatters — "enhanced win frequency" inside the time-warp. */
  const EH_WEIGHTS = {
    ROCK: 11, COMET: 11, SAT: 11, SCOPE: 10, STAR: 10,
    PLANET: 11, ROCKET: 9, ALIEN: 7, GALAXY: 5,
    WILD: 6.5, SCATTER: 4.4, WORM: 1.9,
  };

  /* Cascade multiplier ladders (base game / free spins). */
  const BASE_LADDER = [1, 2, 3, 5];
  const FS_LADDER   = [2, 4, 6, 10];

  const FS_AWARD = { 3: 10, 4: 15, 5: 20 };   // scatters -> free spins
  const FS_RETRIGGER = 5;                     // +5 spins on 3+ scatters in FS
  /* Event Horizon is an independent per-spin event (no cross-spin state):
     every paid base spin rolls for it fresh, so each bet is fully
     independent of every previous bet. */
  const EH_CHANCE = 1 / 150;
  const PLANET_CHANCE = 0.12;                 // multiplier planet per cascade
  const PLANET_TABLE = [
    { mult: 2, weight: 60 }, { mult: 3, weight: 30 }, { mult: 5, weight: 10 },
  ];

  /* ---- Wormhole Harvest bonus (triggered by 3+ WORM beacons).
     A fixed number of "harvest spins" on a dedicated strip: dark-matter
     PODs land carrying credit values (total-bet multiples); HARVESTER
     drones collect every visible pod — twice over if two drones land.
     Pure collect mode: no lines, no cascades, no scatters. ---- */
  const WH_AWARD = { 3: 10, 4: 12, 5: 15 };   // beacons -> harvest spins
  const WH_POD_CHANCE  = 0.28;                // per-cell pod probability
  const WH_HARV_CHANCE = 0.040;               // per-cell harvester probability
  const WH_POD_TABLE = [                      // pod value (× total bet)
    { v: 0.2, weight: 24 }, { v: 0.4, weight: 20 }, { v: 0.6, weight: 15 },
    { v: 1,   weight: 14 }, { v: 2,   weight: 10 }, { v: 3,   weight: 6  },
    { v: 5,   weight: 5   }, { v: 10, weight: 3   }, { v: 20, weight: 1.6 },
    { v: 50,  weight: 0.4 },
  ];
  const WH_POD_TOTAL_W = WH_POD_TABLE.reduce((a, p) => a + p.weight, 0);

  /* ------------------------------------------------------------------
     Weighted draw tables (precomputed cumulative arrays).
  ------------------------------------------------------------------ */
  function buildTable(weightMap, excluded = []) {
    const entries = [];
    let total = 0;
    for (const [id, w] of Object.entries(weightMap)) {
      if (excluded.includes(id)) continue;
      total += w;
      entries.push({ id, cum: total });
    }
    return { entries, total };
  }

  const T_BASE    = buildTable(BASE_WEIGHTS);
  const T_BASE_NS = buildTable(BASE_WEIGHTS, ['SCATTER', 'WORM']);  // refills/fillers: no specials
  const T_FREE    = buildTable(BASE_WEIGHTS, ['WORM']);             // wormholes can't form inside the well
  const T_EH      = buildTable(EH_WEIGHTS);
  const T_EH_NS   = buildTable(EH_WEIGHTS, ['SCATTER', 'WORM']);

  function draw(table) {
    const r = rng() * table.total;
    for (const e of table.entries) if (r < e.cum) return e.id;
    return table.entries[table.entries.length - 1].id;
  }

  function drawPlanet() {
    const total = PLANET_TABLE.reduce((a, p) => a + p.weight, 0);
    let r = rng() * total;
    for (const p of PLANET_TABLE) { r -= p.weight; if (r < 0) return p.mult; }
    return 2;
  }

  /* Random "decor" symbol for reel-strip filler while spinning (UI use). */
  function randomFiller() { return draw(T_BASE_NS); }

  /* ------------------------------------------------------------------
     Grid generation — grid[col][row]. Max one scatter per reel.
  ------------------------------------------------------------------ */
  function spinColumn(table, tableNS) {
    const col = [];
    const seen = { SCATTER: false, WORM: false };   // max one of each per reel
    for (let r = 0; r < ROWS; r++) {
      let id = draw(table);
      if (id === 'SCATTER' || id === 'WORM') {
        if (seen[id]) id = draw(tableNS);
        else seen[id] = true;
      }
      col.push(id);
    }
    return col;
  }

  function generateGrid(table, tableNS) {
    const g = [];
    for (let c = 0; c < REELS; c++) g.push(spinColumn(table, tableNS));
    return g;
  }

  const cloneGrid = (g) => g.map((c) => c.slice());
  const round2 = (n) => Math.round(n * 100) / 100;

  /* ------------------------------------------------------------------
     Payline evaluation. Wilds substitute everything except scatter.
     A run of leading wilds is also scored as its own (wild) win and
     the better of the two interpretations is paid.
  ------------------------------------------------------------------ */
  function evalLines(grid) {
    const wins = [];
    for (let li = 0; li < PAYLINES.length; li++) {
      const line = PAYLINES[li];
      const cells = line.map((row, col) => grid[col][row]);

      let lead = 0;
      while (lead < REELS && cells[lead] === 'WILD') lead++;

      let best = null;
      if (lead >= 3) {
        const pay = SYMBOLS.WILD.pays[lead];
        if (pay > 0) best = { symbol: 'WILD', count: lead, pay };
      }
      if (lead < REELS) {
        const s = cells[lead];
        if (s !== 'SCATTER' && s !== 'WORM') {
          let count = 0;
          for (let i = 0; i < REELS; i++) {
            if (cells[i] === s || cells[i] === 'WILD') count++;
            else break;
          }
          const pay = SYMBOLS[s].pays[count] || 0;
          if (pay > 0 && (!best || pay > best.pay)) best = { symbol: s, count, pay };
        }
      }
      if (best) {
        const positions = [];
        for (let c = 0; c < best.count; c++) positions.push({ col: c, row: line[c] });
        wins.push({ line: li, symbol: best.symbol, count: best.count, pay: best.pay, positions });
      }
    }
    return wins;
  }

  function uniquePositions(wins) {
    const set = new Set();
    for (const w of wins) for (const p of w.positions) set.add(p.col + ':' + p.row);
    return set;
  }

  /* Remove winning cells, drop survivors, refill from the top
     (refills never contain scatters — scatters pay on the initial drop). */
  function collapse(grid, removedSet, tableNS) {
    const out = [];
    for (let c = 0; c < REELS; c++) {
      const survivors = [];
      for (let r = 0; r < ROWS; r++) {
        if (!removedSet.has(c + ':' + r)) survivors.push(grid[c][r]);
      }
      const fresh = [];
      for (let k = survivors.length; k < ROWS; k++) fresh.push(draw(tableNS));
      out.push(fresh.concat(survivors));
    }
    return out;
  }

  function specialInfo(grid, symbol) {
    const positions = [];
    for (let c = 0; c < REELS; c++)
      for (let r = 0; r < ROWS; r++)
        if (grid[c][r] === symbol) positions.push({ col: c, row: r });
    return { count: positions.length, positions };
  }
  const scatterInfo = (grid) => specialInfo(grid, 'SCATTER');
  const wormInfo    = (grid) => specialInfo(grid, 'WORM');

  /* ------------------------------------------------------------------
     playSpin — resolves an entire spin (all cascade steps) up-front.
     mode: 'base' | 'free'. Fully stateless: the result depends only on
     this call's RNG draws, never on previous spins.
  ------------------------------------------------------------------ */
  function playSpin({ bet, mode = 'base' }) {
    const isFree = mode === 'free';
    const eventHorizon = !isFree && rng() < EH_CHANCE;
    const table   = eventHorizon ? T_EH : (isFree ? T_FREE : T_BASE);
    const tableNS = eventHorizon ? T_EH_NS : T_BASE_NS;
    const ladder  = isFree ? FS_LADDER : BASE_LADDER;
    const lineBet = bet / LINE_COUNT;

    let grid = generateGrid(table, tableNS);
    const initialGrid = cloneGrid(grid);
    const steps = [];
    let lineWinTotal = 0;
    let guard = 0;

    while (guard++ < 40) {
      const wins = evalLines(grid);
      if (!wins.length) break;
      const mult = ladder[Math.min(steps.length, ladder.length - 1)];
      const planet = rng() < PLANET_CHANCE ? drawPlanet() : null;
      const baseSum = wins.reduce((a, w) => a + w.pay, 0) * lineBet;
      const win = round2(baseSum * mult * (planet || 1));
      const removed = uniquePositions(wins);
      const gridBefore = cloneGrid(grid);
      grid = collapse(grid, removed, tableNS);
      steps.push({
        grid: gridBefore, wins, mult, planet, win,
        removed: [...removed].map((k) => { const [c, r] = k.split(':'); return { col: +c, row: +r }; }),
        gridAfter: cloneGrid(grid),
      });
      lineWinTotal = round2(lineWinTotal + win);
    }

    const sc = scatterInfo(initialGrid);
    const scatterWin = round2((SCATTER_PAYS[Math.min(sc.count, 5)] || 0) * bet);
    const freeSpins = !isFree && sc.count >= 3 ? FS_AWARD[Math.min(sc.count, 5)] : 0;
    const retrigger = isFree && sc.count >= 3 ? FS_RETRIGGER : 0;

    /* Wormhole Harvest trigger — base/EH paid spins only (the strip
       used during free spins contains no beacons). */
    const wm = isFree ? { count: 0, positions: [] } : wormInfo(initialGrid);
    const harvestSpins = wm.count >= 3 ? WH_AWARD[Math.min(wm.count, 5)] : 0;

    return {
      bet, mode, eventHorizon, initialGrid, steps,
      finalGrid: cloneGrid(grid),
      scatter: { count: sc.count, positions: sc.positions, win: scatterWin },
      wormhole: { count: wm.count, positions: wm.positions, spins: harvestSpins },
      freeSpins, retrigger, lineWinTotal,
      totalWin: round2(lineWinTotal + scatterWin),
    };
  }

  /* ------------------------------------------------------------------
     playWormholeSpin — one harvest spin. Returns a 5×3 grid of cells:
       { kind: 'VOID' }                — drifting debris, pays nothing
       { kind: 'POD',  value }        — dark-matter pod, value × total bet
       { kind: 'HARV' }               — harvester drone, collects all pods
     win = (sum of pod values) × (number of harvesters), 0 if none land.
  ------------------------------------------------------------------ */
  function drawPodValue(bet) {
    let r = rng() * WH_POD_TOTAL_W;
    for (const p of WH_POD_TABLE) { r -= p.weight; if (r < 0) return round2(p.v * bet); }
    return round2(WH_POD_TABLE[0].v * bet);
  }

  function playWormholeSpin({ bet }) {
    const grid = [];
    let podSum = 0;
    let harvesters = 0;
    const pods = [];
    const harvs = [];
    for (let c = 0; c < REELS; c++) {
      const col = [];
      for (let r = 0; r < ROWS; r++) {
        const roll = rng();
        if (roll < WH_HARV_CHANCE) {
          col.push({ kind: 'HARV' });
          harvesters++;
          harvs.push({ col: c, row: r });
        } else if (roll < WH_HARV_CHANCE + WH_POD_CHANCE) {
          const value = drawPodValue(bet);
          col.push({ kind: 'POD', value });
          podSum = round2(podSum + value);
          pods.push({ col: c, row: r, value });
        } else {
          col.push({ kind: 'VOID' });
        }
      }
      grid.push(col);
    }
    const win = harvesters > 0 ? round2(podSum * harvesters) : 0;
    return { grid, pods, harvs, harvesters, podSum, win };
  }

  /* ------------------------------------------------------------------
     resolveRound — resolves ONE complete, independent bet: the base
     spin plus any free spins or Wormhole Harvest it triggers, all from
     fresh RNG draws. Returns the canonical stateless outcome used by
     both the demo UI and the Stake Engine static-file exporter.

     payoutMultiplier follows the Stake convention: an integer equal to
     (total win / bet) × 100  (e.g. 1150 == 11.5×).
  ------------------------------------------------------------------ */
  /* Compact a playSpin result into an ordered, renderable event list.
     `tag` distinguishes base ('reveal') from free-spin ('freeReveal'). */
  function spinEvents(res, tag) {
    const out = [{
      type: tag,
      board: res.initialGrid,
      eventHorizon: res.eventHorizon || false,
    }];
    res.steps.forEach((s, i) => {
      out.push({
        type: 'cascade', index: i,
        wins: s.wins.map((w) => ({ symbol: w.symbol, count: w.count, pay: w.pay, positions: w.positions })),
        mult: s.mult, planet: s.planet, win: s.win,
        boardAfter: s.gridAfter,
      });
    });
    if (res.scatter.count >= 3 && res.scatter.win > 0) {
      out.push({ type: 'scatterPay', count: res.scatter.count, positions: res.scatter.positions, win: res.scatter.win });
    }
    return out;
  }

  function resolveRound({ bet = 1 } = {}) {
    const events = [];
    let total = 0;

    const base = playSpin({ bet, mode: 'base' });
    total = round2(total + base.totalWin);
    for (const e of spinEvents(base, 'reveal')) events.push(e);

    if (base.scatter.count >= 3) {
      events.push({ type: 'freeSpinsAwarded', scatters: base.scatter.count, spins: base.freeSpins });
    }
    if (base.wormhole.count >= 3) {
      events.push({ type: 'wormholeAwarded', beacons: base.wormhole.count,
        positions: base.wormhole.positions, spins: base.wormhole.spins });
    }

    if (base.freeSpins > 0) {
      let remaining = base.freeSpins, played = 0, fsWin = 0, guard = 0;
      events.push({ type: 'freeSpinsStart', awarded: base.freeSpins });
      while (remaining > 0 && guard++ < 1000) {
        remaining--; played++;
        const fr = playSpin({ bet, mode: 'free' });
        fsWin = round2(fsWin + fr.totalWin);
        const sub = spinEvents(fr, 'freeReveal');
        sub[0].spin = played;
        for (const e of sub) events.push(e);
        if (fr.retrigger) {
          remaining += fr.retrigger;
          events.push({ type: 'freeSpinsRetrigger', added: fr.retrigger, remaining });
        }
      }
      total = round2(total + fsWin);
      events.push({ type: 'freeSpinsEnd', played, win: fsWin });
    }

    if (base.wormhole.spins > 0) {
      let whWin = 0;
      events.push({ type: 'wormholeStart', spins: base.wormhole.spins });
      for (let s = 0; s < base.wormhole.spins; s++) {
        const w = playWormholeSpin({ bet });
        whWin = round2(whWin + w.win);
        events.push({
          type: 'harvestSpin', spin: s + 1,
          grid: w.grid, pods: w.pods, harvesters: w.harvesters,
          harvs: w.harvs, win: w.win,
        });
      }
      total = round2(total + whWin);
      events.push({ type: 'wormholeEnd', win: whWin });
    }

    const payoutMultiplier = Math.round((total / bet) * 100);
    events.push({ type: 'roundEnd', totalWin: total, payoutMultiplier });

    return { totalWin: total, payoutMultiplier, events };
  }

  return {
    REELS, ROWS, LINE_COUNT,
    SYMBOLS, PAYLINES, SCATTER_PAYS,
    BASE_LADDER, FS_LADDER, FS_AWARD, FS_RETRIGGER,
    WH_AWARD, EH_CHANCE,
    playSpin, playWormholeSpin, resolveRound, randomFiller, evalLines,
  };
})();

if (typeof window !== 'undefined') window.Engine = Engine;




/* =====================================================================
   1.5 SYMBOL ART — custom vector symbols (replaces emoji glyphs).
   Each entry is an inline SVG sized in em units via CSS (.sym svg),
   so it inherits the cell's fluid font-size. Gradient ids are prefixed
   per symbol; duplicate ids across identical cells resolve to the same
   definition, which is safe.
   ===================================================================== */
const SYMBOL_ART = {

  /* Dark Moon — limb-darkened sphere, maria, rim-lit craters, hard terminator */
  ROCK: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-rk1" cx="34%" cy="28%" r="85%">'
    + '<stop offset="0%" stop-color="#c6cdde"/><stop offset="38%" stop-color="#7e8aa2"/>'
    + '<stop offset="72%" stop-color="#3c4458"/><stop offset="100%" stop-color="#10131c"/></radialGradient>'
    + '<radialGradient id="sa-rk2" cx="74%" cy="76%" r="78%">'
    + '<stop offset="0%" stop-color="#000208" stop-opacity="0.78"/>'
    + '<stop offset="48%" stop-color="#000208" stop-opacity="0.42"/>'
    + '<stop offset="100%" stop-color="#000208" stop-opacity="0"/></radialGradient></defs>'
    + '<circle cx="32" cy="32" r="24" fill="url(#sa-rk1)"/>'
    + '<ellipse cx="25" cy="21" rx="9" ry="6" fill="#2b3140" opacity="0.5" transform="rotate(-14 25 21)"/>'
    + '<ellipse cx="39" cy="31" rx="7" ry="4.6" fill="#333a4b" opacity="0.45"/>'
    + '<ellipse cx="22" cy="30" rx="4" ry="3.3" fill="#1d212c"/>'
    + '<path d="M18.4 28.4 a4 3.3 0 0 1 6.2 -0.9" fill="none" stroke="#cdd5e6" stroke-width="0.8" opacity="0.55"/>'
    + '<ellipse cx="33" cy="42" rx="3.2" ry="2.6" fill="#1d212c"/>'
    + '<path d="M30.2 40.8 a3.2 2.6 0 0 1 5 -0.7" fill="none" stroke="#b9c2d6" stroke-width="0.7" opacity="0.5"/>'
    + '<ellipse cx="42" cy="20" rx="2.4" ry="2" fill="#20242f"/>'
    + '<path d="M40 19 a2.4 2 0 0 1 3.8 -0.5" fill="none" stroke="#cdd5e6" stroke-width="0.6" opacity="0.5"/>'
    + '<circle cx="16" cy="38" r="1.7" fill="#191d27"/>'
    + '<circle cx="28" cy="14" r="1.3" fill="#20242f"/>'
    + '<circle cx="45" cy="38" r="1.5" fill="#181c26"/>'
    + '<circle cx="36" cy="25" r="1" fill="#252a37"/>'
    + '<circle cx="32" cy="32" r="24" fill="url(#sa-rk2)"/>'
    + '<path d="M11.2 21.5 A24 24 0 0 1 41 9.2" fill="none" stroke="#e6ecf8" stroke-width="1.5" stroke-linecap="round" opacity="0.8"/>'
    + '</svg>',

  /* Comet — rocky nucleus, layered coma, separated ion + dust tails */
  COMET: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><linearGradient id="sa-cm1" x1="0%" y1="0%" x2="100%" y2="100%">'
    + '<stop offset="0%" stop-color="#38bdf8" stop-opacity="0"/>'
    + '<stop offset="55%" stop-color="#7dd9fb" stop-opacity="0.5"/>'
    + '<stop offset="100%" stop-color="#eafaff" stop-opacity="0.95"/></linearGradient>'
    + '<linearGradient id="sa-cm2" x1="0%" y1="0%" x2="100%" y2="100%">'
    + '<stop offset="0%" stop-color="#ffe9c4" stop-opacity="0"/>'
    + '<stop offset="60%" stop-color="#fff3da" stop-opacity="0.4"/>'
    + '<stop offset="100%" stop-color="#fffdf6" stop-opacity="0.8"/></linearGradient>'
    + '<radialGradient id="sa-cm3" cx="42%" cy="40%" r="62%">'
    + '<stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/>'
    + '<stop offset="45%" stop-color="#c8efff" stop-opacity="0.55"/>'
    + '<stop offset="100%" stop-color="#7dd9fb" stop-opacity="0"/></radialGradient>'
    + '<radialGradient id="sa-cm4" cx="36%" cy="34%" r="75%">'
    + '<stop offset="0%" stop-color="#efe9dd"/><stop offset="55%" stop-color="#9b937f"/>'
    + '<stop offset="100%" stop-color="#464033"/></radialGradient></defs>'
    + '<path d="M2 4 L46.5 38.5 L43 45.5 Z" fill="url(#sa-cm1)" opacity="0.9"/>'
    + '<path d="M10 2 L48.5 36 L46 41 Z" fill="url(#sa-cm1)" opacity="0.5"/>'
    + '<path d="M8 16 Q28 20 43.5 41 L40 46.5 Q24 30 5 21 Z" fill="url(#sa-cm2)"/>'
    + '<circle cx="45" cy="43" r="15" fill="url(#sa-cm3)"/>'
    + '<path d="M40.5 38 L45 36.6 L49.6 38.4 L51.2 43 L49 47.6 L44 48.6 L39.8 45.6 L39.2 41.4 Z" fill="url(#sa-cm4)"/>'
    + '<ellipse cx="43" cy="42" rx="1.8" ry="1.4" fill="#3a352b" opacity="0.8"/>'
    + '<circle cx="47.5" cy="45.5" r="1.1" fill="#332f26" opacity="0.8"/>'
    + '<circle cx="42.5" cy="38.8" r="1.4" fill="#fdfcf8" opacity="0.85"/>'
    + '<circle cx="14" cy="30" r="0.9" fill="#bfe9fb" opacity="0.7"/>'
    + '<circle cx="24" cy="10" r="0.8" fill="#eafaff" opacity="0.6"/>'
    + '</svg>',

  /* Satellite — gold MLI foil bus, gridded solar arrays with sheen, comms dish */
  SAT: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><linearGradient id="sa-st1" x1="0%" y1="0%" x2="100%" y2="0%">'
    + '<stop offset="0%" stop-color="#16357c"/><stop offset="45%" stop-color="#2b5cc0"/>'
    + '<stop offset="60%" stop-color="#5d8ae0"/><stop offset="100%" stop-color="#142e6b"/></linearGradient>'
    + '<linearGradient id="sa-st2" x1="0%" y1="0%" x2="0%" y2="100%">'
    + '<stop offset="0%" stop-color="#ffe9b0"/><stop offset="40%" stop-color="#e9b65a"/>'
    + '<stop offset="100%" stop-color="#a4711f"/></linearGradient>'
    + '<radialGradient id="sa-st3" cx="42%" cy="36%" r="75%">'
    + '<stop offset="0%" stop-color="#fbfdff"/><stop offset="60%" stop-color="#ccd6e4"/>'
    + '<stop offset="100%" stop-color="#8b99ad"/></radialGradient></defs>'
    + '<g transform="rotate(-14 32 32)">'
    + '<rect x="3" y="26" width="16.5" height="13" rx="1.2" fill="url(#sa-st1)" stroke="#7da4ec" stroke-width="0.8"/>'
    + '<rect x="44.5" y="26" width="16.5" height="13" rx="1.2" fill="url(#sa-st1)" stroke="#7da4ec" stroke-width="0.8"/>'
    + '<path d="M8.5 26v13 M14 26v13 M50 26v13 M55.5 26v13 M3 32.5h16.5 M44.5 32.5h16.5" stroke="#0d2150" stroke-width="0.7" opacity="0.85"/>'
    + '<path d="M3 27.5 L19.5 26 L19.5 29.5 L3 31.5 Z" fill="#ffffff" opacity="0.22"/>'
    + '<path d="M44.5 27.5 L61 26 L61 29.5 L44.5 31.5 Z" fill="#ffffff" opacity="0.18"/>'
    + '<rect x="19.5" y="31" width="4" height="3" fill="#8d97a8"/>'
    + '<rect x="40.5" y="31" width="4" height="3" fill="#6f7889"/>'
    + '<path d="M24.5 23 L42.5 23 L40 19.5 L27 19.5 Z" fill="#ffe9b0"/>'
    + '<rect x="24.5" y="23" width="18" height="18" rx="1.6" fill="url(#sa-st2)"/>'
    + '<path d="M27 25 l4 1.4 M33 24.5 l5 2 M28 30 l6 1.2 M36 31 l4.5 1.6 M27 35.5 l5 1.2 M35 37 l5 1" stroke="#7c540f" stroke-width="0.7" opacity="0.55"/>'
    + '<rect x="29" y="41" width="9" height="2.2" fill="#e8eef5"/>'
    + '<line x1="33.5" y1="19.5" x2="33.5" y2="14.5" stroke="#cbd5e1" stroke-width="1.6"/>'
    + '<ellipse cx="33.5" cy="11" rx="8" ry="5.6" fill="url(#sa-st3)"/>'
    + '<ellipse cx="33.5" cy="11.8" rx="5.6" ry="3.6" fill="#73818f" opacity="0.5"/>'
    + '<line x1="33.5" y1="11.8" x2="33.5" y2="6.4" stroke="#aebacb" stroke-width="1"/>'
    + '<circle cx="33.5" cy="6" r="1.2" fill="#ff7d7d"/>'
    + '<circle cx="3.8" cy="27" r="0.9" fill="#7CFC9B"/>'
    + '<circle cx="60.2" cy="38" r="0.9" fill="#ff6b6b"/>'
    + '</g></svg>',

  /* Observatory — night dome on a ridge, open shutter, telescope inside, lit door */
  SCOPE: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-ob1" cx="36%" cy="30%" r="85%">'
    + '<stop offset="0%" stop-color="#e9eef7"/><stop offset="50%" stop-color="#9faec6"/>'
    + '<stop offset="100%" stop-color="#3f4a61"/></radialGradient>'
    + '<linearGradient id="sa-ob2" x1="0%" y1="0%" x2="0%" y2="100%">'
    + '<stop offset="0%" stop-color="#46536c"/><stop offset="100%" stop-color="#1f2737"/></linearGradient>'
    + '<linearGradient id="sa-ob3" x1="0%" y1="100%" x2="80%" y2="0%">'
    + '<stop offset="0%" stop-color="#bcd9ff" stop-opacity="0"/>'
    + '<stop offset="100%" stop-color="#dcebff" stop-opacity="0.35"/></linearGradient></defs>'
    + '<circle cx="12" cy="10" r="1" fill="#dce6f5" opacity="0.85"/>'
    + '<circle cx="22" cy="6" r="0.7" fill="#aebed8" opacity="0.7"/>'
    + '<circle cx="53" cy="8" r="0.9" fill="#dce6f5" opacity="0.8"/>'
    + '<circle cx="59" cy="18" r="0.6" fill="#aebed8" opacity="0.6"/>'
    + '<circle cx="7" cy="24" r="0.6" fill="#aebed8" opacity="0.6"/>'
    + '<path d="M35 17 L56 3.5 L59 9 L40 25 Z" fill="url(#sa-ob3)"/>'
    + '<path d="M0 56 Q14 47 32 49 Q50 51 64 46 L64 64 L0 64 Z" fill="#0d1322"/>'
    + '<path d="M0 56 Q14 47 32 49 Q50 51 64 46" fill="none" stroke="#222c44" stroke-width="1.2"/>'
    + '<rect x="17" y="37" width="30" height="15" rx="1.5" fill="url(#sa-ob2)"/>'
    + '<rect x="29" y="43" width="6.5" height="9" rx="0.8" fill="#0a0e18"/>'
    + '<rect x="31.2" y="43" width="2" height="9" fill="#ffd98a" opacity="0.95"/>'
    + '<rect x="20" y="40" width="3.4" height="2.6" fill="#0a0e18"/>'
    + '<rect x="41" y="40" width="3.4" height="2.6" fill="#0a0e18"/>'
    + '<path d="M16 37 a16 16 0 0 1 32 0 Z" fill="url(#sa-ob1)"/>'
    + '<path d="M32 21 L43.5 27.5 L40.5 37 L32 37 Z" fill="#0c1019"/>'
    + '<rect x="33.5" y="25.5" width="3" height="11" rx="1.4" fill="#39435a" transform="rotate(20 35 31)"/>'
    + '<circle cx="36.8" cy="25.6" r="1.3" fill="#9fd8ff" opacity="0.9"/>'
    + '<path d="M32 21 L43.5 27.5" stroke="#dde5f2" stroke-width="0.9" opacity="0.7"/>'
    + '<rect x="15" y="36" width="34" height="2.4" rx="1.2" fill="#5b6982"/>'
    + '</svg>',

  /* Neutron Star — pulsar: relativistic polar jets, magnetosphere, blinding core */
  STAR: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-ns1" cx="50%" cy="50%" r="50%">'
    + '<stop offset="0%" stop-color="#ffffff" stop-opacity="0.9"/>'
    + '<stop offset="35%" stop-color="#aee8fb" stop-opacity="0.4"/>'
    + '<stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/></radialGradient>'
    + '<linearGradient id="sa-ns2" x1="0%" y1="0%" x2="0%" y2="100%">'
    + '<stop offset="0%" stop-color="#bdf0ff" stop-opacity="0"/>'
    + '<stop offset="18%" stop-color="#e6fbff" stop-opacity="0.65"/>'
    + '<stop offset="50%" stop-color="#ffffff" stop-opacity="0.95"/>'
    + '<stop offset="82%" stop-color="#e6fbff" stop-opacity="0.65"/>'
    + '<stop offset="100%" stop-color="#bdf0ff" stop-opacity="0"/></linearGradient>'
    + '<radialGradient id="sa-ns3" cx="42%" cy="38%" r="65%">'
    + '<stop offset="0%" stop-color="#ffffff"/><stop offset="55%" stop-color="#d9f5ff"/>'
    + '<stop offset="100%" stop-color="#56b8e8"/></radialGradient></defs>'
    + '<circle cx="32" cy="32" r="28" fill="url(#sa-ns1)"/>'
    + '<g transform="rotate(22 32 32)">'
    + '<path d="M29 2 L35 2 L33.4 32 L30.6 32 Z" fill="url(#sa-ns2)" opacity="0.4"/>'
    + '<path d="M29 62 L35 62 L33.4 32 L30.6 32 Z" fill="url(#sa-ns2)" opacity="0.4"/>'
    + '<rect x="31" y="2" width="2" height="60" rx="1" fill="url(#sa-ns2)"/>'
    + '<ellipse cx="32" cy="32" rx="19" ry="6.2" fill="none" stroke="#8fdcf7" stroke-width="1.1" opacity="0.55"/>'
    + '<ellipse cx="32" cy="32" rx="13" ry="4.1" fill="none" stroke="#c4eefb" stroke-width="0.9" opacity="0.6"/>'
    + '</g>'
    + '<circle cx="32" cy="32" r="10" fill="url(#sa-ns3)"/>'
    + '<path d="M26 28.5 a8 8 0 0 1 6 -3.4" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" opacity="0.9"/>'
    + '<circle cx="32" cy="32" r="4.6" fill="#ffffff"/>'
    + '</svg>',

  /* Ringed Planet — banded gas giant, storm oval, Cassini-gap rings, ring shadow */
  PLANET: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-pl1" cx="32%" cy="26%" r="92%">'
    + '<stop offset="0%" stop-color="#ffeccb"/><stop offset="40%" stop-color="#f2bd72"/>'
    + '<stop offset="75%" stop-color="#bb7c36"/><stop offset="100%" stop-color="#5e3812"/></radialGradient>'
    + '<radialGradient id="sa-pl2" cx="74%" cy="76%" r="80%">'
    + '<stop offset="0%" stop-color="#2a1402" stop-opacity="0.6"/>'
    + '<stop offset="55%" stop-color="#2a1402" stop-opacity="0.25"/>'
    + '<stop offset="100%" stop-color="#2a1402" stop-opacity="0"/></radialGradient>'
    + '<clipPath id="sa-pl3"><circle cx="32" cy="32" r="16.5"/></clipPath></defs>'
    + '<g transform="rotate(-15 32 32)">'
    + '<path d="M6 32 a26 8.6 0 0 1 52 0" fill="none" stroke="#cfa873" stroke-width="4.6" opacity="0.4" transform="rotate(180 32 32)"/>'
    + '<circle cx="32" cy="32" r="16.5" fill="url(#sa-pl1)"/>'
    + '<g clip-path="url(#sa-pl3)">'
    + '<path d="M14 21.5 Q23 20 32 21.5 T 50 21.5 L50 24.5 Q41 26 32 24.5 T 14 24.5 Z" fill="#c98a45" opacity="0.6"/>'
    + '<path d="M14 27 Q24 25.5 32 27 T 50 27 L50 31.5 Q40 33 32 31.5 T 14 31.5 Z" fill="#a4682a" opacity="0.65"/>'
    + '<path d="M14 35 Q23 33.8 32 35 T 50 35 L50 38 Q41 39.4 32 38 T 14 38 Z" fill="#d9a45c" opacity="0.5"/>'
    + '<path d="M14 41 Q25 40 32 41 T 50 41 L50 43.5 Q40 44.6 32 43.5 T 14 43.5 Z" fill="#8a5520" opacity="0.6"/>'
    + '<ellipse cx="39.5" cy="37.5" rx="3.6" ry="2.1" fill="#f3d9b8" stroke="#a4682a" stroke-width="0.7"/>'
    + '<ellipse cx="38.8" cy="37" rx="1.3" ry="0.7" fill="#fff4e2"/>'
    + '<path d="M16 30 a26 8.6 0 0 1 32 -1" fill="none" stroke="#3a2008" stroke-width="2.4" opacity="0.3" transform="translate(0 5)"/>'
    + '</g>'
    + '<circle cx="32" cy="32" r="16.5" fill="url(#sa-pl2)"/>'
    + '<circle cx="32" cy="32" r="16.5" fill="none" stroke="#ffe4b8" stroke-width="0.7" opacity="0.45"/>'
    + '<path d="M6 32 a26 8.6 0 0 1 52 0" fill="none" stroke="#f4dcae" stroke-width="2.1"/>'
    + '<path d="M8.2 30 a24 7.7 0 0 1 47.6 0" fill="none" stroke="#5a4426" stroke-width="0.9" opacity="0.85" transform="translate(0 1.2)"/>'
    + '<path d="M10.5 29.3 a21.5 6.7 0 0 1 43 0" fill="none" stroke="#d9b884" stroke-width="1.7" transform="translate(0 1.8)"/>'
    + '<path d="M6 32 a26 8.6 0 0 1 52 0" fill="none" stroke="#fff6e2" stroke-width="0.6" opacity="0.8" transform="translate(0 -1.4)"/>'
    + '</g></svg>',

  /* Launch Vehicle — machined hull, panel seams, layered exhaust with shock diamonds */
  ROCKET: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><linearGradient id="sa-rc1" x1="0%" y1="0%" x2="100%" y2="0%">'
    + '<stop offset="0%" stop-color="#5b6678"/><stop offset="28%" stop-color="#eef2f8"/>'
    + '<stop offset="55%" stop-color="#c3ccd9"/><stop offset="100%" stop-color="#454e5f"/></linearGradient>'
    + '<linearGradient id="sa-rc2" x1="0%" y1="0%" x2="100%" y2="0%">'
    + '<stop offset="0%" stop-color="#8f1d2c"/><stop offset="35%" stop-color="#f0566a"/>'
    + '<stop offset="100%" stop-color="#7c1626"/></linearGradient>'
    + '<radialGradient id="sa-rc3" cx="50%" cy="12%" r="95%">'
    + '<stop offset="0%" stop-color="#fff9e3"/><stop offset="38%" stop-color="#ffc55c"/>'
    + '<stop offset="72%" stop-color="#ff7a1a" stop-opacity="0.75"/>'
    + '<stop offset="100%" stop-color="#ff4d00" stop-opacity="0"/></radialGradient></defs>'
    + '<g transform="rotate(36 32 32)">'
    + '<path d="M26.5 40 C27.5 53 30 56.5 32 60 C34 56.5 36.5 53 37.5 40 Z" fill="url(#sa-rc3)"/>'
    + '<path d="M29.8 40 C30.3 48 31.2 51 32 53.5 C32.8 51 33.7 48 34.2 40 Z" fill="#fff4cf"/>'
    + '<ellipse cx="32" cy="45" rx="1.4" ry="1" fill="#ffffff" opacity="0.85"/>'
    + '<ellipse cx="32" cy="49.5" rx="1" ry="0.8" fill="#ffe9b8" opacity="0.8"/>'
    + '<path d="M27.5 36.5 L36.5 36.5 L38 40.5 L26 40.5 Z" fill="#3a4351"/>'
    + '<path d="M27.5 36.5 L30 36.5 L29 40.5 L26 40.5 Z" fill="#5d6878"/>'
    + '<path d="M23.8 28 L15.5 42 L24 38.5 Z" fill="#7c1626"/>'
    + '<path d="M40.2 28 L48.5 42 L40 38.5 Z" fill="#e3475c"/>'
    + '<path d="M32 3 C39.5 12.5 40.6 25.5 40.4 36.5 L23.6 36.5 C23.4 25.5 24.5 12.5 32 3 Z" fill="url(#sa-rc1)"/>'
    + '<path d="M32 3 C36.6 8.8 38.9 15 40 21 L24 21 C25.1 15 27.4 8.8 32 3 Z" fill="url(#sa-rc2)"/>'
    + '<path d="M24 21 L40 21 M23.7 29.5 L40.3 29.5" stroke="#2c3442" stroke-width="0.7" opacity="0.6"/>'
    + '<circle cx="29" cy="23.5" r="0.5" fill="#2c3442" opacity="0.7"/><circle cx="35" cy="23.5" r="0.5" fill="#2c3442" opacity="0.7"/>'
    + '<circle cx="28" cy="32" r="0.5" fill="#2c3442" opacity="0.7"/><circle cx="36" cy="32" r="0.5" fill="#2c3442" opacity="0.7"/>'
    + '<circle cx="32" cy="25.5" r="4.6" fill="#cfdce8"/>'
    + '<circle cx="32" cy="25.5" r="3.4" fill="#0d2b47"/>'
    + '<path d="M29.6 24 a3.4 3.4 0 0 1 3 -1.4" fill="none" stroke="#bfe3ff" stroke-width="1.1" stroke-linecap="round" opacity="0.9"/>'
    + '<line x1="32" y1="3" x2="32" y2="0.5" stroke="#d6dde8" stroke-width="0.9"/>'
    + '</g></svg>',

  /* Lone Astronaut — pressure suit, gold mirrored visor with reflected horizon */
  ALIEN: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-au1" cx="36%" cy="28%" r="85%">'
    + '<stop offset="0%" stop-color="#ffffff"/><stop offset="55%" stop-color="#dbe2ec"/>'
    + '<stop offset="100%" stop-color="#8d99ad"/></radialGradient>'
    + '<linearGradient id="sa-au2" x1="10%" y1="0%" x2="90%" y2="100%">'
    + '<stop offset="0%" stop-color="#2e1d06"/><stop offset="35%" stop-color="#7c4f12"/>'
    + '<stop offset="62%" stop-color="#e3a235"/><stop offset="100%" stop-color="#ffd98a"/></linearGradient>'
    + '<linearGradient id="sa-au3" x1="0%" y1="0%" x2="0%" y2="100%">'
    + '<stop offset="0%" stop-color="#f4f7fb"/><stop offset="100%" stop-color="#b7c1d1"/></linearGradient></defs>'
    + '<rect x="9" y="47" width="9" height="13" rx="4" fill="#9aa6ba"/>'
    + '<rect x="46" y="47" width="9" height="13" rx="4" fill="#7e8a9e"/>'
    + '<path d="M14 64 L14 52 Q14 44 22 43 L42 43 Q50 44 50 52 L50 64 Z" fill="url(#sa-au3)"/>'
    + '<path d="M14 53 Q32 49 50 53" fill="none" stroke="#8d99ad" stroke-width="0.9" opacity="0.8"/>'
    + '<path d="M14 58 Q32 54 50 58" fill="none" stroke="#8d99ad" stroke-width="0.9" opacity="0.6"/>'
    + '<rect x="25.5" y="50" width="13" height="9" rx="1.6" fill="#222b3d"/>'
    + '<circle cx="29" cy="53" r="1" fill="#ff6b6b"/><circle cx="32.3" cy="53" r="1" fill="#7CFC9B"/><circle cx="35.6" cy="53" r="1" fill="#ffd966"/>'
    + '<rect x="27" y="55.6" width="9" height="1.6" rx="0.8" fill="#5d6878"/>'
    + '<path d="M22 50 Q17 44 21 38" fill="none" stroke="#aab4c4" stroke-width="2.4" stroke-linecap="round"/>'
    + '<path d="M42 50 Q47 44 43 38" fill="none" stroke="#98a3b4" stroke-width="2.4" stroke-linecap="round"/>'
    + '<circle cx="32" cy="25" r="19.5" fill="url(#sa-au1)"/>'
    + '<ellipse cx="23.5" cy="12.5" rx="6.5" ry="3.4" fill="#ffffff" opacity="0.9" transform="rotate(-26 23.5 12.5)"/>'
    + '<path d="M15 25 a17 17 0 0 1 34 0 v2.6 a17 14.6 0 0 1 -34 0 Z" fill="url(#sa-au2)"/>'
    + '<path d="M15 25 a17 17 0 0 1 34 0 v2.6 a17 14.6 0 0 1 -34 0 Z" fill="none" stroke="#f4f7fb" stroke-width="1.6"/>'
    + '<path d="M18 33 Q32 26.5 46 33 L46 30 a17 14.6 0 0 1 -28 -0.5 Z" fill="#142239" opacity="0.55"/>'
    + '<circle cx="40" cy="20" r="0.8" fill="#ffffff" opacity="0.9"/><circle cx="36" cy="16" r="0.6" fill="#fff3d6" opacity="0.8"/>'
    + '<circle cx="43" cy="25" r="0.5" fill="#ffffff" opacity="0.7"/>'
    + '<path d="M20 17.5 Q24 13 30 12" fill="none" stroke="#fff3d6" stroke-width="1.7" stroke-linecap="round" opacity="0.75"/>'
    + '</svg>',

  /* Spiral Galaxy — barred spiral, dust lane, star-forming clusters, warm bulge */
  GALAXY: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-gx1" cx="50%" cy="50%" r="50%">'
    + '<stop offset="0%" stop-color="#8b5cf6" stop-opacity="0.22"/>'
    + '<stop offset="70%" stop-color="#8b5cf6" stop-opacity="0.08"/>'
    + '<stop offset="100%" stop-color="#8b5cf6" stop-opacity="0"/></radialGradient>'
    + '<radialGradient id="sa-gx2" cx="50%" cy="50%" r="55%">'
    + '<stop offset="0%" stop-color="#fff6e3"/><stop offset="45%" stop-color="#f6cf85"/>'
    + '<stop offset="100%" stop-color="#f6cf85" stop-opacity="0"/></radialGradient>'
    + '<linearGradient id="sa-gx3" x1="0%" y1="0%" x2="100%" y2="100%">'
    + '<stop offset="0%" stop-color="#a78bfa"/><stop offset="100%" stop-color="#60c4f8"/></linearGradient></defs>'
    + '<circle cx="32" cy="32" r="29" fill="url(#sa-gx1)"/>'
    + '<g fill="none" stroke-linecap="round">'
    + '<path d="M32 32 C47 26 57 35 53.5 48 C51 56.5 42 61 33 58.5" stroke="url(#sa-gx3)" stroke-width="6" opacity="0.75"/>'
    + '<path d="M32 32 C17 38 7 29 10.5 16 C13 7.5 22 3 31 5.5" stroke="url(#sa-gx3)" stroke-width="6" opacity="0.75"/>'
    + '<path d="M32 32 C42 24 54 26 57 35" stroke="url(#sa-gx3)" stroke-width="3" opacity="0.4"/>'
    + '<path d="M32 32 C22 40 10 38 7 29" stroke="url(#sa-gx3)" stroke-width="3" opacity="0.4"/>'
    + '<path d="M33 34 C45 29.5 53 37 50.8 47" stroke="#160b2e" stroke-width="1.8" opacity="0.55"/>'
    + '<path d="M31 30 C19 34.5 11 27 13.2 17" stroke="#160b2e" stroke-width="1.8" opacity="0.55"/>'
    + '</g>'
    + '<circle cx="50" cy="42" r="1.3" fill="#dbeafe" opacity="0.95"/><circle cx="46.5" cy="52" r="1" fill="#e9d5ff" opacity="0.85"/>'
    + '<circle cx="38" cy="57.5" r="0.8" fill="#bfdbfe" opacity="0.8"/><circle cx="55" cy="34" r="0.7" fill="#f5d0fe" opacity="0.7"/>'
    + '<circle cx="14" cy="22" r="1.3" fill="#dbeafe" opacity="0.95"/><circle cx="17.5" cy="12" r="1" fill="#e9d5ff" opacity="0.85"/>'
    + '<circle cx="26" cy="6.5" r="0.8" fill="#bfdbfe" opacity="0.8"/><circle cx="9" cy="30" r="0.7" fill="#f5d0fe" opacity="0.7"/>'
    + '<ellipse cx="32" cy="32" rx="11" ry="7.5" fill="url(#sa-gx2)" transform="rotate(-22 32 32)"/>'
    + '<circle cx="32" cy="32" r="3" fill="#fffaf0"/>'
    + '</svg>',

  /* Black Hole Wild — doppler-boosted accretion disk, lensed halo, photon ring */
  WILD: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-bh1" cx="50%" cy="50%" r="50%">'
    + '<stop offset="55%" stop-color="#7c3aed" stop-opacity="0"/>'
    + '<stop offset="82%" stop-color="#a855f7" stop-opacity="0.3"/>'
    + '<stop offset="100%" stop-color="#7c3aed" stop-opacity="0"/></radialGradient>'
    + '<linearGradient id="sa-bh2" x1="0%" y1="50%" x2="100%" y2="50%">'
    + '<stop offset="0%" stop-color="#fff3da"/><stop offset="45%" stop-color="#ffb05c"/>'
    + '<stop offset="100%" stop-color="#c2452f" stop-opacity="0.55"/></linearGradient>'
    + '<linearGradient id="sa-bh3" x1="0%" y1="0%" x2="100%" y2="0%">'
    + '<stop offset="0%" stop-color="#ffd58a"/><stop offset="55%" stop-color="#ff9240"/>'
    + '<stop offset="100%" stop-color="#e0418f"/></linearGradient></defs>'
    + '<circle cx="32" cy="32" r="30" fill="url(#sa-bh1)"/>'
    + '<g transform="rotate(-16 32 32)">'
    + '<ellipse cx="32" cy="32" rx="27" ry="7" fill="none" stroke="url(#sa-bh3)" stroke-width="3.4" opacity="0.5"/>'
    + '<path d="M5 32.5 A27 7 0 0 1 32 25" fill="none" stroke="url(#sa-bh2)" stroke-width="4.4" stroke-linecap="round"/>'
    + '<path d="M9 35.5 A27 7 0 0 0 49 37.5" fill="none" stroke="#ff9240" stroke-width="2.2" opacity="0.55" stroke-linecap="round"/>'
    + '</g>'
    + '<path d="M18 24 A16.5 16.5 0 0 1 46 24" fill="none" stroke="#ffd9a0" stroke-width="2" opacity="0.7" stroke-linecap="round"/>'
    + '<path d="M21 41.5 A16.5 16.5 0 0 0 43 41.5" fill="none" stroke="#ffc170" stroke-width="1.6" opacity="0.55" stroke-linecap="round"/>'
    + '<circle cx="32" cy="32" r="13.4" fill="none" stroke="#ff8a3c" stroke-width="4" opacity="0.35"/>'
    + '<circle cx="32" cy="32" r="13" fill="none" stroke="#ffe7b8" stroke-width="2.2"/>'
    + '<circle cx="32" cy="32" r="11.4" fill="#020308"/>'
    + '<circle cx="32" cy="32" r="11.4" fill="none" stroke="#9db8e8" stroke-width="0.7" opacity="0.55"/>'
    + '</svg>',

  /* Singularity Core (scatter) — caged plasma orb with orbiting moonlets */
  SCATTER: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-sc1" cx="40%" cy="36%" r="70%">'
    + '<stop offset="0%" stop-color="#fffef6"/><stop offset="42%" stop-color="#ffe08a"/>'
    + '<stop offset="78%" stop-color="#f0a93a"/><stop offset="100%" stop-color="#b06b14"/></radialGradient>'
    + '<radialGradient id="sa-sc2" cx="50%" cy="50%" r="50%">'
    + '<stop offset="0%" stop-color="#ffd966" stop-opacity="0.45"/>'
    + '<stop offset="70%" stop-color="#ffd966" stop-opacity="0.12"/>'
    + '<stop offset="100%" stop-color="#ffd966" stop-opacity="0"/></radialGradient></defs>'
    + '<circle cx="32" cy="32" r="27" fill="url(#sa-sc2)"/>'
    + '<ellipse cx="32" cy="32" rx="26" ry="9.4" fill="none" stroke="#ffd966" stroke-width="1.9" opacity="0.8" transform="rotate(-28 32 32)"/>'
    + '<ellipse cx="32" cy="32" rx="26" ry="9.4" fill="none" stroke="#ffb347" stroke-width="1.9" opacity="0.6" transform="rotate(28 32 32)"/>'
    + '<circle cx="10.4" cy="43.6" r="2" fill="#fff3c9"/>'
    + '<circle cx="53.4" cy="43.4" r="1.7" fill="#ffd27a"/>'
    + '<circle cx="32" cy="32" r="11.4" fill="url(#sa-sc1)"/>'
    + '<path d="M26.5 30 Q29 26.5 33 28 Q36.5 29.5 35 33" fill="none" stroke="#fffdf2" stroke-width="0.9" opacity="0.6"/>'
    + '<path d="M28 35.5 Q31 37.5 34.5 35.8" fill="none" stroke="#fff4cf" stroke-width="0.8" opacity="0.5"/>'
    + '<ellipse cx="28.4" cy="27.4" rx="3.2" ry="1.8" fill="#ffffff" opacity="0.8" transform="rotate(-28 28.4 27.4)"/>'
    + '<circle cx="32" cy="32" r="11.4" fill="none" stroke="#fff3c9" stroke-width="1" opacity="0.9"/>'
    + '<path d="M50 10 L51.7 14.3 L56 16 L51.7 17.7 L50 22 L48.3 17.7 L44 16 L48.3 14.3 Z" fill="#fff3c9"/>'
    + '<path d="M13 12 L13.9 14.1 L16 15 L13.9 15.9 L13 18 L12.1 15.9 L10 15 L12.1 14.1 Z" fill="#ffe08a" opacity="0.85"/>'
    + '</svg>',

  /* Wormhole Beacon (bonus trigger) — spiralling throat with warped space-grid */
  WORM: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><radialGradient id="sa-wm1" cx="50%" cy="50%" r="50%">'
    + '<stop offset="30%" stop-color="#22d3ee" stop-opacity="0"/>'
    + '<stop offset="75%" stop-color="#22d3ee" stop-opacity="0.28"/>'
    + '<stop offset="100%" stop-color="#8b5cf6" stop-opacity="0"/></radialGradient>'
    + '<radialGradient id="sa-wm2" cx="50%" cy="46%" r="60%">'
    + '<stop offset="0%" stop-color="#ffffff"/><stop offset="45%" stop-color="#bdf6ff"/>'
    + '<stop offset="100%" stop-color="#22d3ee" stop-opacity="0.1"/></radialGradient>'
    + '<linearGradient id="sa-wm3" x1="0%" y1="0%" x2="100%" y2="100%">'
    + '<stop offset="0%" stop-color="#67e8f9"/><stop offset="100%" stop-color="#a78bfa"/></linearGradient></defs>'
    + '<circle cx="32" cy="32" r="30" fill="url(#sa-wm1)"/>'
    + '<g fill="none" stroke="url(#sa-wm3)" stroke-linecap="round">'
    + '<path d="M32 3.5 A28.5 28.5 0 0 1 60.5 32" stroke-width="2.4" opacity="0.6"/>'
    + '<path d="M32 3.5 A28.5 28.5 0 0 1 60.5 32" stroke-width="2.4" opacity="0.6" transform="rotate(120 32 32)"/>'
    + '<path d="M32 3.5 A28.5 28.5 0 0 1 60.5 32" stroke-width="2.4" opacity="0.6" transform="rotate(240 32 32)"/>'
    + '</g>'
    + '<ellipse cx="32" cy="32" rx="24" ry="14.5" fill="none" stroke="#4cc9f0" stroke-width="1" opacity="0.3"/>'
    + '<ellipse cx="32" cy="32" rx="19" ry="11" fill="none" stroke="#67e8f9" stroke-width="1.2" opacity="0.45" transform="rotate(9 32 32)"/>'
    + '<ellipse cx="32" cy="32" rx="14" ry="7.8" fill="none" stroke="#9be8f7" stroke-width="1.4" opacity="0.6" transform="rotate(18 32 32)"/>'
    + '<ellipse cx="32" cy="32" rx="9.5" ry="5" fill="none" stroke="#c8f4fc" stroke-width="1.5" opacity="0.8" transform="rotate(27 32 32)"/>'
    + '<path d="M6 22 Q22 28 30.5 31.2 M58 20 Q43 27 33.8 30.8 M9 47 Q22 38 30.6 33.4 M56 46 Q42 38 33.6 33.4" fill="none" stroke="#9be8f7" stroke-width="0.8" opacity="0.35"/>'
    + '<ellipse cx="32" cy="32" rx="6.4" ry="3.8" fill="url(#sa-wm2)" transform="rotate(27 32 32)"/>'
    + '</svg>',

  /* Dark-Matter Pod (harvest bonus) — armoured canister, glowing containment core */
  POD: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><linearGradient id="sa-pd1" x1="0%" y1="0%" x2="100%" y2="0%">'
    + '<stop offset="0%" stop-color="#39414f"/><stop offset="30%" stop-color="#aeb9c8"/>'
    + '<stop offset="48%" stop-color="#e9eff6"/><stop offset="72%" stop-color="#8d99a9"/>'
    + '<stop offset="100%" stop-color="#2e3542"/></linearGradient>'
    + '<radialGradient id="sa-pd2" cx="44%" cy="40%" r="65%">'
    + '<stop offset="0%" stop-color="#eafffb"/><stop offset="45%" stop-color="#5ff2d6"/>'
    + '<stop offset="100%" stop-color="#0a8f74"/></radialGradient>'
    + '<radialGradient id="sa-pd3" cx="50%" cy="50%" r="50%">'
    + '<stop offset="0%" stop-color="#57f2d8" stop-opacity="0.35"/>'
    + '<stop offset="100%" stop-color="#57f2d8" stop-opacity="0"/></radialGradient></defs>'
    + '<circle cx="32" cy="32" r="26" fill="url(#sa-pd3)"/>'
    + '<rect x="21" y="8" width="22" height="48" rx="10" fill="url(#sa-pd1)"/>'
    + '<rect x="21" y="8" width="22" height="9" rx="4.5" fill="#222a36"/>'
    + '<rect x="21" y="47" width="22" height="9" rx="4.5" fill="#1c2330"/>'
    + '<circle cx="26" cy="12.5" r="0.8" fill="#5d6878"/><circle cx="32" cy="12.5" r="0.8" fill="#5d6878"/><circle cx="38" cy="12.5" r="0.8" fill="#5d6878"/>'
    + '<circle cx="26" cy="51.5" r="0.8" fill="#5d6878"/><circle cx="32" cy="51.5" r="0.8" fill="#5d6878"/><circle cx="38" cy="51.5" r="0.8" fill="#5d6878"/>'
    + '<path d="M24 10 l3.4 0 -2.4 5 -3.4 0 Z M30 10 l3.4 0 -2.4 5 -3.4 0 Z" fill="#ffd966" opacity="0.8"/>'
    + '<rect x="23.5" y="22" width="17" height="20" rx="4" fill="#03161a" stroke="#57f2d8" stroke-width="1.1"/>'
    + '<circle cx="32" cy="32" r="5.4" fill="url(#sa-pd2)"/>'
    + '<path d="M27.5 28.5 Q30 24.5 34.5 26.5 M28 36.5 Q31.5 39.5 36 36.5" fill="none" stroke="#bdfff2" stroke-width="0.9" opacity="0.75"/>'
    + '<circle cx="30.2" cy="30" r="1.2" fill="#ffffff" opacity="0.9"/>'
    + '<rect x="25" y="18.4" width="14" height="1.4" rx="0.7" fill="#4a5462"/>'
    + '<rect x="25" y="44.2" width="14" height="1.4" rx="0.7" fill="#4a5462"/>'
    + '</svg>',

  /* Harvester Drone (harvest bonus) — angular collector craft, tractor emitter */
  HARV: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<defs><linearGradient id="sa-hv1" x1="0%" y1="0%" x2="0%" y2="100%">'
    + '<stop offset="0%" stop-color="#7e8a9c"/><stop offset="45%" stop-color="#414b5c"/>'
    + '<stop offset="100%" stop-color="#1c222e"/></linearGradient>'
    + '<radialGradient id="sa-hv2" cx="50%" cy="42%" r="62%">'
    + '<stop offset="0%" stop-color="#eafff4"/><stop offset="45%" stop-color="#5af0a8"/>'
    + '<stop offset="100%" stop-color="#0c7c4e"/></radialGradient>'
    + '<linearGradient id="sa-hv3" x1="0%" y1="0%" x2="0%" y2="100%">'
    + '<stop offset="0%" stop-color="#6ee7b7" stop-opacity="0.5"/>'
    + '<stop offset="100%" stop-color="#6ee7b7" stop-opacity="0"/></linearGradient></defs>'
    + '<path d="M24 36 L40 36 L46 58 L18 58 Z" fill="url(#sa-hv3)"/>'
    + '<path d="M6 26 L14 22 L14 31 L6 29 Z" fill="#333d4c"/>'
    + '<path d="M58 26 L50 22 L50 31 L58 29 Z" fill="#28313f"/>'
    + '<circle cx="7.6" cy="27.5" r="1.1" fill="#ff6b6b"/>'
    + '<circle cx="56.4" cy="27.5" r="1.1" fill="#7CFC9B"/>'
    + '<path d="M14 24 L50 24 L56 31 L48 38 L16 38 L8 31 Z" fill="url(#sa-hv1)"/>'
    + '<path d="M14 24 L50 24 L52.5 27 L11.5 27 Z" fill="#9aa6b8"/>'
    + '<rect x="20" y="27.8" width="24" height="2.6" rx="1.3" fill="#0e2b22"/>'
    + '<rect x="21" y="28.3" width="9" height="1.6" rx="0.8" fill="#5eead4" opacity="0.9"/>'
    + '<line x1="24" y1="24" x2="22" y2="17" stroke="#8d99a9" stroke-width="1.2"/>'
    + '<circle cx="21.7" cy="16" r="1.2" fill="#fca5a5"/>'
    + '<line x1="42" y1="24" x2="45" y2="18" stroke="#8d99a9" stroke-width="1.2"/>'
    + '<circle cx="32" cy="37.5" r="7" fill="#222a36"/>'
    + '<circle cx="32" cy="37.5" r="6.8" fill="none" stroke="#6ee7b7" stroke-width="1.3" opacity="0.9"/>'
    + '<circle cx="32" cy="37.5" r="4.4" fill="url(#sa-hv2)"/>'
    + '<circle cx="30.4" cy="35.8" r="1.1" fill="#ffffff" opacity="0.9"/>'
    + '</svg>',

  /* Void debris (harvest filler) — dim drifting rock shards, low contrast by design */
  VOID: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    + '<g opacity="0.8">'
    + '<defs><radialGradient id="sa-vd1" cx="36%" cy="30%" r="80%">'
    + '<stop offset="0%" stop-color="#3d4658"/><stop offset="60%" stop-color="#262d3c"/>'
    + '<stop offset="100%" stop-color="#141925"/></radialGradient></defs>'
    + '<path d="M22 26 L31 22.5 L37.5 27 L36 35 L27.5 38 L21 32.5 Z" fill="url(#sa-vd1)"/>'
    + '<path d="M22 26 L31 22.5 L33 26.5 L26 29.5 Z" fill="#465062" opacity="0.6"/>'
    + '<circle cx="29" cy="31" r="1.6" fill="#171c28"/>'
    + '<circle cx="33.5" cy="27.5" r="1" fill="#1b212e"/>'
    + '<path d="M42 40 L47.5 38.5 L50 43 L46 46.5 L41.5 44.5 Z" fill="#1f2533"/>'
    + '<path d="M42 40 L47.5 38.5 L48.5 40.8 L44 42 Z" fill="#39425200" opacity="0.5"/>'
    + '<circle cx="17" cy="43" r="1.4" fill="#1c2230"/>'
    + '<circle cx="44" cy="19" r="1" fill="#1c2230" opacity="0.8"/>'
    + '<circle cx="51" cy="26" r="0.7" fill="#28304080"/>'
    + '</g></svg>',
};

/* =====================================================================
   2. UTILS
   ===================================================================== */
const fmt = (n) =>
  Number(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

/* Reusable number ticker: animates el.textContent from -> to. */
function animateNumber(el, from, to, dur = 700, prefix = '') {
  return new Promise((resolve) => {
    const t0 = performance.now();
    function frame(t) {
      const p = clamp((t - t0) / dur, 0, 1);
      el.textContent = prefix + fmt(from + (to - from) * easeOutCubic(p));
      if (p < 1) requestAnimationFrame(frame);
      else resolve();
    }
    requestAnimationFrame(frame);
  });
}

/* =====================================================================
   3. AUDIO — synthesized effects, created lazily on first user gesture.
   ===================================================================== */
const Audio2 = {
  ctx: null,
  enabled: true,

  ensure() {
    if (this.ctx) return true;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      this.ctx = new AC();
    } catch (e) { return false; }
    return true;
  },

  tone(freq, dur = 0.15, type = 'sine', gain = 0.08, when = 0, slideTo = null) {
    if (!this.enabled || !this.ensure()) return;
    try {
      const t = this.ctx.currentTime + when;
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(this.ctx.destination);
      o.start(t); o.stop(t + dur + 0.05);
    } catch (e) { /* audio is decorative — never break gameplay */ }
  },

  noise(dur = 0.4, gain = 0.05, when = 0) {
    if (!this.enabled || !this.ensure()) return;
    try {
      const t = this.ctx.currentTime + when;
      const len = Math.floor(this.ctx.sampleRate * dur);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const f = this.ctx.createBiquadFilter();
      f.type = 'bandpass'; f.frequency.value = 700; f.Q.value = 0.8;
      const g = this.ctx.createGain(); g.gain.value = gain;
      src.connect(f).connect(g).connect(this.ctx.destination);
      src.start(t);
    } catch (e) { /* noop */ }
  },

  spinStart()    { this.noise(0.5, 0.06); this.tone(160, 0.4, 'sawtooth', 0.03, 0, 90); },
  reelStop(i)    { this.tone(330 - i * 28, 0.09, 'square', 0.05); this.noise(0.06, 0.04); },
  win(level = 0) {
    const base = [523, 659, 784, 1047];
    base.slice(0, 2 + level).forEach((f, i) => this.tone(f, 0.18, 'triangle', 0.07, i * 0.09));
  },
  absorb()       { this.tone(900, 0.5, 'sine', 0.06, 0, 70); this.noise(0.35, 0.05); },
  cascadeDrop()  { this.tone(220, 0.12, 'triangle', 0.05); },
  planet()       { this.tone(440, 0.12, 'sine', 0.07); this.tone(880, 0.25, 'sine', 0.07, 0.1); },
  scatter()      { [880, 1109, 1319, 1760].forEach((f, i) => this.tone(f, 0.22, 'sine', 0.06, i * 0.08)); },
  horizon()      { this.tone(60, 1.6, 'sine', 0.09, 0, 38); this.tone(220, 1.4, 'sawtooth', 0.02, 0, 110); },
  jackpot()      { [523, 659, 784, 1047, 1319, 1568].forEach((f, i) => this.tone(f, 0.3, 'triangle', 0.08, i * 0.12)); },
  singularity()  {
    this.tone(50, 2.4, 'sine', 0.12, 0, 28);
    this.noise(1.6, 0.08);
    [392, 523, 659, 784, 1047, 1319, 1568, 2093].forEach((f, i) => this.tone(f, 0.45, 'triangle', 0.08, 1.5 + i * 0.13));
  },

  /* ---------------------------------------------------------------
     Ambient background score — slow drifting drone pads + sparse
     twinkling arpeggios, generated on the fly (no audio files).
     Runs on its own gain node so it can be ducked independently
     and toggled by the sound button without affecting SFX.
  --------------------------------------------------------------- */
  music: {
    master: null,
    nodes: [],
    timers: [],
    playing: false,
    duckLevel: 1,
  },

  musicStart() {
    if (!this.enabled || !this.ensure()) return;
    if (this.music.playing) return;
    try {
      const ctx = this.ctx;
      const master = ctx.createGain();
      master.gain.value = 0;
      master.connect(ctx.destination);
      master.gain.setTargetAtTime(0.05, ctx.currentTime, 1.5);
      this.music.master = master;
      this.music.playing = true;

      /* Slow-shifting drone pads — two detuned saws + a sub sine,
         each through its own lowpass, very low in the mix. */
      const padFreqs = [55, 65.4, 73.4]; // A1, C2, D2 — cold open chord
      padFreqs.forEach((f, i) => {
        const o1 = ctx.createOscillator();
        const o2 = ctx.createOscillator();
        const g = ctx.createGain();
        const lp = ctx.createBiquadFilter();
        o1.type = 'sawtooth'; o2.type = 'sawtooth';
        o1.frequency.value = f; o2.frequency.value = f;
        o1.detune.value = -6; o2.detune.value = 6;
        lp.type = 'lowpass'; lp.frequency.value = 420 + i * 60; lp.Q.value = 0.6;
        g.gain.value = 0.5;
        o1.connect(lp); o2.connect(lp); lp.connect(g); g.connect(master);
        const lfo = ctx.createOscillator();
        const lfoGain = ctx.createGain();
        lfo.frequency.value = 0.03 + i * 0.011;
        lfoGain.gain.value = 150;
        lfo.connect(lfoGain); lfoGain.connect(lp.frequency);
        o1.start(); o2.start(); lfo.start();
        this.music.nodes.push(o1, o2, lfo);
      });

      /* Sub pulse — slow breathing low sine, the "heartbeat" of the void. */
      const sub = ctx.createOscillator();
      const subGain = ctx.createGain();
      sub.type = 'sine'; sub.frequency.value = 27.5; // A0
      subGain.gain.value = 0.35;
      const subLfo = ctx.createOscillator();
      const subLfoGain = ctx.createGain();
      subLfo.frequency.value = 0.08;
      subLfoGain.gain.value = 0.3;
      subLfo.connect(subLfoGain); subLfoGain.connect(subGain.gain);
      sub.connect(subGain); subGain.connect(master);
      sub.start(); subLfo.start();
      this.music.nodes.push(sub, subLfo);

      /* Sparse twinkling arpeggio — cosmic "wind chime" notes drawn
         from a pentatonic-ish scale, scheduled at random intervals. */
      const scale = [220, 261.6, 329.6, 392, 440, 523.3, 659.3, 784];
      const playTwinkle = () => {
        if (!this.music.playing) return;
        if (this.enabled) {
          const f = scale[(Math.random() * scale.length) | 0];
          const t = ctx.currentTime;
          const o = ctx.createOscillator();
          const g = ctx.createGain();
          o.type = 'sine';
          o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.045 * this.music.duckLevel, t + 0.4);
          g.gain.exponentialRampToValueAtTime(0.0001, t + 3.2);
          o.connect(g); g.connect(master);
          o.start(t); o.stop(t + 3.3);
        }
        const next = 2200 + Math.random() * 3600;
        this.music.timers.push(setTimeout(playTwinkle, next));
      };
      this.music.timers.push(setTimeout(playTwinkle, 1800));
    } catch (e) { /* music is decorative — never break gameplay */ }
  },

  musicStop() {
    const m = this.music;
    if (!m.playing) return;
    try {
      const ctx = this.ctx;
      if (m.master) {
        m.master.gain.setTargetAtTime(0, ctx.currentTime, 0.6);
        const master = m.master;
        setTimeout(() => {
          for (const n of m.nodes) { try { n.stop(); } catch (e) {} }
          try { master.disconnect(); } catch (e) {}
        }, 900);
      }
    } catch (e) { /* noop */ }
    for (const t of m.timers) clearTimeout(t);
    m.timers = [];
    m.nodes = [];
    m.master = null;
    m.playing = false;
  },

  /* Temporarily lower music volume for big cinematic moments. */
  musicDuck(level = 0.3, recoverAfter = 0) {
    const m = this.music;
    m.duckLevel = level;
    if (m.master) {
      const ctx = this.ctx;
      m.master.gain.setTargetAtTime(0.05 * level, ctx.currentTime, 0.4);
    }
    if (recoverAfter > 0) {
      setTimeout(() => this.musicDuck(1), recoverAfter);
    }
  },
};

/* =====================================================================
   4. FX — starfield (behind UI) + particle layer (above UI).
   Stars near the hole spiral inward and are consumed: the black hole
   visibly bends the whole scene, not just the reels.
   ===================================================================== */
const FX = (() => {
  let starC, starX, fxC, fxX;
  let W = 0, H = 0, dpr = 1;
  let stars = [];
  let parts = [];
  let hole = { x: 0, y: 0, r: 60 };
  let reduced = false;

  function init(starCanvas, fxCanvas) {
    starC = starCanvas; fxC = fxCanvas;
    starX = starC.getContext('2d'); fxX = fxC.getContext('2d');
    reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    resize();
    window.addEventListener('resize', resize);
    seedStars();
  }

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = window.innerWidth; H = window.innerHeight;
    for (const c of [starC, fxC]) {
      c.width = W * dpr; c.height = H * dpr;
      c.style.width = W + 'px'; c.style.height = H + 'px';
      c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    seedStars();
  }

  function seedStars() {
    const n = reduced ? 50 : Math.min(220, Math.floor((W * H) / 9000));
    stars = [];
    for (let i = 0; i < n; i++) stars.push(newStar(true));
  }

  function newStar(anywhere) {
    return {
      x: Math.random() * W,
      y: anywhere ? Math.random() * H : (Math.random() < 0.5 ? -4 : Math.random() * H),
      z: 0.3 + Math.random() * 0.7,
      tw: Math.random() * Math.PI * 2,
    };
  }

  function setHole(x, y, r) { hole.x = x; hole.y = y; hole.r = r; }
  function holeCenter() { return { x: hole.x, y: hole.y }; }

  /* ---------------- particles ---------------- */
  function add(p) { if (parts.length < 1200) parts.push(p); }

  /* Winning-symbol matter streaming into the black hole. */
  function absorbBurst(x, y, color, n = 14) {
    n = reduced ? Math.ceil(n / 3) : n;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      add({
        kind: 'absorb', x: x + Math.cos(a) * 8, y: y + Math.sin(a) * 8,
        vx: Math.cos(a) * 40, vy: Math.sin(a) * 40,
        life: 1.6 + Math.random() * 0.5, age: 0,
        size: 1.5 + Math.random() * 2.5, color,
      });
    }
  }

  function sparkBurst(x, y, color, n = 26, speed = 220) {
    n = reduced ? Math.ceil(n / 3) : n;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = speed * (0.3 + Math.random());
      add({
        kind: 'spark', x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
        life: 0.5 + Math.random() * 0.7, age: 0,
        size: 1 + Math.random() * 2.5, color,
      });
    }
  }

  function coinShower(x, y, n = 40) {
    n = reduced ? Math.ceil(n / 3) : n;
    for (let i = 0; i < n; i++) {
      add({
        kind: 'coin', x: x + (Math.random() - 0.5) * 160, y,
        vx: (Math.random() - 0.5) * 260, vy: -260 - Math.random() * 320,
        life: 1.8 + Math.random(), age: 0,
        size: 2.5 + Math.random() * 3, color: Math.random() < 0.6 ? '#ffd966' : '#ffb347',
      });
    }
  }

  function shockwave(x, y, color = '#ffb347') {
    add({ kind: 'ring', x, y, r: 10, life: 0.9, age: 0, color });
  }

  /* Full-screen galaxy explosion for the Singularity jackpot. */
  function galaxyExplosion(x, y) {
    const colors = ['#ffd966', '#ffb347', '#ff7a1a', '#d946ef', '#8b5cf6', '#67e8f9', '#ffffff'];
    const n = reduced ? 120 : 420;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = 120 + Math.random() * 620;
      add({
        kind: 'galaxy', x, y,
        vx: Math.cos(a) * v - Math.sin(a) * v * 0.45,
        vy: Math.sin(a) * v + Math.cos(a) * v * 0.45,
        life: 1.4 + Math.random() * 1.6, age: 0,
        size: 1 + Math.random() * 3.5,
        color: colors[(Math.random() * colors.length) | 0],
      });
    }
    shockwave(x, y, '#ffffff');
    shockwave(x, y, '#d946ef');
  }

  /* ---------------- frame update ---------------- */
  function tick(dt) {
    if (!starX) return;
    /* stars */
    starX.clearRect(0, 0, W, H);
    for (const s of stars) {
      s.tw += dt * 2;
      const dx = hole.x - s.x, dy = hole.y - s.y;
      const d = Math.hypot(dx, dy);
      const pull = hole.r * 3.2;
      if (d < pull && d > 1) {
        /* gravitational spiral toward the singularity */
        const f = (1 - d / pull) * 60 * s.z;
        s.x += (dx / d) * f * dt + (-dy / d) * f * 1.6 * dt;
        s.y += (dy / d) * f * dt + (dx / d) * f * 1.6 * dt;
        if (d < hole.r * 0.55) Object.assign(s, newStar(false));
      } else {
        s.x += 3 * s.z * dt;
        if (s.x > W + 4) s.x = -4;
      }
      const a = 0.25 + 0.55 * Math.abs(Math.sin(s.tw)) * s.z;
      starX.globalAlpha = a;
      starX.fillStyle = '#cfd8ff';
      starX.fillRect(s.x, s.y, s.z * 1.7, s.z * 1.7);
    }
    starX.globalAlpha = 1;

    /* particles */
    fxX.clearRect(0, 0, W, H);
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.age += dt;
      if (p.age >= p.life) { parts.splice(i, 1); continue; }
      const t = p.age / p.life;

      if (p.kind === 'absorb') {
        const dx = hole.x - p.x, dy = hole.y - p.y;
        const d = Math.max(8, Math.hypot(dx, dy));
        p.vx += (dx / d) * 1400 * dt + (-dy / d) * 460 * dt;
        p.vy += (dy / d) * 1400 * dt + (dx / d) * 460 * dt;
        p.vx *= 0.985; p.vy *= 0.985;
        p.x += p.vx * dt; p.y += p.vy * dt;
        if (d < hole.r * 0.5) { parts.splice(i, 1); continue; }
      } else if (p.kind === 'spark' || p.kind === 'galaxy') {
        p.vx *= 0.985; p.vy *= 0.985;
        if (p.kind === 'galaxy') p.vy += 30 * dt;
        p.x += p.vx * dt; p.y += p.vy * dt;
      } else if (p.kind === 'coin') {
        p.vy += 760 * dt;
        p.x += p.vx * dt; p.y += p.vy * dt;
      } else if (p.kind === 'ring') {
        p.r += 900 * dt;
        fxX.globalAlpha = 1 - t;
        fxX.strokeStyle = p.color;
        fxX.lineWidth = 3 * (1 - t) + 0.5;
        fxX.beginPath(); fxX.arc(p.x, p.y, p.r, 0, Math.PI * 2); fxX.stroke();
        continue;
      }
      fxX.globalAlpha = 1 - t;
      fxX.fillStyle = p.color;
      fxX.beginPath(); fxX.arc(p.x, p.y, p.size * (1 - t * 0.5), 0, Math.PI * 2); fxX.fill();
    }
    fxX.globalAlpha = 1;
  }

  return { init, tick, setHole, holeCenter, absorbBurst, sparkBurst, coinShower, shockwave, galaxyExplosion };
})();

/* =====================================================================
   5. REEL — strip-scrolling physics. One shared rAF loop ticks all reels.
   States: idle → accel → cruise → braking → (bounce) → idle.
   ===================================================================== */
const ReelCfg = {
  ACCEL: 6200,          // px/s²
  VMAX_CELLS: 16,       // top speed, in cell-heights per second
  BRAKE: 4.6,           // proportional braking constant (1/s)
  MINV_CELLS: 3.6,      // minimum landing speed
  FILLERS: 2,           // random symbols before the final ones land
  SPIN_MS: 2000,        // target total spin time: launch → last reel lands
  STOP_STAGGER: 150,    // ms between successive reel-stop commands
  BRAKE_EST: 760,       // ≈ time (ms) a reel takes to brake & land once told to stop
};

class Reel {
  constructor(root, index) {
    this.root = root;
    this.index = index;
    this.strip = document.createElement('div');
    this.strip.className = 'strip';
    root.appendChild(this.strip);
    this.symbols = [];
    for (let i = 0; i < 5; i++) this.symbols.push(Reel.filler());
    this.offset = 0;
    this.v = 0;
    this.state = 'idle';
    this.pending = null;
    this._landed = false;
    this._resolve = null;
    this.render();
  }

  cellH() { return UI.cellH || 96; }

  /* Cells are either a symbol id string ('STAR') or a bonus cell spec
     ({ kind: 'POD', value }) during Wormhole Harvest spins. */
  makeCell(spec) {
    const kind = typeof spec === 'string' ? spec : spec.kind;
    const d = document.createElement('div');
    d.className = 'cell';
    d.dataset.sym = kind;
    const s = document.createElement('span');
    s.className = 'sym';
    s.innerHTML = SYMBOL_ART[kind] || (Engine.SYMBOLS[kind] ? Engine.SYMBOLS[kind].glyph : '');
    d.appendChild(s);
    if (typeof spec === 'object' && spec.kind === 'POD' && spec.value != null) {
      const v = document.createElement('span');
      v.className = 'pod-value';
      v.textContent = fmt(spec.value);
      d.appendChild(v);
    }
    return d;
  }

  /* Filler symbols flashing past mid-spin — bonus debris during harvest. */
  static filler() {
    if (!UI.wormholeMode) return Engine.randomFiller();
    const r = Math.random();
    if (r < 0.72) return 'VOID';
    if (r < 0.95) return { kind: 'POD', value: [0.2, 0.4, 0.6, 1, 2][Math.floor(Math.random() * 5)] * currentBet() };
    return { kind: 'HARV' };
  }

  render() {
    this.strip.innerHTML = '';
    for (const id of this.symbols) this.strip.appendChild(this.makeCell(id));
    this.apply();
  }

  apply() {
    this.strip.style.transform = `translate3d(0, ${this.offset - this.cellH()}px, 0)`;
  }

  visibleCells() { return Array.from(this.strip.children).slice(1, 4); }

  /* Instantly show a column (used for cascades / restoring state). */
  setColumn(col, dropInfo = null) {
    this.symbols = [Reel.filler(), ...col, Reel.filler()];
    this.offset = 0;
    this.render();
    if (dropInfo && dropInfo.removed > 0) {
      const fall = dropInfo.removed * this.cellH();
      this.visibleCells().forEach((cell, r) => {
        cell.style.setProperty('--fall', fall + 'px');
        cell.style.animationDelay = (r * 45) + 'ms';
        cell.classList.add('drop');
        cell.addEventListener('animationend', () => cell.classList.remove('drop'), { once: true });
      });
    }
  }

  startSpin() {
    this.state = 'accel';
    this.v = 0;
    this.pending = null;
    this._landed = false;
    this.root.classList.add('spinning');
    this.root.classList.remove('anticipate');
  }

  /* Queue the landing sequence. pending is consumed top-first; the last
     four entries guarantee the final visible column = finalCol. */
  stopWith(finalCol) {
    const f = Reel.filler;
    const fillers = [];
    for (let i = 0; i < ReelCfg.FILLERS; i++) fillers.push(f());
    this.pending = [...fillers, f(), finalCol[2], finalCol[1], finalCol[0], f()];
    this.state = 'braking';
    return new Promise((res) => { this._resolve = res; });
  }

  cycle() {
    if (this.pending && this.pending.length) {
      this.symbols.unshift(this.pending.shift());
      if (this.pending.length === 0) this._landed = true;
    } else {
      this.symbols.unshift(Reel.filler());
    }
    this.symbols.pop();
    this.render();
  }

  land() {
    this.offset = 0;
    this.v = 0;
    this.state = 'idle';
    this.apply();
    this.root.classList.remove('spinning', 'anticipate');
    this.strip.classList.add('bounce');
    this.strip.addEventListener('animationend', () => this.strip.classList.remove('bounce'), { once: true });
    Audio2.reelStop(this.index);
    if (this._resolve) { this._resolve(); this._resolve = null; }
  }

  tick(dt) {
    if (this.state === 'idle') return;
    const h = this.cellH();
    const slow = UI.slowMo || 1;
    const eff = dt / slow;
    const VMAX = ReelCfg.VMAX_CELLS * h;

    if (this.state === 'accel') {
      this.v = Math.min(VMAX, this.v + ReelCfg.ACCEL * eff);
      if (this.v >= VMAX) this.state = 'cruise';
    } else if (this.state === 'braking' && this.pending) {
      const remaining = this.pending.length * h - this.offset;
      this.v = Math.max(ReelCfg.MINV_CELLS * h, Math.min(this.v, remaining * ReelCfg.BRAKE));
    }

    this.offset += this.v * eff;
    while (this.offset >= h && !this._landed) {
      this.offset -= h;
      this.cycle();
    }
    if (this._landed) { this.land(); return; }
    this.apply();
  }
}

/* =====================================================================
   6. UI — state, orchestration, overlays, cinematics.
   ===================================================================== */
const BET_STEPS = [
  0.20, 0.40, 0.60, 0.80, 1.00, 1.20, 1.60, 2.00, 2.40, 3.00,
  4.00, 5.00, 6.00, 8.00, 10.00, 12.00, 16.00, 20.00, 25.00,
  30.00, 40.00, 50.00, 60.00, 80.00, 100.00,
];

const UI = {
  balance: 1000.00,
  betIndex: BET_STEPS.indexOf(1.00),
  busy: false,
  inFreeSpins: false,
  slowMo: 1,
  cellH: 96,
  reels: [],
  els: {},
  lastTime: 0,
  autoSpinsRemaining: 0,
  autoSpinActive: false,
  wormholeMode: false,
  source: null,        // outcome source: live Stake RGS or local mock
  _whLeft: 0,          // harvest spins remaining (display)
};

function $(sel) { return document.querySelector(sel); }
function $$(sel) { return Array.from(document.querySelectorAll(sel)); }

function setMsg(text, tone = '') {
  const m = UI.els.msg;
  m.textContent = text;
  m.className = 'msg' + (tone ? ' ' + tone : '');
  m.classList.remove('flash');
  void m.offsetWidth; // restart animation
  m.classList.add('flash');
}

function currentBet() { return BET_STEPS[UI.betIndex]; }

function updateBalance(animateFrom = null) {
  const el = UI.els.balance;
  if (animateFrom !== null) animateNumber(el, animateFrom, UI.balance, 800);
  else el.textContent = fmt(UI.balance);
}

function updateBetDisplay() {
  UI.els.bet.textContent = fmt(currentBet());
  UI.els.betMinus.disabled = UI.betIndex === 0 || UI.busy;
  UI.els.betPlus.disabled = UI.betIndex === BET_STEPS.length - 1 || UI.busy;
}

function changeBet(delta) {
  if (UI.busy) return;
  UI.betIndex = clamp(UI.betIndex + delta, 0, BET_STEPS.length - 1);
  updateBetDisplay();
  Audio2.tone(500 + UI.betIndex * 14, 0.06, 'square', 0.04);
}

function setControlsLocked(locked) {
  UI.els.spin.disabled = locked;
  UI.els.betMinus.disabled = locked || UI.betIndex === 0;
  UI.els.betPlus.disabled = locked || UI.betIndex === BET_STEPS.length - 1;
  UI.els.maxBet.disabled = locked;
}

/* ------------------------------------------------------------------
   Geometry helpers — everything flies toward the black hole core.
------------------------------------------------------------------ */
function holeRectCenter() {
  const r = UI.els.holeCore.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, r: r.width / 2 };
}

function syncHoleToFX() {
  const c = holeRectCenter();
  FX.setHole(c.x, c.y, Math.max(40, c.r));
}

function measureCells() {
  const cell = document.querySelector('.cell');
  if (cell) UI.cellH = cell.offsetHeight;
  document.documentElement.style.setProperty('--cell-h-px', UI.cellH + 'px');
}

function holePulse(strength = 1) {
  const h = UI.els.hole;
  h.classList.remove('pulse', 'pulse-big');
  void h.offsetWidth;
  h.classList.add(strength > 1 ? 'pulse-big' : 'pulse');
}

/* ------------------------------------------------------------------
   Payline win presentation
------------------------------------------------------------------ */
const LINE_COLORS = ['#ffd966', '#67e8f9', '#d946ef', '#8b5cf6', '#ff7a1a', '#7CFC9B'];

function cellCenter(col, row) {
  const reel = UI.reels[col];
  const cell = reel.visibleCells()[row];
  const cr = cell.getBoundingClientRect();
  const lr = UI.els.lineLayer.getBoundingClientRect();
  return { x: cr.left + cr.width / 2 - lr.left, y: cr.top + cr.height / 2 - lr.top };
}

function drawWinLines(wins) {
  const svg = UI.els.lineLayer;
  const lr = svg.getBoundingClientRect();
  svg.setAttribute('viewBox', `0 0 ${lr.width} ${lr.height}`);
  svg.innerHTML = '';
  wins.forEach((w, i) => {
    const pts = w.positions.map((p) => {
      const c = cellCenter(p.col, p.row);
      return `${c.x},${c.y}`;
    }).join(' ');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', pts);
    poly.setAttribute('class', 'winline');
    poly.style.stroke = LINE_COLORS[i % LINE_COLORS.length];
    poly.style.animationDelay = (i * 60) + 'ms';
    svg.appendChild(poly);
  });
}

function clearWinLines() { UI.els.lineLayer.innerHTML = ''; }

/* ------------------------------------------------------------------
   Multiplier planet flight: a clone leaves orbit, slams into the board.
------------------------------------------------------------------ */
async function planetFly(mult) {
  const src = document.querySelector(`.m-planet[data-mult="${mult}"]`) ||
              document.querySelector('.m-planet');
  const board = UI.els.reelhouse.getBoundingClientRect();
  const from = src.getBoundingClientRect();
  src.classList.add('charging');

  const ghost = document.createElement('div');
  ghost.className = 'planet-ghost m' + mult;
  ghost.textContent = '×' + mult;
  ghost.style.left = (from.left + from.width / 2) + 'px';
  ghost.style.top = (from.top + from.height / 2) + 'px';
  document.body.appendChild(ghost);
  Audio2.planet();

  await sleep(30);
  ghost.style.left = (board.left + board.width / 2) + 'px';
  ghost.style.top = (board.top + board.height / 2) + 'px';
  ghost.classList.add('arrive');
  await sleep(620 * UI.slowMo);

  FX.sparkBurst(board.left + board.width / 2, board.top + board.height / 2,
    mult >= 5 ? '#d946ef' : '#ffb347', 40, 320);
  FX.shockwave(board.left + board.width / 2, board.top + board.height / 2, '#d946ef');
  ghost.classList.add('burst');
  await sleep(420 * UI.slowMo);
  ghost.remove();
  src.classList.remove('charging');
}

/* ------------------------------------------------------------------
   Cascade step playback: highlight → spaghettify into the hole → drop.
------------------------------------------------------------------ */
const SYM_COLORS = {
  ROCK: '#8d97b3', COMET: '#67e8f9', SAT: '#9fb4ff', SCOPE: '#b48cff',
  STAR: '#ffd966', PLANET: '#ffb347', ROCKET: '#ff7a1a', ALIEN: '#7CFC9B',
  GALAXY: '#d946ef', WILD: '#ffffff', SCATTER: '#ffd966',
  WORM: '#67e8f9', POD: '#5ff2d6', HARV: '#5af0a8', VOID: '#8d97b3',
};

async function playStep(step, runningTotal) {
  const slow = UI.slowMo;

  /* 1) Highlight winning cells + draw the paylines. */
  drawWinLines(step.wins);
  const winningCells = [];
  for (const p of step.removed) {
    const cell = UI.reels[p.col].visibleCells()[p.row];
    cell.classList.add('hit');
    winningCells.push({ cell, pos: p });
  }
  if (step.mult > 1) {
    UI.els.cascadeMult.textContent = '×' + step.mult;
    UI.els.cascadeMult.classList.add('show');
  }
  Audio2.win(Math.min(2, step.wins.length - 1));
  await sleep(620 * slow);

  /* 2) Multiplier planet strike (if drawn). */
  if (step.planet) await planetFly(step.planet);

  /* 3) Spaghettification — stretch toward the hole, shatter, absorb. */
  const hc = holeRectCenter();
  Audio2.absorb();
  for (const { cell } of winningCells) {
    const cr = cell.getBoundingClientRect();
    const cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
    cell.style.setProperty('--tx', (hc.x - cx) + 'px');
    cell.style.setProperty('--ty', (hc.y - cy) + 'px');
    cell.classList.add('absorb');
    FX.absorbBurst(cx, cy, SYM_COLORS[cell.dataset.sym] || '#ffd966', 14);
  }
  holePulse(step.win >= currentBet() * 10 ? 2 : 1);
  await sleep(700 * slow);
  clearWinLines();

  /* 4) Win amount ticks up on the win bar. */
  UI.els.winLabel.textContent = step.mult > 1 ? `CASCADE ×${step.mult}` : 'WIN';
  UI.els.winbar.classList.add('show');
  await animateNumber(UI.els.winAmount, runningTotal, runningTotal + step.win, 520);

  /* 5) Collapse: survivors drop, fresh matter falls in from above. */
  const removedPerCol = new Array(Engine.REELS).fill(0);
  for (const p of step.removed) removedPerCol[p.col]++;
  Audio2.cascadeDrop();
  for (let c = 0; c < Engine.REELS; c++) {
    UI.reels[c].setColumn(step.gridAfter[c], { removed: removedPerCol[c] });
  }
  UI.els.cascadeMult.classList.remove('show');
  await sleep(430 * slow);
  return runningTotal + step.win;
}

/* ------------------------------------------------------------------
   Full spin playback (used by base game and free spins).
------------------------------------------------------------------ */
async function spinReels(result) {
  Audio2.spinStart();
  clearWinLines();
  UI.els.winbar.classList.remove('show');
  UI.els.winAmount.textContent = fmt(0);

  const slow = UI.slowMo;
  const n = UI.reels.length;
  const t0 = performance.now();

  /* launch */
  for (let i = 0; i < n; i++) {
    setTimeout(() => UI.reels[i].startSpin(), i * 70 * slow);
  }

  /* scatter anticipation flags — the result is already known, so this can
     be precomputed without waiting for reels to physically land */
  const anticipate = [];
  let scattersSoFar = 0;
  for (let i = 0; i < n; i++) {
    anticipate[i] = scattersSoFar >= 2 && i >= 2;
    scattersSoFar += result.initialGrid[i].filter((s) => s === 'SCATTER').length;
  }

  /* cruise phase, sized so the LAST reel lands ≈ SPIN_MS after launch:
     SPIN_MS = cruise + stop stagger across reels + braking time */
  const stopSeq = ReelCfg.STOP_STAGGER * (n - 1) + ReelCfg.BRAKE_EST;
  const cruise = ReelCfg.SPIN_MS * slow - stopSeq * slow - (performance.now() - t0);
  await sleep(Math.max((70 * n + 180) * slow, cruise));

  /* staggered, overlapping stops (reels land left → right) with
     scatter anticipation pauses where earned */
  const landings = [];
  for (let i = 0; i < n; i++) {
    if (anticipate[i]) {
      await Promise.all(landings);   // let earlier reels settle for the tease
      UI.reels[i].root.classList.add('anticipate');
      Audio2.tone(700 + i * 60, 0.4, 'sine', 0.05);
      await sleep(280 * slow);
    }
    landings.push(UI.reels[i].stopWith(result.initialGrid[i]));
    if (i < n - 1) await sleep(ReelCfg.STOP_STAGGER * slow);
  }
  await Promise.all(landings);
}

/* ------------------------------------------------------------------
   Big win celebration tiers
------------------------------------------------------------------ */
async function maybeBigWin(win, bet) {
  const x = win / bet;
  if (x < 15) return;
  const tier = x >= 100 ? 'COSMIC WIN' : x >= 40 ? 'MEGA WIN' : 'BIG WIN';
  const ov = UI.els.bigwin;
  ov.querySelector('.bw-title').textContent = tier;
  ov.classList.add('open', x >= 100 ? 't3' : x >= 40 ? 't2' : 't1');
  Audio2.jackpot();
  Audio2.musicDuck(0.25, 2400);
  const center = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  FX.coinShower(center.x, center.y - 60, x >= 100 ? 90 : 50);
  FX.sparkBurst(center.x, center.y, '#ffd966', 60, 380);
  const amountEl = ov.querySelector('.bw-amount');
  let skipped = false;
  const skip = () => { skipped = true; };
  ov.addEventListener('click', skip, { once: true });
  await animateNumber(amountEl, 0, win, 1600);
  for (let w = 0; w < 12 && !skipped; w++) await sleep(100);
  ov.removeEventListener('click', skip);
  ov.classList.remove('open', 't1', 't2', 't3');
}

/* ------------------------------------------------------------------
   Event Horizon mode — time dilation for one spin.
------------------------------------------------------------------ */
function enterEventHorizon() {
  UI.slowMo = 1.9;
  document.body.classList.add('event-horizon');
  UI.els.ehBanner.classList.add('show');
  Audio2.horizon();
  setMsg('EVENT HORIZON — TIME DILATES, ODDS BEND', 'violet');
}

function exitEventHorizon() {
  UI.slowMo = 1;
  document.body.classList.remove('event-horizon');
  UI.els.ehBanner.classList.remove('show');
}

/* ------------------------------------------------------------------
   Wormhole Harvest — collect-style bonus. PODs carry credit values;
   HARVESTER drones collect every pod on screen (×2 if two drones).
------------------------------------------------------------------ */
async function spinBonusReels(grid) {
  Audio2.spinStart();
  clearWinLines();
  const n = UI.reels.length;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    setTimeout(() => UI.reels[i].startSpin(), i * 70);
  }
  const stopSeq = ReelCfg.STOP_STAGGER * (n - 1) + ReelCfg.BRAKE_EST;
  const cruise = ReelCfg.SPIN_MS - stopSeq - (performance.now() - t0);
  await sleep(Math.max(70 * n + 180, cruise));
  const landings = [];
  for (let i = 0; i < n; i++) {
    landings.push(UI.reels[i].stopWith(grid[i]));
    if (i < n - 1) await sleep(ReelCfg.STOP_STAGGER);
  }
  await Promise.all(landings);
}

/* ==================================================================
   Server-authoritative playback.

   Outcomes are no longer decided here — they arrive from the outcome
   source (the live Stake RGS, or the offline local mock) as an ordered
   `events` stream (see Engine.resolveRound / stake/rgs.js). playFromEvents
   walks that stream and drives the existing animation primitives, so the
   exact same renderer serves both the live RGS and offline development.
   ================================================================== */

const round2 = (n) => Math.round(n * 100) / 100;

/* Rebuild the per-cascade structure playStep expects from a cascade event. */
function reconstructStep(e) {
  const seen = new Set();
  const removed = [];
  for (const w of e.wins) {
    for (const p of w.positions) {
      const k = p.col + ':' + p.row;
      if (!seen.has(k)) { seen.add(k); removed.push({ col: p.col, row: p.row }); }
    }
  }
  return { wins: e.wins, removed, mult: e.mult, planet: e.planet, win: e.win, gridAfter: e.boardAfter };
}

function clearSpecials() {
  document.querySelectorAll('.scatter-hit, .worm-hit')
    .forEach((c) => c.classList.remove('scatter-hit', 'worm-hit'));
}

/* Flash scatter / wormhole cells on a freshly-revealed board. */
async function flashSpecials(e) {
  let flashed = false;
  if (e.scatters && e.scatters.length >= 3) {
    Audio2.scatter();
    for (const p of e.scatters) UI.reels[p.col].visibleCells()[p.row].classList.add('scatter-hit');
    setMsg(`${e.scatters.length} SINGULARITY CORES — GRAVITY WELL OPENS`, 'gold');
    flashed = true;
  }
  if (e.worms && e.worms.length >= 3) {
    Audio2.scatter();
    for (const p of e.worms) UI.reels[p.col].visibleCells()[p.row].classList.add('worm-hit');
    setMsg(`${e.worms.length} WORMHOLE BEACONS — SPACE IS TEARING`, 'teal');
    flashed = true;
  }
  if (flashed) await sleep(1100);
}

/* Generic intro/outro overlay with a click-or-timeout dismiss. */
async function showOverlay(el, sel, text, ms, celebratory) {
  if (sel) el.querySelector(sel).textContent = text;
  el.classList.add('open');
  if (celebratory) {
    Audio2.jackpot();
    FX.coinShower(window.innerWidth / 2, window.innerHeight / 2 - 60, 60);
  } else {
    Audio2.scatter();
  }
  await new Promise((res) => {
    const done = () => { clearTimeout(t); res(); };
    const t = setTimeout(done, ms);
    el.addEventListener('click', done, { once: true });
  });
  el.classList.remove('open');
}

/* One Wormhole Harvest spin, rendered from a harvestSpin event. */
async function renderHarvestSpin(e, whTotal) {
  if (UI._whLeft != null) { UI._whLeft--; UI.els.whCount.textContent = Math.max(0, UI._whLeft); }
  setMsg(`HARVEST SPIN ${e.spin} — SCANNING FOR DARK MATTER`, 'teal');
  await spinBonusReels(e.grid);

  if (e.harvesters > 0 && e.pods.length > 0) {
    e.harvs.forEach((p) => UI.reels[p.col].visibleCells()[p.row].classList.add('harv-hit'));
    Audio2.scatter();
    setMsg(e.harvesters > 1
      ? `${e.harvesters} HARVESTERS LOCKED — DOUBLE COLLECT`
      : 'HARVESTER LOCKED — COLLECTING PODS', 'teal');
    if (e.harvesters > 1) {
      UI.els.cascadeMult.textContent = '×' + e.harvesters + ' COLLECT';
      UI.els.cascadeMult.classList.add('show');
    }
    await sleep(750);

    UI.els.winLabel.textContent = 'HARVEST';
    UI.els.winbar.classList.add('show');
    let running = whTotal;
    for (const p of e.pods) {
      const cell = UI.reels[p.col].visibleCells()[p.row];
      const cr = cell.getBoundingClientRect();
      cell.classList.add('pod-collect');
      FX.sparkBurst(cr.left + cr.width / 2, cr.top + cr.height / 2, '#5ff2d6', 14);
      Audio2.tone(820 + Math.random() * 240, 0.1, 'sine', 0.05);
      await animateNumber(UI.els.winAmount, running, running + p.value * e.harvesters, 260);
      running = round2(running + p.value * e.harvesters);
    }
    whTotal = round2(whTotal + e.win);
    UI.els.whTotal.textContent = fmt(whTotal);
    UI.els.cascadeMult.classList.remove('show');
    holePulse(e.win >= currentBet() * 10 ? 2 : 1);
    await sleep(650);
    document.querySelectorAll('.harv-hit, .pod-collect')
      .forEach((c) => c.classList.remove('harv-hit', 'pod-collect'));
  } else if (e.pods.length > 0) {
    setMsg('PODS ADRIFT — NO HARVESTER IN RANGE', '');
    await sleep(620);
  } else {
    setMsg('EMPTY SECTOR — THE WORMHOLE HUMS', '');
    await sleep(420);
  }
  return whTotal;
}

/* Walk the round's event stream and render it. Balance is NOT touched
   here — it is settled once per round by the outcome-source lifecycle
   (debit on play, credit on end-round) in doSpin. */
async function playFromEvents(events) {
  let context = 'base';   // 'base' | 'free' | 'harvest'
  let spinWin = 0;        // current spin's win-bar running total
  let fsTotal = 0, whTotal = 0;

  for (const e of events) {
    /* Event Horizon only dilates the base spin; the first structural
       event after it returns time to normal. */
    if (UI.slowMo !== 1 && e.type !== 'reveal' && e.type !== 'cascade' && e.type !== 'scatterPay') {
      exitEventHorizon();
    }

    switch (e.type) {
      case 'reveal':
        clearSpecials();
        if (e.eventHorizon) enterEventHorizon();
        await spinReels({ initialGrid: e.board });
        spinWin = 0;
        await flashSpecials(e);
        break;

      case 'freeReveal':
        clearSpecials();
        setMsg(`FREE SPIN ${e.spin} — MULTIPLIERS DOUBLED`, 'violet');
        await spinReels({ initialGrid: e.board });
        spinWin = 0;
        await flashSpecials(e);
        break;

      case 'cascade':
        spinWin = await playStep(reconstructStep(e), spinWin);
        if (context === 'free') { fsTotal = round2(fsTotal + e.win); UI.els.fsTotal.textContent = fmt(fsTotal); }
        break;

      case 'scatterPay':
        UI.els.winLabel.textContent = 'SCATTER PAY';
        UI.els.winbar.classList.add('show');
        await animateNumber(UI.els.winAmount, spinWin, spinWin + e.win, 520);
        spinWin = round2(spinWin + e.win);
        if (context === 'free') { fsTotal = round2(fsTotal + e.win); UI.els.fsTotal.textContent = fmt(fsTotal); }
        clearSpecials();
        break;

      case 'freeSpinsAwarded':
      case 'wormholeAwarded':
        /* Visual flash already happened on the reveal; nothing to do. */
        break;

      case 'freeSpinsStart':
        context = 'free';
        UI.inFreeSpins = true;
        fsTotal = 0;
        document.body.classList.add('free-spins');
        await showOverlay(UI.els.fsIntro, '.fs-n', e.awarded, 3200, false);
        UI.els.fsBadge.classList.add('show');
        UI.els.fsCount.textContent = e.awarded;
        UI.els.fsTotal.textContent = fmt(0);
        break;

      case 'freeSpinsRetrigger':
        UI.els.fsCount.textContent = e.remaining;
        setMsg(`RETRIGGER! +${e.added} FREE SPINS`, 'gold');
        Audio2.scatter();
        await sleep(1000);
        break;

      case 'freeSpinsEnd':
        UI.els.fsBadge.classList.remove('show');
        document.body.classList.remove('free-spins');
        UI.inFreeSpins = false;
        await showOverlay(UI.els.fsOutro, '.fs-won', fmt(e.win), 3400, true);
        context = 'base';
        break;

      case 'wormholeStart':
        context = 'harvest';
        UI.wormholeMode = true;
        UI._whLeft = e.spins;
        document.body.classList.add('wormhole-mode');
        await showOverlay(UI.els.whIntro, '.wh-n', e.spins, 3200, false);
        UI.els.whBadge.classList.add('show');
        UI.els.whCount.textContent = e.spins;
        UI.els.whTotal.textContent = fmt(0);
        whTotal = 0;
        break;

      case 'harvestSpin':
        whTotal = await renderHarvestSpin(e, whTotal);
        break;

      case 'wormholeEnd':
        UI.els.whBadge.classList.remove('show');
        await showOverlay(UI.els.whOutro, '.wh-won', fmt(e.win), 3400, true);
        UI.wormholeMode = false;
        document.body.classList.remove('wormhole-mode');
        for (const reel of UI.reels) {
          reel.setColumn([Engine.randomFiller(), Engine.randomFiller(), Engine.randomFiller()]);
        }
        UI.els.winbar.classList.remove('show');
        context = 'base';
        break;

      case 'roundEnd':
        if (UI.slowMo !== 1) exitEventHorizon();
        await maybeBigWin(e.totalWin, currentBet());
        break;
    }
  }
}

/* ------------------------------------------------------------------
   The main spin entry point.
------------------------------------------------------------------ */
async function doSpin() {
  if (UI.busy) return;
  const bet = currentBet();

  if (UI.balance < bet) {
    setMsg('INSUFFICIENT CREDITS — LOWER YOUR BET', 'warn');
    UI.els.controls.classList.remove('shake');
    void UI.els.controls.offsetWidth;
    UI.els.controls.classList.add('shake');
    if (UI.balance < BET_STEPS[0]) UI.els.brokeOverlay.classList.add('open');
    return;
  }

  UI.busy = true;
  setControlsLocked(true);
  UI.els.spin.classList.add('spinning');

  try {
    setMsg('THE VOID IS WATCHING…');

    /* Ask the outcome source (live RGS or local mock) for the round.
       The source debits the stake; the win is finalized at end-round.
       Each round is independent — no state carries between bets. */
    const outcome = await UI.source.play(bet);

    /* Show the post-stake balance straight away. */
    let prev = UI.balance;
    UI.balance = UI.source.balance;
    updateBalance(prev);

    /* Render the round purely from its event stream. */
    await playFromEvents(outcome.events);

    if (outcome.win > 0) {
      await UI.source.endRound();            // RGS settles the win
      setMsg(`THE VOID GIVES BACK — WIN ${fmt(outcome.win)}`, 'gold');
    } else {
      setMsg('ABSORBED BY THE DARK. SPIN AGAIN.');
    }

    /* Trust the source's balance after settlement. */
    prev = UI.balance;
    UI.balance = UI.source.balance;
    updateBalance(prev);

    if (UI.balance < BET_STEPS[0]) {
      await sleep(700);
      UI.els.brokeOverlay.classList.add('open');
    }
  } catch (err) {
    /* Never strand the machine in a locked state. */
    console.error('Spin error:', err);
    if (UI.slowMo !== 1) exitEventHorizon();
    UI.inFreeSpins = false;
    UI.wormholeMode = false;
    document.body.classList.remove('wormhole-mode', 'free-spins');
    setMsg('GRAVITATIONAL ANOMALY — PLEASE SPIN AGAIN', 'warn');
    stopAutoSpin();
  } finally {
    UI.busy = false;
    UI.els.spin.classList.remove('spinning');
    setControlsLocked(false);
    updateBetDisplay();
  }

  /* Auto-spin: queue the next spin unless we've run out of credits,
     spins, or the player stopped it mid-sequence. */
  if (UI.autoSpinActive) {
    if (UI.balance < currentBet() || UI.els.brokeOverlay.classList.contains('open')) {
      stopAutoSpin();
    } else {
      UI.autoSpinsRemaining--;
      updateAutoSpinLabel();
      if (UI.autoSpinsRemaining <= 0) {
        stopAutoSpin();
      } else {
        setTimeout(() => doSpin(), 500);
      }
    }
  }
}

/* ------------------------------------------------------------------
   Auto spin — repeats the spin a chosen number of times.
------------------------------------------------------------------ */
function updateAutoSpinLabel() {
  const label = UI.els.autoLabel;
  if (UI.autoSpinActive) {
    label.textContent = String(UI.autoSpinsRemaining);
  } else {
    label.textContent = 'AUTO';
  }
}

function startAutoSpin(count) {
  UI.autoSpinActive = true;
  UI.autoSpinsRemaining = count;
  UI.els.autoBtn.classList.add('active');
  updateAutoSpinLabel();
  UI.els.autospinModal.classList.remove('open');
  setMsg(`AUTO SPIN ENGAGED — ${count} SPINS`, 'violet');
  if (!UI.busy) doSpin();
}

function stopAutoSpin() {
  if (!UI.autoSpinActive && UI.autoSpinsRemaining === 0) return;
  UI.autoSpinActive = false;
  UI.autoSpinsRemaining = 0;
  UI.els.autoBtn.classList.remove('active');
  updateAutoSpinLabel();
}

/* ------------------------------------------------------------------
   Paytable / info modal content (generated from engine data).
------------------------------------------------------------------ */
function buildInfoModal() {
  const body = UI.els.infoBody;
  const order = ['GALAXY', 'WILD', 'ALIEN', 'ROCKET', 'PLANET', 'STAR', 'SCOPE', 'SAT', 'COMET', 'ROCK'];
  let html = '<h3>Symbol Pays <small>(× line bet — line bet = total bet ÷ 20)</small></h3><div class="pay-grid">';
  for (const id of order) {
    const s = Engine.SYMBOLS[id];
    html += `<div class="pay-row"><span class="pay-sym" data-sym="${id}">${SYMBOL_ART[id]}</span>
      <span class="pay-name">${s.name}${id === 'WILD' ? ' — substitutes all except the Singularity Core' : ''}</span>
      <span class="pay-vals">3× <b>${s.pays[3]}</b> &nbsp; 4× <b>${s.pays[4]}</b> &nbsp; 5× <b>${s.pays[5]}</b></span></div>`;
  }
  html += `<div class="pay-row"><span class="pay-sym" data-sym="SCATTER">${SYMBOL_ART.SCATTER}</span>
    <span class="pay-name">Singularity Core — pays anywhere (× total bet)</span>
    <span class="pay-vals">3× <b>${Engine.SCATTER_PAYS[3]}</b> &nbsp; 4× <b>${Engine.SCATTER_PAYS[4]}</b> &nbsp; 5× <b>${Engine.SCATTER_PAYS[5]}</b></span></div>`;
  html += `<div class="pay-row"><span class="pay-sym" data-sym="WORM">${SYMBOL_ART.WORM}</span>
    <span class="pay-name">Wormhole Beacon — 3, 4, 5 anywhere tear open the Wormhole Harvest</span>
    <span class="pay-vals">3× <b>${Engine.WH_AWARD[3]}</b> &nbsp; 4× <b>${Engine.WH_AWARD[4]}</b> &nbsp; 5× <b>${Engine.WH_AWARD[5]}</b> spins</span></div></div>`;

  html += `<h3>Features</h3><ul class="feat-list">
    <li><b>Cascading Reels</b> — winning symbols are absorbed by the black hole; new matter falls in. Consecutive cascades multiply wins ×1 → ×2 → ×3 → ×5 (doubled to ×2 → ×4 → ×6 → ×10 during free spins).</li>
    <li><b>Multiplier Planets</b> — orbiting planets can crash into a winning cascade and multiply it ×2, ×3 or ×5.</li>
    <li><b>Free Spins</b> — 3, 4, 5 Singularity Cores award 10, 15, 20 free spins. 3+ cores during free spins retrigger +5.</li>
    <li><b>Event Horizon</b> — any base spin can independently slip past the event horizon: time dilates, the reels spin in slow motion on an enriched strip with far more premiums, wilds and scatters. Each spin rolls for it fresh, so it never depends on previous spins.</li>
    <li><b>Wormhole Harvest</b> — 3+ Wormhole Beacons award ${Engine.WH_AWARD[3]}/${Engine.WH_AWARD[4]}/${Engine.WH_AWARD[5]} Harvest Spins on a special strip. Dark-Matter Pods land carrying credit values (up to 50× total bet each); when a Harvester Drone lands it collects <i>every</i> pod on screen — two drones collect everything twice. Beacons appear on paid spins only.</li>
  </ul>`;

  html += '<h3>Paylines (20)</h3><div class="lines-grid">';
  Engine.PAYLINES.forEach((line, i) => {
    let mini = `<div class="line-mini"><span class="ln">${i + 1}</span><div class="mini-grid">`;
    for (let r = 0; r < 3; r++)
      for (let c = 0; c < 5; c++)
        mini += `<i class="${line[c] === r ? 'on' : ''}"></i>`;
    mini += '</div></div>';
    html += mini;
  });
  html += '</div><p class="rtp-note">All wins pay left to right on adjacent reels. Theoretical RTP ≈ 95.5% (Monte Carlo verified across all features).</p>';
  html += '<p class="rtp-note legal-note">Malfunction voids all wins and plays. A consistent internet connection is required. In the event of a disconnection, reload the game to finish any uncompleted rounds. The expected return is calculated over many plays. The game display is not representative of any physical device and is for illustrative purposes only. Winnings are settled according to the amount received from the Remote Game Server and not from events within the web browser. TM and \u00A9 2026 Stake Engine.</p>';
  body.innerHTML = html;
}

/* ------------------------------------------------------------------
   Boot
------------------------------------------------------------------ */
function initGame() {
  const E = UI.els;
  E.balance = $('#balance-val');
  E.bet = $('#bet-val');
  E.betMinus = $('#bet-minus');
  E.betPlus = $('#bet-plus');
  E.maxBet = $('#btn-max');
  E.spin = $('#btn-spin');
  E.msg = $('#msg');
  E.reelsRoot = $('#reels');
  E.reelhouse = $('#reelhouse');
  E.lineLayer = $('#linelayer');
  E.winbar = $('#winbar');
  E.winLabel = $('#win-label');
  E.winAmount = $('#win-amount');
  E.hole = $('#hole');
  E.holeCore = $('#hole .core');
  E.cascadeMult = $('#cascade-mult');
  E.ehBanner = $('#eh-banner');
  E.fsBadge = $('#fs-badge');
  E.fsCount = $('#fs-count');
  E.fsTotal = $('#fs-total');
  E.fsIntro = $('#overlay-fs-intro');
  E.fsOutro = $('#overlay-fs-outro');
  E.bigwin = $('#overlay-bigwin');
  E.brokeOverlay = $('#overlay-broke');
  E.infoModal = $('#modal-info');
  E.infoBody = $('#info-body');
  E.controls = $('#controls');
  E.whBadge = $('#wh-badge');
  E.whCount = $('#wh-count');
  E.whTotal = $('#wh-total');
  E.whIntro = $('#overlay-wh-intro');
  E.whOutro = $('#overlay-wh-outro');
  E.autoBtn = $('#btn-autospin');
  E.autoLabel = $('#auto-label');
  E.autospinModal = $('#modal-autospin');

  /* Build the 5 reels. */
  for (let i = 0; i < Engine.REELS; i++) {
    const r = document.createElement('div');
    r.className = 'reel';
    E.reelsRoot.appendChild(r);
    UI.reels.push(new Reel(r, i));
  }

  /* Canvases. */
  FX.init($('#starfield'), $('#fx'));

  measureCells();
  syncHoleToFX();
  window.addEventListener('resize', () => { measureCells(); syncHoleToFX(); });

  /* Shared animation loop: reels + particles + hole tracking. */
  UI.lastTime = performance.now();
  function loop(t) {
    const dt = clamp((t - UI.lastTime) / 1000, 0, 0.05);
    UI.lastTime = t;
    for (const reel of UI.reels) reel.tick(dt);
    FX.tick(dt);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  setInterval(syncHoleToFX, 1500); // cheap drift correction (layout shifts)

  /* Controls. */
  E.spin.addEventListener('click', doSpin);
  E.betMinus.addEventListener('click', () => changeBet(-1));
  E.betPlus.addEventListener('click', () => changeBet(1));
  E.maxBet.addEventListener('click', () => {
    if (UI.busy) return;
    UI.betIndex = BET_STEPS.length - 1;
    updateBetDisplay();
    Audio2.tone(900, 0.08, 'square', 0.05);
  });
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !UI.busy && !document.querySelector('.overlay.open, .modal.open')) {
      e.preventDefault();
      doSpin();
    }
  });

  /* Info modal. */
  buildInfoModal();
  $('#btn-info').addEventListener('click', () => E.infoModal.classList.add('open'));
  $('#info-close').addEventListener('click', () => E.infoModal.classList.remove('open'));
  E.infoModal.addEventListener('click', (e) => {
    if (e.target === E.infoModal) E.infoModal.classList.remove('open');
  });

  /* Auto spin. */
  E.autoBtn.addEventListener('click', () => {
    if (UI.autoSpinActive) {
      stopAutoSpin();
      Audio2.tone(220, 0.12, 'square', 0.05);
      setMsg('AUTO SPIN STOPPED', 'warn');
      return;
    }
    if (UI.busy || UI.inFreeSpins) return;
    E.autospinModal.classList.add('open');
    Audio2.tone(660, 0.08, 'sine', 0.05);
  });
  $$('.auto-opt').forEach((btn) => {
    btn.addEventListener('click', () => {
      const count = parseInt(btn.dataset.spins, 10);
      Audio2.tone(900, 0.1, 'square', 0.05);
      startAutoSpin(count);
    });
  });
  $('#autospin-close').addEventListener('click', () => E.autospinModal.classList.remove('open'));
  $('#autospin-stop').addEventListener('click', () => {
    stopAutoSpin();
    E.autospinModal.classList.remove('open');
    Audio2.tone(220, 0.12, 'square', 0.05);
    setMsg('AUTO SPIN STOPPED', 'warn');
  });
  E.autospinModal.addEventListener('click', (e) => {
    if (e.target === E.autospinModal) E.autospinModal.classList.remove('open');
  });

  /* Sound toggle. */
  const sndBtn = $('#btn-sound');
  sndBtn.addEventListener('click', () => {
    Audio2.enabled = !Audio2.enabled;
    sndBtn.classList.toggle('muted', !Audio2.enabled);
    sndBtn.title = Audio2.enabled ? 'Mute sound' : 'Unmute sound';
    if (Audio2.enabled) {
      Audio2.tone(660, 0.1, 'sine', 0.06);
      Audio2.musicStart();
    } else {
      Audio2.musicStop();
    }
  });

  /* Ambient score starts on the first user gesture (autoplay policies
     require this). One-shot listener, harmless if sound is muted. */
  const startMusicOnce = () => {
    if (Audio2.enabled) Audio2.musicStart();
    document.removeEventListener('pointerdown', startMusicOnce);
    document.removeEventListener('keydown', startMusicOnce);
  };
  document.addEventListener('pointerdown', startMusicOnce, { once: true });
  document.addEventListener('keydown', startMusicOnce, { once: true });

  /* Out-of-credits recharge. */
  $('#btn-recharge').addEventListener('click', () => {
    UI.balance = 1000.00;
    if (UI.source && UI.source.kind === 'local') UI.source.balance = 1000.00;
    updateBalance();
    UI.els.brokeOverlay.classList.remove('open');
    setMsg('1,000.00 CREDITS MATERIALISED FROM HAWKING RADIATION', 'gold');
  });

  /* Outcome source: live Stake RGS when launched with ?rgs_url=…,
     otherwise an offline local mock built on the same Engine. If rgs.js
     isn't present, fall back to a minimal local source so the demo still
     runs. The game never decides outcomes itself. */
  if (typeof RGS !== 'undefined') {
    UI.source = RGS.createOutcomeSource(Engine, UI.balance);
  } else {
    let pending = 0;
    UI.source = {
      kind: 'local', balance: UI.balance,
      async authenticate() { return this.balance; },
      async play(bet) {
        this.balance = Math.round((this.balance - bet) * 100) / 100;
        const r = Engine.resolveRound({ bet });
        pending = r.totalWin;
        return { payoutMultiplier: r.payoutMultiplier, events: r.events, win: r.totalWin };
      },
      async endRound() {
        this.balance = Math.round((this.balance + pending) * 100) / 100;
        pending = 0;
        return this.balance;
      },
    };
  }
  Promise.resolve(UI.source.authenticate())
    .then((b) => { if (typeof b === 'number') { UI.balance = b; updateBalance(); } })
    .catch((e) => console.error('RGS authenticate failed:', e));

  updateBalance();
  updateBetDisplay();
  setMsg('PLACE YOUR BET — FEED THE SINGULARITY');
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initGame);
  } else {
    initGame();
  }
}
