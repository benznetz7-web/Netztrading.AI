import fs from 'fs';
import path from 'path';
import { SYMBOL_SPECS, TF_PROFILES } from '../constants/markets.ts';
import { aggregateWeeklyFromDaily, fmtPrice } from '../engine/indicators.ts';
import { backfillRecentSignalsForSymbol, evaluateSetup } from '../engine/quantEngine.ts';
import type {
  ActiveLock,
  CandleBar,
  HistoryEntry,
  HistoryOutcome,
  QuoteData,
  RiskConfig,
  TimeframeKey,
} from '../types/trading.ts';
import { proxyBiquoteGet } from './biquoteProxyCore.ts';
import { fetchFallbackCandles, fetchFallbackQuotes } from './marketFallbackCore.ts';

const STORE_FILE = path.resolve(process.cwd(), '.nethaga-signal-store.json');
const WATCHLIST_SYMBOLS = ['XAUUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'BTCUSD', 'ETHUSD', 'SOLUSD'];
const WATCHLIST_TFS: TimeframeKey[] = ['M5', 'M15', 'H1'];

const DEFAULT_RISK_CONFIG: RiskConfig = {
  balance: 80,
  riskPercent: 0.5,
  dailyCap: 1.0,
  contractMode: 'STANDARD',
  commission: 0,
};

interface PersistedSignalStore {
  version: number;
  lastScanAt: string | null;
  scannedPairs: number;
  locks: Record<string, ActiveLock>;
  history: HistoryEntry[];
}

const OUTCOME_PRIORITY: Record<string, number> = {
  OPEN: 1,
  TP1: 2,
  TP2: 3,
  BE: 4,
  SL: 5,
  TP3: 6,
  CLOSED: 5,
};

const candleCache = new Map<string, { bars: CandleBar[]; expiresAt: number }>();
let quoteCache: { map: Record<string, QuoteData>; expiresAt: number } = { map: {}, expiresAt: 0 };

let store: PersistedSignalStore = loadPersistedStore();
let isScanning = false;
let scannerStarted = false;
let initialBootScanDone = false;

function loadPersistedStore(): PersistedSignalStore {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          lastScanAt: typeof parsed.lastScanAt === 'string' ? parsed.lastScanAt : null,
          scannedPairs: Number(parsed.scannedPairs) || 0,
          locks: parsed.locks && typeof parsed.locks === 'object' ? parsed.locks : {},
          history: Array.isArray(parsed.history) ? parsed.history.slice(0, 120) : [],
        };
      }
    }
  } catch {
    // ignore corrupted or unreadable file
  }
  return {
    version: 1,
    lastScanAt: null,
    scannedPairs: 0,
    locks: {},
    history: [],
  };
}

function savePersistedStore(): void {
  try {
    const tmp = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
    fs.renameSync(tmp, STORE_FILE);
  } catch {
    // ignore read-only FS
  }
}

function mergeHistoryEntries(incoming: HistoryEntry[]): void {
  if (!incoming.length) return;
  const byId = new Map<string, HistoryEntry>();

  const keyOf = (it: HistoryEntry) =>
    it.id || `${it.asset}:${it.tf}:${it.candleTime || `${it.date}:${it.time}:${it.type}`}`;

  for (const existing of store.history) {
    byId.set(keyOf(existing), existing);
  }

  for (const item of incoming) {
    const k = keyOf(item);
    const prev = byId.get(k);
    if (!prev) {
      byId.set(k, item);
    } else {
      const prevPrio = OUTCOME_PRIORITY[prev.outcome || 'OPEN'] || 0;
      const nextPrio = OUTCOME_PRIORITY[item.outcome || 'OPEN'] || 0;
      if (nextPrio >= prevPrio) {
        byId.set(k, {
          ...prev,
          ...item,
          candleTime: item.candleTime ?? prev.candleTime,
        });
      }
    }
  }

  store.history = Array.from(byId.values())
    .sort((a, b) => (b.candleTime || 0) - (a.candleTime || 0))
    .slice(0, 120);
}

async function fetchServerQuotes(): Promise<Record<string, QuoteData>> {
  const now = Date.now();
  if (quoteCache.expiresAt > now && Object.keys(quoteCache.map).length > 0) {
    return quoteCache.map;
  }

  const out: Record<string, QuoteData> = {};
  try {
    const qs = WATCHLIST_SYMBOLS.map((s) => `symbols=${encodeURIComponent(s)}`).join('&');
    const latestRes = await proxyBiquoteGet(`/api/latest?${qs}`);
    if (latestRes.ok && latestRes.data) {
      const p = latestRes.data as any;
      const entries: Array<[string, any]> = Array.isArray(p)
        ? p.map((x) => [String(x?.symbol || '').toUpperCase().trim(), x])
        : Array.isArray(p?.items)
        ? p.items.map((x: any) => [String(x?.symbol || '').toUpperCase().trim(), x])
        : Object.entries(p || {}).map(([k, v]) => [String(k).toUpperCase().trim(), v]);

      for (const [sym, item] of entries) {
        if (!sym || !SYMBOL_SPECS[sym] || !item) continue;
        const bid = Number(item.bid);
        const ask = Number(item.ask);
        if (!(bid > 0) || !(ask >= bid)) continue;
        const tsIso = String(item.timestamp || new Date().toISOString());
        const tsMs = Date.parse(tsIso) || Date.now();
        out[sym] = {
          symbol: sym,
          provider: 'BIQUOTE',
          source: 'BIQUOTE SERVER',
          bid,
          ask,
          mid: (bid + ask) / 2,
          spread: ask - bid,
          high: Number.isFinite(Number(item.high)) ? Number(item.high) : null,
          low: Number.isFinite(Number(item.low)) ? Number(item.low) : null,
          dayDiffPercent: Number.isFinite(Number(item.dayDiffPercent)) ? Number(item.dayDiffPercent) : null,
          timestamp: tsIso,
          providerTsMs: tsMs,
          localReceiptMs: Date.now(),
          serverQuoteAgeSeconds: Math.max(0, Math.round((Date.now() - tsMs) / 1000)),
          marketState: String(item.marketState || 'open').toLowerCase(),
          staleFlag: false,
          digits: SYMBOL_SPECS[sym].digits,
        };
      }
    }
  } catch {
    // fallback below
  }

  if (Object.keys(out).length < WATCHLIST_SYMBOLS.length) {
    try {
      const fb = await fetchFallbackQuotes();
      for (const [sym, q] of Object.entries(fb)) {
        if (out[sym] || !SYMBOL_SPECS[sym]) continue;
        const tsMs = Date.parse(q.timestamp) || Date.now();
        out[sym] = {
          symbol: sym,
          provider: 'BIQUOTE',
          source: q.source,
          bid: q.bid,
          ask: q.ask,
          mid: q.mid,
          spread: q.spread,
          high: null,
          low: null,
          dayDiffPercent: null,
          timestamp: q.timestamp,
          providerTsMs: tsMs,
          localReceiptMs: Date.now(),
          serverQuoteAgeSeconds: Math.max(0, Math.round((Date.now() - tsMs) / 1000)),
          marketState: q.marketState,
          staleFlag: false,
          digits: SYMBOL_SPECS[sym].digits,
        };
      }
    } catch {
      // keep whatever we fetched
    }
  }

  if (Object.keys(out).length > 0) {
    quoteCache = { map: out, expiresAt: now + 20000 };
  }
  return out;
}

function getCandleTtlMs(tf: TimeframeKey): number {
  if (tf === 'M1') return 25000;
  if (tf === 'M5') return 45000;
  if (tf === 'M15') return 55000;
  if (tf === 'H1') return 120000;
  if (tf === 'H4') return 240000;
  return 360000;
}

async function fetchServerCandles(sym: string, tf: TimeframeKey): Promise<CandleBar[]> {
  if (tf === 'W1') {
    const d1 = await fetchServerCandles(sym, 'D1');
    return aggregateWeeklyFromDaily(d1).closedBars;
  }
  const cacheKey = `${sym}:${tf}`;
  const cached = candleCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && cached.bars.length > 0) {
    return cached.bars;
  }

  const iv = TF_PROFILES[tf]?.biquote || '15m';
  let closedBars: CandleBar[] = [];

  try {
    const res = await proxyBiquoteGet(`/api/${encodeURIComponent(sym)}/ohlc?interval=${encodeURIComponent(iv)}&limit=200`);
    const rawBars = res.ok && Array.isArray((res.data as any)?.bars) ? (res.data as any).bars : [];
    if (rawBars.length >= 20) {
      closedBars = rawBars
        .map((b: any) => ({
          openTime: String(b.openTime || ''),
          timeMs: Date.parse(b.openTime),
          open: Number(b.open),
          high: Number(b.high),
          low: Number(b.low),
          close: Number(b.close),
          isOpen: Boolean(b.isOpen),
        }))
        .filter((b: CandleBar) => !b.isOpen && Number.isFinite(b.timeMs) && [b.open, b.high, b.low, b.close].every(Number.isFinite))
        .sort((a: CandleBar, b: CandleBar) => a.timeMs - b.timeMs);
    }
  } catch {
    // fallback below
  }

  if (closedBars.length < 20) {
    try {
      const fb = await fetchFallbackCandles(sym, tf);
      if (fb.ok && Array.isArray(fb.closedBars)) {
        closedBars = fb.closedBars
          .filter((b) => !b.isOpen && Number.isFinite(b.timeMs))
          .sort((a, b) => a.timeMs - b.timeMs);
      }
    } catch {
      // keep empty
    }
  }

  if (closedBars.length > 0) {
    candleCache.set(cacheKey, { bars: closedBars, expiresAt: Date.now() + getCandleTtlMs(tf) });
  }
  return closedBars;
}

function updateLockAgainstBars(
  lockKey: string,
  lock: ActiveLock,
  closedBars: CandleBar[],
  liveQuote: QuoteData | null
): { lock: ActiveLock | null; updatedEntry?: HistoryEntry } {
  let lk: ActiveLock = { ...lock };
  let outcome: HistoryOutcome = lk.tp2Hit ? 'TP2' : lk.tp1Hit ? 'TP1' : 'OPEN';
  let outcomeText = lk.tp2Hit
    ? `${lk.type} HIT TP2`
    : lk.tp1Hit
    ? `${lk.type} HIT TP1`
    : `${lk.type} ACTIVE (TRACKING)`;
  let exitPrice: number | undefined;
  let closed = false;

  const prof = TF_PROFILES[lk.tf || 'M15'] || TF_PROFILES.M15;
  const tfMs = prof.seconds * 1000;

  for (const bar of closedBars) {
    if (bar.timeMs <= lk.candleTime) continue;
    const barsElapsed = Math.floor((bar.timeMs - lk.candleTime) / Math.max(60000, tfMs));

    if (lk.type === 'BUY') {
      if (!lk.tp1Hit && bar.low <= lk.sl) {
        outcome = 'SL';
        outcomeText = 'BUY HIT SL';
        exitPrice = lk.sl;
        closed = true;
        break;
      }
      if (!lk.tp1Hit && bar.high >= lk.tp1) {
        lk.tp1Hit = true;
        lk.sl = lk.entry;
        outcome = 'TP1';
        outcomeText = 'BUY HIT TP1';
        exitPrice = lk.tp1;
      }
      if (lk.tp1Hit && !lk.tp2Hit && bar.high >= lk.tp2) {
        lk.tp2Hit = true;
        outcome = 'TP2';
        outcomeText = 'BUY HIT TP2';
        exitPrice = lk.tp2;
      }
      if (lk.tp1Hit && bar.high >= lk.tp3) {
        outcome = 'TP3';
        outcomeText = 'BUY HIT TP3';
        exitPrice = lk.tp3;
        closed = true;
        break;
      }
      if (lk.tp1Hit && bar.low <= lk.sl) {
        outcome = 'BE';
        outcomeText = 'BUY HIT TP1 · BE';
        exitPrice = lk.sl;
        closed = true;
        break;
      }
    } else {
      if (!lk.tp1Hit && bar.high >= lk.sl) {
        outcome = 'SL';
        outcomeText = 'SELL HIT SL';
        exitPrice = lk.sl;
        closed = true;
        break;
      }
      if (!lk.tp1Hit && bar.low <= lk.tp1) {
        lk.tp1Hit = true;
        lk.sl = lk.entry;
        outcome = 'TP1';
        outcomeText = 'SELL HIT TP1';
        exitPrice = lk.tp1;
      }
      if (lk.tp1Hit && !lk.tp2Hit && bar.low <= lk.tp2) {
        lk.tp2Hit = true;
        outcome = 'TP2';
        outcomeText = 'SELL HIT TP2';
        exitPrice = lk.tp2;
      }
      if (lk.tp1Hit && bar.low <= lk.tp3) {
        outcome = 'TP3';
        outcomeText = 'SELL HIT TP3';
        exitPrice = lk.tp3;
        closed = true;
        break;
      }
      if (lk.tp1Hit && bar.high >= lk.sl) {
        outcome = 'BE';
        outcomeText = 'SELL HIT TP1 · BE';
        exitPrice = lk.sl;
        closed = true;
        break;
      }
    }

    if (!lk.tp1Hit && barsElapsed >= 16) {
      outcome = 'CLOSED';
      outcomeText = `${lk.type} DROPPED (SETUP EXPIRED)`;
      exitPrice = bar.close;
      closed = true;
      break;
    }
  }

  if (!closed && liveQuote) {
    const px = lk.type === 'BUY' ? liveQuote.bid : liveQuote.ask;
    if (lk.type === 'BUY') {
      if (!lk.tp1Hit && px <= lk.sl) {
        outcome = 'SL';
        outcomeText = 'BUY HIT SL';
        exitPrice = px;
        closed = true;
      } else {
        if (!lk.tp1Hit && px >= lk.tp1) {
          lk.tp1Hit = true;
          lk.sl = lk.entry;
          outcome = 'TP1';
          outcomeText = 'BUY HIT TP1';
          exitPrice = px;
        }
        if (lk.tp1Hit && !lk.tp2Hit && px >= lk.tp2) {
          lk.tp2Hit = true;
          outcome = 'TP2';
          outcomeText = 'BUY HIT TP2';
          exitPrice = px;
        }
        if (lk.tp1Hit && px >= lk.tp3) {
          outcome = 'TP3';
          outcomeText = 'BUY HIT TP3';
          exitPrice = px;
          closed = true;
        } else if (lk.tp1Hit && px <= lk.sl) {
          outcome = 'BE';
          outcomeText = 'BUY HIT TP1 · BE';
          exitPrice = px;
          closed = true;
        }
      }
    } else {
      if (!lk.tp1Hit && px >= lk.sl) {
        outcome = 'SL';
        outcomeText = 'SELL HIT SL';
        exitPrice = px;
        closed = true;
      } else {
        if (!lk.tp1Hit && px <= lk.tp1) {
          lk.tp1Hit = true;
          lk.sl = lk.entry;
          outcome = 'TP1';
          outcomeText = 'SELL HIT TP1';
          exitPrice = px;
        }
        if (lk.tp1Hit && !lk.tp2Hit && px <= lk.tp2) {
          lk.tp2Hit = true;
          outcome = 'TP2';
          outcomeText = 'SELL HIT TP2';
          exitPrice = px;
        }
        if (lk.tp1Hit && px <= lk.tp3) {
          outcome = 'TP3';
          outcomeText = 'SELL HIT TP3';
          exitPrice = px;
          closed = true;
        } else if (lk.tp1Hit && px >= lk.sl) {
          outcome = 'BE';
          outcomeText = 'SELL HIT TP1 · BE';
          exitPrice = px;
          closed = true;
        }
      }
    }
  }

  const tfLabel = (lk.tf || 'M15') as TimeframeKey;
  const id = lk.id || `${lk.asset}:${tfLabel}:${lk.candleTime}`;
  const timeStr = lk.time || new Date(lk.candleTime).toLocaleTimeString('en-US', { hour12: false, timeZone: 'UTC' });
  const dateStr = new Date(lk.candleTime).toISOString().slice(0, 10);

  const updatedEntry: HistoryEntry | undefined =
    outcome !== 'OPEN'
      ? {
          id,
          candleTime: lk.candleTime,
          time: timeStr,
          date: dateStr,
          asset: lk.asset,
          desk: SYMBOL_SPECS[lk.asset]?.desk || 'FOREX',
          tf: tfLabel,
          source: 'BIQUOTE',
          type: lk.type,
          entry: fmtPrice(lk.entry, lk.asset),
          tp1: fmtPrice(lk.tp1, lk.asset),
          sl: fmtPrice(lk.sl, lk.asset),
          status: outcomeText,
          outcome,
          outcomeText,
          exitPrice: Number.isFinite(exitPrice) ? fmtPrice(exitPrice!, lk.asset) : undefined,
        }
      : undefined;

  if (closed) {
    delete store.locks[lockKey];
    return { lock: null, updatedEntry };
  }
  store.locks[lockKey] = lk;
  return { lock: lk, updatedEntry };
}

async function scanSingleSymbolTf(
  sym: string,
  tf: TimeframeKey,
  quotesMap: Record<string, QuoteData>,
  lookbackBars: number
): Promise<void> {
  const spec = SYMBOL_SPECS[sym];
  if (!spec) return;
  const quote = quotesMap[sym] || null;
  if (spec.desk === 'FOREX' && quote?.marketState === 'closed') {
    return;
  }

  const prof = TF_PROFILES[tf];
  const [ltfBars, htfBars, d1Bars, h1Bars] = await Promise.all([
    fetchServerCandles(sym, tf),
    prof.htf === tf ? Promise.resolve(null) : fetchServerCandles(sym, prof.htf),
    tf === 'D1' ? Promise.resolve(null) : fetchServerCandles(sym, 'D1'),
    tf === 'H1' ? Promise.resolve(null) : fetchServerCandles(sym, 'H1'),
  ]);

  if (ltfBars.length < 40) return;

  const mtfBars: Partial<Record<TimeframeKey, CandleBar[] | null>> = {};
  if (h1Bars) mtfBars.H1 = h1Bars;
  if (htfBars) mtfBars[prof.htf] = htfBars;
  if (d1Bars) mtfBars.D1 = d1Bars;
  if (prof.mtfChain.includes('H4') && !mtfBars.H4) {
    mtfBars.H4 = await fetchServerCandles(sym, 'H4');
  }
  if (prof.mtfChain.includes('W1') && d1Bars) {
    mtfBars.W1 = aggregateWeeklyFromDaily(d1Bars).closedBars;
  }

  const lockKey = `BIQUOTE:${sym}:${tf}`;
  const existingLock = store.locks[lockKey];
  if (existingLock) {
    const updated = updateLockAgainstBars(lockKey, existingLock, ltfBars, quote);
    if (updated.updatedEntry) {
      mergeHistoryEntries([updated.updatedEntry]);
    }
  }

  const bf = backfillRecentSignalsForSymbol(sym, tf, ltfBars, htfBars, d1Bars, h1Bars, {
    provider: 'BIQUOTE',
    riskConfig: DEFAULT_RISK_CONFIG,
    brokerSpecsOverride: {},
    liveQuote: quote,
    mtfBars,
    lookbackBars,
  });

  if (bf.historyEntries.length > 0) {
    mergeHistoryEntries(bf.historyEntries);
  }

  if (!store.locks[lockKey] && bf.activeLock) {
    store.locks[lockKey] = bf.activeLock;
  }

  // Also check live current bar evaluation when quote is open
  if (!store.locks[lockKey] && quote) {
    const evalSig = evaluateSetup(sym, tf, ltfBars, null, htfBars, d1Bars, h1Bars, {
      provider: 'BIQUOTE',
      riskConfig: DEFAULT_RISK_CONFIG,
      brokerSpecsOverride: {},
      liveQuote: quote,
      freshness: { available: true, fresh: true, status: 'LIVE', label: 'SERVER LIVE' },
      mtfBars,
    });

    if (
      evalSig.state === 'READY' &&
      (evalSig.type === 'BUY' || evalSig.type === 'SELL') &&
      evalSig.entry !== null &&
      evalSig.tp1 !== null &&
      evalSig.tp2 !== null &&
      evalSig.tp3 !== null &&
      evalSig.sl !== null
    ) {
      const id = `${sym}:${tf}:${evalSig.candleTime}`;
      const timeStr = new Date(evalSig.candleTime).toLocaleTimeString('en-US', { hour12: false, timeZone: 'UTC' });
      const dateStr = new Date(evalSig.candleTime).toISOString().slice(0, 10);
      store.locks[lockKey] = {
        id,
        asset: sym,
        tf,
        provider: 'BIQUOTE',
        type: evalSig.type,
        entryMode: evalSig.entryMode,
        entry: evalSig.entry,
        entryZone: evalSig.entryZone,
        tp1: evalSig.tp1,
        tp2: evalSig.tp2,
        tp3: evalSig.tp3,
        sl: evalSig.sl,
        grossRR: evalSig.grossRR,
        netRR: evalSig.netRR,
        rrText: evalSig.rrText,
        riskCalc: evalSig.riskCalc,
        candleTime: evalSig.candleTime,
        time: timeStr,
        tp1Hit: false,
        tp2Hit: false,
      };
      mergeHistoryEntries([
        {
          id,
          candleTime: evalSig.candleTime,
          time: timeStr,
          date: dateStr,
          asset: sym,
          desk: spec.desk,
          tf,
          source: 'BIQUOTE',
          type: evalSig.type,
          entry: fmtPrice(evalSig.entry, sym),
          tp1: fmtPrice(evalSig.tp1, sym),
          sl: fmtPrice(evalSig.sl, sym),
          status: `${evalSig.entryMode} · ${evalSig.setupScore}%`,
          outcome: 'OPEN',
          outcomeText: `${evalSig.type} ACTIVE (TRACKING)`,
        },
      ]);
    }
  }
}

export async function triggerBackgroundScan(targetSymbol?: string, targetTf?: TimeframeKey): Promise<PersistedSignalStore> {
  if (isScanning) return store;
  isScanning = true;
  try {
    const quotesMap = await fetchServerQuotes();
    const lookback = initialBootScanDone ? 10 : 28;
    let pairsScanned = 0;

    const pairs: Array<[string, TimeframeKey]> = [];
    if (targetSymbol && SYMBOL_SPECS[targetSymbol] && targetTf && TF_PROFILES[targetTf]) {
      pairs.push([targetSymbol, targetTf]);
    }
    for (const sym of WATCHLIST_SYMBOLS) {
      for (const tf of WATCHLIST_TFS) {
        if (!pairs.some(([s, t]) => s === sym && t === tf)) {
          pairs.push([sym, tf]);
        }
      }
    }

    // Polite concurrency of 3 at a time so upstream feeds stay fast & unthrottled
    for (let i = 0; i < pairs.length; i += 3) {
      const chunk = pairs.slice(i, i + 3);
      await Promise.allSettled(
        chunk.map(async ([sym, tf]) => {
          await scanSingleSymbolTf(sym, tf, quotesMap, lookback);
          pairsScanned++;
        })
      );
    }

    initialBootScanDone = true;
    store.lastScanAt = new Date().toISOString();
    store.scannedPairs = pairsScanned;
    savePersistedStore();
  } catch {
    // keep existing store safe
  } finally {
    isScanning = false;
  }
  return store;
}

export function getBackgroundSignalLog(): {
  ok: true;
  lastScanAt: string | null;
  scannedPairs: number;
  locks: Record<string, ActiveLock>;
  history: HistoryEntry[];
} {
  return {
    ok: true,
    lastScanAt: store.lastScanAt,
    scannedPairs: store.scannedPairs,
    locks: store.locks,
    history: store.history,
  };
}

export function startBackgroundScanner(): void {
  if (scannerStarted) return;
  scannerStarted = true;
  setTimeout(() => {
    void triggerBackgroundScan();
  }, 2000);
  setInterval(() => {
    void triggerBackgroundScan();
  }, 60000);
}
