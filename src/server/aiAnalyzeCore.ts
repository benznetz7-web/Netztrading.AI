import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { EconomicNewsSummary } from '../types/trading.ts';
import { getEconomicNewsForSymbol } from './economicCalendarCore.ts';

export interface AiAnalyzeRequestBody {
  symbol: string;
  tf: string;
  lang: 'en' | 'kh';
  quote: {
    bid: number;
    ask: number;
    mid: number;
    spread: number;
  };
  quantSignal: {
    state: string;
    type: string;
    entryMode: string;
    setupScore: number;
    entry: number | null;
    sl: number | null;
    tp1: number | null;
    tp2: number | null;
    tp3: number | null;
    regime: string;
    ema8: number | null;
    ema21: number | null;
    macdHist: number | null;
    rsi14: number | null;
    atr14: number | null;
    structure: string;
    reversalWarning: boolean;
    reversalReason?: string | null;
  };
  keyLevels: {
    r1: number | null;
    r2: number | null;
    s1: number | null;
    s2: number | null;
    pdh: number | null;
    pdl: number | null;
  };
  recentCandles: Array<{
    t: string;
    o: number;
    h: number;
    l: number;
    c: number;
  }>;
  mtfContext?: Array<{
    tf: string;
    bias: string;
    regime?: string;
    structure: string;
    emaTrend?: string;
    rsi14?: number | null;
    r1?: number | null;
    s1?: number | null;
    ictNote?: string;
    strategy?: string;
    exhaustion?: string;
    confidence?: number;
  }>;
  ictContext?: {
    fvg?: string;
    ob?: string;
    breaker?: string;
    htfSummary?: string;
    sidewayBlocked?: boolean;
    exhaustionAlert?: string | null;
    topStrategy?: string;
  };
  deepContext?: {
    ema50?: number | null;
    ema200?: number | null;
    emaStack?: string;
    vortex?: { viPlus: number; viMinus: number; trend: string; cross: string } | null;
    rsi55?: number | null;
    rsiRegime?: string;
    chandelier?: { side: string; stop: number } | null;
    ictChain?: string;
    bsl?: number | null;
    ssl?: number | null;
    swingSequence?: string | null;
    liquiditySweep?: string | null;
    detailTags?: string[];
  } | null;
  candleTime?: number;
}

export interface AiAnalyzeResponsePayload {
  symbol: string;
  tf: string;
  bias: 'BUY' | 'SELL' | 'WAIT';
  confidence: number;
  setupType: string;
  srVerdict: string;
  reversalAlert: string;
  entryPlan: string;
  riskNote: string;
  summary: string;
  analyzedAt: string;
  modelUsed?: string;
}

const VALID_SYMBOL_RE = /^[A-Z0-9]{3,12}$/;
const VALID_TF_SET = new Set(['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1', 'W1']);

// Short TTL in-memory cache (35s) and per-model failure cooldown (3m) so retries never stall on a degraded model
const serverAiCache = new Map<string, { payload: AiAnalyzeResponsePayload; expiresAt: number }>();
const modelCooldownUntil = new Map<string, number>();

function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    }
    throw new Error('AI returned malformed response format. Please retry.');
  }
}

function formatGeminiError(err: unknown): { status: number; message: string; retryableWithFallback: boolean } {
  const rawMsg = err instanceof Error ? err.message : String(err || 'Gemini AI analysis failed');
  const errName = err instanceof Error ? err.name : '';
  let status = 502;
  let message = rawMsg;

  if (errName === 'TimeoutError' || errName === 'AbortError' || rawMsg.toLowerCase().includes('aborted') || rawMsg.toLowerCase().includes('timeout')) {
    return {
      status: 504,
      message: 'AI server busy (timeout). Please tap Retry.',
      retryableWithFallback: true,
    };
  }

  try {
    const start = rawMsg.indexOf('{');
    if (start !== -1) {
      const parsed = JSON.parse(rawMsg.slice(start));
      const code = Number(parsed?.error?.code);
      const apiMsg = String(parsed?.error?.message || '');
      const apiStatus = String(parsed?.error?.status || '');
      if (code === 429 || apiStatus === 'RESOURCE_EXHAUSTED') {
        return {
          status: 429,
          message: 'AI rate/daily quota reached. Please wait a bit before retrying.',
          retryableWithFallback: true,
        };
      }
      if (code === 404 || apiStatus === 'NOT_FOUND') {
        return {
          status: 502,
          message: apiMsg || 'Configured AI model unavailable.',
          retryableWithFallback: true,
        };
      }
      if (code === 400 || apiStatus === 'INVALID_ARGUMENT') {
        return {
          status: 400,
          message: apiMsg || 'Invalid AI request configuration.',
          retryableWithFallback: true,
        };
      }
      if (apiMsg) {
        message = apiMsg.split('\n')[0].slice(0, 180);
      }
      if (Number.isInteger(code) && code >= 400 && code < 600) {
        status = code;
      }
    }
  } catch {
    // keep rawMsg
  }

  if (rawMsg.includes('429') || rawMsg.toLowerCase().includes('quota')) {
    return {
      status: 429,
      message: 'AI rate/daily quota reached. Please wait a bit before retrying.',
      retryableWithFallback: true,
    };
  }
  if (rawMsg.toLowerCase().includes('api key')) {
    return {
      status: 503,
      message: 'GEMINI_API_KEY is missing or invalid.',
      retryableWithFallback: false,
    };
  }
  return {
    status,
    message: message.slice(0, 220),
    retryableWithFallback:
      status === 503 ||
      status === 500 ||
      status === 504 ||
      rawMsg.includes('404') ||
      rawMsg.includes('NOT_FOUND') ||
      rawMsg.includes('503') ||
      rawMsg.includes('UNAVAILABLE') ||
      rawMsg.includes('500') ||
      rawMsg.includes('504'),
  };
}

export function resolveGeminiApiKey(): string | null {
  let raw =
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.VITE_GEMINI_API_KEY ||
    process.env.NEXT_PUBLIC_GEMINI_API_KEY ||
    process.env.API_KEY ||
    '';

  if (!raw) {
    for (const [k, v] of Object.entries(process.env)) {
      if (v && /^(VITE_|NEXT_PUBLIC_)?(GEMINI|GOOGLE_GENERATIVE_AI|GOOGLE_API).*KEY$/i.test(k.trim())) {
        raw = v;
        break;
      }
    }
  }

  const cleaned = raw.trim().replace(/^["']|["']$/g, '');
  return cleaned.length > 10 ? cleaned : null;
}

function resolveGroqApiKey(): string | null {
  const raw = process.env.GROQ_API_KEY || '';
  const cleaned = raw.trim().replace(/^["']|["']$/g, '');
  return cleaned.length > 10 ? cleaned : null;
}

function resolveOpenRouterApiKey(): string | null {
  const raw = process.env.OPENROUTER_API_KEY || '';
  const cleaned = raw.trim().replace(/^["']|["']$/g, '');
  return cleaned.length > 10 ? cleaned : null;
}

function normalizeAiPayload(
  symbol: string,
  tf: string,
  parsed: Record<string, unknown>,
  modelUsed: string
): AiAnalyzeResponsePayload {
  const rawBias = String(parsed.bias || 'WAIT').toUpperCase().trim();
  const bias: 'BUY' | 'SELL' | 'WAIT' = rawBias === 'BUY' || rawBias === 'SELL' ? rawBias : 'WAIT';
  const confidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 50)));
  return {
    symbol,
    tf,
    bias,
    confidence,
    setupType: String(parsed.setupType || 'Market Scan'),
    srVerdict: String(parsed.srVerdict || '—'),
    reversalAlert: String(parsed.reversalAlert || 'None'),
    entryPlan: String(parsed.entryPlan || '—'),
    riskNote: String(parsed.riskNote || '—'),
    summary: String(parsed.summary || '—'),
    analyzedAt: new Date().toISOString(),
    modelUsed,
  };
}

function getSymbolDigits(symbol: string): number {
  if (symbol.includes('JPY')) return 3;
  if (symbol === 'XRPUSD') return 4;
  if (['EURUSD', 'GBPUSD', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD'].includes(symbol)) return 5;
  return 2;
}

function fmtLvl(val: number | null | undefined, digits: number): string {
  return typeof val === 'number' && Number.isFinite(val) ? val.toFixed(digits) : '—';
}

function parseLabeledNum(text: string, labelRe: RegExp): number | null {
  const m = text.match(labelRe);
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function enforceAiChartConsistency(
  payload: AiAnalyzeResponsePayload,
  body: Partial<AiAnalyzeRequestBody>,
  liveNews?: EconomicNewsSummary | null
): AiAnalyzeResponsePayload {
  const sym = payload.symbol;
  const digits = getSymbolDigits(sym);
  const sig = body.quantSignal;
  const lvl = body.keyLevels;
  const q = body.quote;
  const lang = body.lang === 'kh' ? 'kh' : 'en';
  const mtf = Array.isArray(body.mtfContext) ? body.mtfContext : [];

  const r1 = typeof lvl?.r1 === 'number' && Number.isFinite(lvl.r1) ? lvl.r1 : null;
  const s1 = typeof lvl?.s1 === 'number' && Number.isFinite(lvl.s1) ? lvl.s1 : null;
  const r1Str = fmtLvl(r1, digits);
  const s1Str = fmtLvl(s1, digits);

  // Build exact MTF summary tag if any higher timeframes are present
  const mtfTag = mtf.length
    ? mtf
        .slice(0, 4)
        .map((m) => `${m.tf}:${m.bias === 'BULLISH' ? 'BULL' : m.bias === 'BEARISH' ? 'BEAR' : 'FLAT'}`)
        .join(' · ')
    : '';

  // Enforce WAIT during hard sideways chop OR overextended top/bottom exhaustion when signal is not READY
  let bias = payload.bias;
  const exAlert = String(body.ictContext?.exhaustionAlert || '').trim();
  if (body.ictContext?.sidewayBlocked && sig?.state === 'WAIT' && bias !== 'WAIT') {
    bias = 'WAIT';
  }
  if (exAlert && sig?.state !== 'READY') {
    if (/overextended\s+rally/i.test(exAlert) && bias === 'BUY') bias = 'WAIT';
    if (/overextended\s+drop/i.test(exAlert) && bias === 'SELL') bias = 'WAIT';
  }

  // Extract SL/TP numbers mentioned by AI in entryPlan to verify direction geometry & chart alignment
  const aiSl = parseLabeledNum(payload.entryPlan, /\bSL[:\s]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)/i);
  const aiTp1 = parseLabeledNum(payload.entryPlan, /\bTP1?[:\s]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)/i);
  const refEntry =
    typeof sig?.entry === 'number' && Number.isFinite(sig.entry)
      ? sig.entry
      : typeof q?.mid === 'number' && Number.isFinite(q.mid)
      ? q.mid
      : null;

  const entryPlanMatchesOppositeWord =
    (bias === 'BUY' && /\bSELL\b/i.test(payload.entryPlan) && !/\bBUY\b/i.test(payload.entryPlan)) ||
    (bias === 'SELL' && /\bBUY\b/i.test(payload.entryPlan) && !/\bSELL\b/i.test(payload.entryPlan));

  const buyGeometryBroken =
    bias === 'BUY' &&
    refEntry !== null &&
    ((aiSl !== null && aiSl >= refEntry) || (aiTp1 !== null && aiTp1 <= refEntry));
  const sellGeometryBroken =
    bias === 'SELL' &&
    refEntry !== null &&
    ((aiSl !== null && aiSl <= refEntry) || (aiTp1 !== null && aiTp1 >= refEntry));

  let entryPlan = payload.entryPlan;
  if (
    sig?.state === 'READY' &&
    (sig.type === 'BUY' || sig.type === 'SELL') &&
    sig.entry !== null &&
    sig.sl !== null &&
    sig.tp1 !== null
  ) {
    if (bias === sig.type) {
      // Snap to chart's exact verified Entry / SL / TP1 / TP2 whenever AI omits or drifts from chart levels
      const tol = Math.max(Math.abs(sig.entry - sig.sl) * 0.35, sig.entry * 0.0005);
      const slDrifted = aiSl === null || Math.abs(aiSl - sig.sl) > tol;
      const tp1Drifted = aiTp1 === null || Math.abs(aiTp1 - sig.tp1) > tol;
      if (entryPlanMatchesOppositeWord || buyGeometryBroken || sellGeometryBroken || slDrifted || tp1Drifted) {
        entryPlan = `${sig.type} ${fmtLvl(sig.entry, digits)}, SL ${fmtLvl(sig.sl, digits)}, TP1 ${fmtLvl(sig.tp1, digits)}, TP2 ${fmtLvl(sig.tp2, digits)}`;
      }
    } else if (buyGeometryBroken || sellGeometryBroken || entryPlanMatchesOppositeWord) {
      bias = 'WAIT';
    }
  } else if (buyGeometryBroken || sellGeometryBroken || entryPlanMatchesOppositeWord) {
    bias = 'WAIT';
  }

  if (bias === 'WAIT') {
    const looksLikeDirectOrder =
      /\b(Buy|Sell)\s+(now|near|at)\b/i.test(entryPlan) || buyGeometryBroken || sellGeometryBroken;
    if (looksLikeDirectOrder || !entryPlan || entryPlan === '—') {
      entryPlan =
        lang === 'kh'
          ? `រង់ចាំបំបែក > R1 (${r1Str}) ទើប BUY ឬធ្លាក់ < S1 (${s1Str}) ទើប SELL`
          : `Wait break > R1 (${r1Str}) for BUY or < S1 (${s1Str}) for SELL`;
    }
  }

  // Ensure reversalAlert surfaces post-rally exhaustion or active S/R reversal warning
  let reversalAlert = payload.reversalAlert;
  const noRevDeclared = ['none', 'គ្មាន', 'n/a', 'no', '—', ''].includes(reversalAlert.trim().toLowerCase());
  if (noRevDeclared) {
    if (sig?.reversalWarning && sig.reversalReason) {
      reversalAlert = sig.reversalReason;
    } else if (exAlert) {
      reversalAlert =
        lang === 'kh'
          ? `ប្រយ័ត្នការត្រឡប់ខ្លួន: ${exAlert}`
          : `Reversal Risk: ${exAlert}`;
    }
  }

  // Ensure srVerdict never drops or hallucinates R1/S1 away from real chart levels
  let srVerdict = payload.srVerdict;
  if (r1 !== null && s1 !== null) {
    const mentionsR1 = srVerdict.includes(r1Str.slice(0, Math.max(4, r1Str.length - 1)));
    const mentionsS1 = srVerdict.includes(s1Str.slice(0, Math.max(4, s1Str.length - 1)));
    if (!mentionsR1 || !mentionsS1) {
      srVerdict = mtfTag ? `R1 ${r1Str} · S1 ${s1Str} | ${mtfTag}` : `R1 ${r1Str} · S1 ${s1Str}`;
    } else if (mtfTag && !srVerdict.includes(':')) {
      srVerdict = `${srVerdict} | ${mtfTag}`;
    }
  }

  let riskNote = payload.riskNote;
  const nextHigh = liveNews?.nextHighEvent;
  if (nextHigh && nextHigh.minutesUntil >= -20 && nextHigh.minutesUntil <= 18 * 60) {
    const alreadyMentionsNews = /nfp|news|fomc|cpi|ppi|powell|ព័ត៌មាន|ict|utc|unemp/i.test(
      `${riskNote} ${payload.summary} ${reversalAlert}`
    );
    if (!alreadyMentionsNews) {
      const evLabel = nextHigh.shortTag || nextHigh.title;
      const newsLine =
        lang === 'kh'
          ? `📰 ព័ត៌មាន ${nextHigh.country} ${evLabel}: ${nextHigh.timeIct} (${nextHigh.countdownLabel})`
          : `📰 ${nextHigh.country} ${evLabel}: ${nextHigh.timeIct} (${nextHigh.countdownLabel})`;
      riskNote = riskNote && riskNote !== '—' ? `${riskNote} · ${newsLine}` : newsLine;
    }
  }

  return {
    ...payload,
    bias,
    srVerdict,
    reversalAlert,
    entryPlan,
    riskNote,
  };
}

async function analyzeWithOpenAiCompatibleEndpoint(opts: {
  url: string;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
  timeoutMs: number;
  symbol: string;
  tf: string;
  modelLabel: string;
}): Promise<{ ok: true; data: AiAnalyzeResponsePayload } | { ok: false; status: number }> {
  try {
    const res = await fetch(opts.url, {
      method: 'POST',
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        ...(opts.headers || {}),
      },
      body: JSON.stringify(opts.body),
    });
    if (!res.ok) {
      return { ok: false, status: res.status };
    }
    const raw = await res.text();
    const data = JSON.parse(raw);
    const content = String(data?.choices?.[0]?.message?.content || data?.content || '');
    if (!content.trim()) {
      return { ok: false, status: 502 };
    }
    const parsed = extractJsonObject(content);
    return {
      ok: true,
      data: normalizeAiPayload(opts.symbol, opts.tf, parsed, opts.modelLabel),
    };
  } catch {
    return { ok: false, status: 504 };
  }
}

export async function analyzeMarketWithGemini(
  rawBody: unknown
): Promise<{ ok: true; status: number; data: AiAnalyzeResponsePayload } | { ok: false; status: number; error: string }> {
  const apiKey = resolveGeminiApiKey();
  const groqKey = resolveGroqApiKey();
  const openRouterKey = resolveOpenRouterApiKey();

  const body = rawBody as Partial<AiAnalyzeRequestBody> | null;
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Invalid JSON body.' };
  }

  const symbol = String(body.symbol || '').toUpperCase().trim();
  const tf = String(body.tf || '').toUpperCase().trim();
  const lang: 'en' | 'kh' = body.lang === 'kh' ? 'kh' : 'en';

  if (!VALID_SYMBOL_RE.test(symbol) || !VALID_TF_SET.has(tf)) {
    return { ok: false, status: 400, error: 'Invalid symbol or timeframe.' };
  }

  if (
    !body.quote ||
    !Number.isFinite(Number(body.quote.mid)) ||
    !Array.isArray(body.recentCandles) ||
    body.recentCandles.length < 5
  ) {
    return { ok: false, status: 400, error: 'Insufficient live quote or candle context for AI analysis.' };
  }

  const candles = body.recentCandles.slice(-14).map((c) => [
    String(c.t || '').slice(11, 16) || String(c.t || '').slice(0, 16),
    Number(c.o),
    Number(c.h),
    Number(c.l),
    Number(c.c),
  ]);
  const latestCandleTag = candles[candles.length - 1]?.[0] || '';
  const sigTag = `${body.quantSignal?.state || ''}:${body.quantSignal?.type || ''}:${body.quantSignal?.entry ?? ''}:${body.quantSignal?.sl ?? ''}`;
  const cacheKey = `${symbol}:${tf}:${lang}:${latestCandleTag}:${sigTag}`;
  const cached = serverAiCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, status: 200, data: cached.payload };
  }

  const liveNews = await getEconomicNewsForSymbol(symbol).catch(() => null);
  const newsContext = liveNews
    ? {
        imminentHighNews: liveNews.imminentHighNews,
        imminentWarning: liveNews.imminentWarning,
        nextHigh: liveNews.nextHighEvent
          ? {
              tag: liveNews.nextHighEvent.shortTag || null,
              title: liveNews.nextHighEvent.title,
              ccy: liveNews.nextHighEvent.country,
              impact: liveNews.nextHighEvent.impact,
              timeUtc: liveNews.nextHighEvent.timeUtc,
              timeIct: liveNews.nextHighEvent.timeIct,
              countdown: liveNews.nextHighEvent.countdownLabel,
              forecast: liveNews.nextHighEvent.forecast || null,
              previous: liveNews.nextHighEvent.previous || null,
            }
          : null,
        upcoming: liveNews.events.slice(0, 4).map((e) => ({
          tag: e.shortTag || null,
          title: e.title,
          ccy: e.country,
          impact: e.impact,
          timeIct: e.timeIct,
          countdown: e.countdownLabel,
        })),
      }
    : null;

  const langInstruction =
    lang === 'kh'
      ? 'Write srVerdict, reversalAlert, entryPlan, riskNote, summary in concise Khmer (ភាសាខ្មែរ) under 24 words each using ONLY exact numbers & news times from Snapshot.'
      : 'Write srVerdict, reversalAlert, entryPlan, riskNote, summary in crisp English under 24 words each using ONLY exact numbers & news times from Snapshot.';

  const coreAnalystRules =
    `Institutional Forex/Gold/Crypto Top-Down Multi-Timeframe (MTF) Strategy + S/R + ICT + Macro News analyst. ` +
    `1) Lead with the STRONGEST strategy across mtfContext (check mtf[*].strategy, mtf[*].exhaustion, mtf[*].confidence: M1->M5/M15, M5->M15/H1, M15->H1/H4/D1/W1) + ictContext.topStrategy + deep (emaStack EMA 21/50/200, Vortex VI+/VI-, RSI14 vs RSI55, Chandelier Exit CE stop, HH/HL/LH/LL swingSequence, FVG+OB Demand/Supply mitigation, BSL/SSL Liquidity Sweep). ` +
    `2) PREDICT FUTURE REVERSAL: Check rsi14 vs rsi55, ema21/50/200 stretch, upper/lower rejection wicks in ohlc14 vs EXACT lvl (R1/R2/S1/S2/PDH/PDL/BSL/SSL), liquiditySweep, and ictContext.exhaustionAlert. If BUY already rallied high into R1/R2/BSL or RSI>=68 (overbought), warn in reversalAlert & summary that a reversal pullback is likely — NEVER chase BUY at the top. Never mistake q.mid for R1 or S1. ` +
    `3) ECONOMIC NEWS & NFP AWARENESS: Always check Snapshot.news (NFP / Non-Farm Employment Change, Unemployment, CPI, FOMC, Powell, USD/Gold catalysts). Include exact news time (timeIct / timeUtc & countdown) in riskNote or summary; if imminentHighNews=true (<=90m), strongly warn about Gold/USD spread spikes and news whipsaws. ` +
    `4) SYNC WITH LIVE CHART: When sig.state="READY", align bias & entryPlan with sig.type, sig.entry, sig.sl, sig.tp1, sig.tp2 unless reversal risk is imminent. When sidewayBlocked=true or sig.state="WAIT", use bias="WAIT" with conditional > R1 / < S1 triggers. ` +
    `5) STRICT GEOMETRY: BUY must have SL < Entry < TP1/TP2; SELL must have SL > Entry > TP1/TP2. ${langInstruction}`;

  const promptPayload = {
    s: symbol,
    tf,
    q: body.quote,
    lvl: body.keyLevels,
    sig: body.quantSignal,
    mtf: body.mtfContext || [],
    ict: body.ictContext || null,
    deep: body.deepContext || null,
    news: newsContext,
    ohlc14: candles,
  };
  const snapshotMessage = `Snapshot ${symbol} ${tf}:\n${JSON.stringify(promptPayload)}`;

  const allGeminiModels = Array.from(
    new Set([process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'])
  );
  const nowMs = Date.now();
  const activeGeminiModels = allGeminiModels.filter((m) => (modelCooldownUntil.get(m) || 0) <= nowMs);

  let lastErr: { status: number; message: string } = { status: 503, message: 'All AI engines busy.' };
  const attemptNotes: string[] = [];
  const startedAt = Date.now();

  if (apiKey && activeGeminiModels.length > 0) {
    const aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 15000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    for (const modelName of activeGeminiModels) {
      if (Date.now() - startedAt > 18000) break;
      const t0 = Date.now();
      try {
        const config: Record<string, unknown> = {
          abortSignal: AbortSignal.timeout(10500),
          systemInstruction: coreAnalystRules,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              bias: { type: Type.STRING, description: 'BUY, SELL, or WAIT.' },
              confidence: { type: Type.INTEGER, description: '0 to 100.' },
              setupType: { type: Type.STRING, description: '2-4 word setup name.' },
              srVerdict: { type: Type.STRING, description: 'Exact R1/S1 + MTF bias.' },
              reversalAlert: { type: Type.STRING, description: 'Reversal at R1/R2/S1/S2 or None.' },
              entryPlan: { type: Type.STRING, description: 'Exact directional entry, SL, TP1.' },
              riskNote: { type: Type.STRING, description: 'Invalidation price.' },
              summary: { type: Type.STRING, description: 'Top-down MTF + future outlook.' },
            },
            required: ['bias', 'confidence', 'setupType', 'srVerdict', 'reversalAlert', 'entryPlan', 'riskNote', 'summary'],
          },
        };

        if (modelName === 'gemini-4-hydrogen') {
          config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
        }

        const response = await aiClient.models.generateContent({
          model: modelName,
          contents: snapshotMessage,
          config: config as any,
        });

        const parsed = extractJsonObject(response.text ?? '{}');
        const payload = enforceAiChartConsistency(normalizeAiPayload(symbol, tf, parsed, modelName), body, liveNews);

        serverAiCache.set(cacheKey, { payload, expiresAt: Date.now() + 120000 });
        if (serverAiCache.size > 60) {
          const oldestKey = serverAiCache.keys().next().value;
          if (oldestKey) serverAiCache.delete(oldestKey);
        }

        return { ok: true, status: 200, data: payload };
      } catch (err) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        const formatted = formatGeminiError(err);
        lastErr = { status: formatted.status, message: formatted.message };
        attemptNotes.push(`${modelName}:${formatted.status}(${elapsed}s)`);
        if (formatted.retryableWithFallback) {
          modelCooldownUntil.set(modelName, Date.now() + (formatted.status === 429 ? 65000 : 120000));
          continue;
        }
      }
    }
  } else if (apiKey) {
    attemptNotes.push('gemini:cooldown');
  }

  // Fallback 1: Groq (optional fast key)
  if (groqKey && (modelCooldownUntil.get('groq') || 0) <= Date.now() && Date.now() - startedAt < 21000) {
    const t0 = Date.now();
    const groqModel = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
    const groqRes = await analyzeWithOpenAiCompatibleEndpoint({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      headers: { Authorization: `Bearer ${groqKey}` },
      timeoutMs: 7500,
      symbol,
      tf,
      modelLabel: `groq:${groqModel}`,
      body: {
        model: groqModel,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              `${coreAnalystRules} ` +
              `Return ONLY a valid JSON object with keys: bias ("BUY"|"SELL"|"WAIT"), confidence (integer 0..100), setupType, srVerdict, reversalAlert, entryPlan, riskNote, summary.`,
          },
          { role: 'user', content: snapshotMessage },
        ],
      },
    });
    if (groqRes.ok) {
      const cleanData = enforceAiChartConsistency(groqRes.data, body, liveNews);
      serverAiCache.set(cacheKey, { payload: cleanData, expiresAt: Date.now() + 120000 });
      return { ok: true, status: 200, data: cleanData };
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    attemptNotes.push(`groq:${groqRes.status}(${elapsed}s)`);
    modelCooldownUntil.set('groq', Date.now() + 60000);
  }

  // Fallback 2: OpenRouter free-tier models (optional free key)
  if (openRouterKey && (modelCooldownUntil.get('openrouter') || 0) <= Date.now() && Date.now() - startedAt < 21000) {
    const t0 = Date.now();
    const orModel = process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free';
    const orRes = await analyzeWithOpenAiCompatibleEndpoint({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      headers: {
        Authorization: `Bearer ${openRouterKey}`,
        'X-Title': 'NETHAGA PRO',
      },
      timeoutMs: 8500,
      symbol,
      tf,
      modelLabel: `openrouter:${orModel.split('/').pop() || 'free'}`,
      body: {
        model: orModel,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              `${coreAnalystRules} ` +
              `Return ONLY a valid JSON object with keys: bias ("BUY"|"SELL"|"WAIT"), confidence (integer 0..100), setupType, srVerdict, reversalAlert, entryPlan, riskNote, summary.`,
          },
          { role: 'user', content: snapshotMessage },
        ],
      },
    });
    if (orRes.ok) {
      const cleanData = enforceAiChartConsistency(orRes.data, body, liveNews);
      serverAiCache.set(cacheKey, { payload: cleanData, expiresAt: Date.now() + 120000 });
      return { ok: true, status: 200, data: cleanData };
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    attemptNotes.push(`openrouter:${orRes.status}(${elapsed}s)`);
    modelCooldownUntil.set('openrouter', Date.now() + 60000);
  }

  // Fallback 3 & 4: Parallel race between free keyless OVHcloud & Pollinations so fastest free AI responds in ~1-4s
  const keylessRacers: Array<Promise<{ ok: true; data: AiAnalyzeResponsePayload }>> = [];
  const ovhAllowed = (modelCooldownUntil.get('ovh-llama') || 0) <= Date.now();
  const pollAllowed = (modelCooldownUntil.get('pollinations') || 0) <= Date.now();

  if (ovhAllowed && Date.now() - startedAt < 22000) {
    const t0 = Date.now();
    keylessRacers.push(
      analyzeWithOpenAiCompatibleEndpoint({
        url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
        timeoutMs: 6500,
        symbol,
        tf,
        modelLabel: 'ovh:Llama-3.3-70B',
        body: {
          model: 'Meta-Llama-3_3-70B-Instruct',
          temperature: 0.2,
          max_tokens: 480,
          messages: [
            {
              role: 'system',
              content:
                `${coreAnalystRules} ` +
                `Return ONLY a valid JSON object with keys: bias ("BUY"|"SELL"|"WAIT"), confidence (integer 0..100), setupType, srVerdict, reversalAlert, entryPlan, riskNote, summary.`,
            },
            { role: 'user', content: snapshotMessage },
          ],
        },
      }).then((res) => {
        if (!res.ok) {
          const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
          attemptNotes.push(`ovh:${res.status}(${elapsed}s)`);
          modelCooldownUntil.set('ovh-llama', Date.now() + (res.status === 429 ? 65000 : 45000));
          throw new Error(`ovh:${res.status}`);
        }
        return res;
      })
    );
  }

  if (pollAllowed && Date.now() - startedAt < 22000) {
    const t0 = Date.now();
    keylessRacers.push(
      analyzeWithOpenAiCompatibleEndpoint({
        url: 'https://text.pollinations.ai/openai',
        timeoutMs: 9500,
        symbol,
        tf,
        modelLabel: 'pollinations:gpt-oss-20b',
        body: {
          model: 'openai',
          jsonMode: true,
          private: true,
          messages: [
            {
              role: 'system',
              content:
                `Institutional Top-Down MTF Strategy + S/R + ICT + News analyst. Use mtfContext[*].strategy/exhaustion, deep (emaStack EMA 21/50/200, Vortex VI+/VI-, RSI14/55, Chandelier Exit, HH/HL/LH/LL swingSequence, FVG+OB Demand/Supply, BSL/SSL Sweep), news (NFP/USD/Gold upcoming time & risk), and exact lvl (R1/R2/S1/S2). ` +
                `Never confuse q.mid for R1/S1. Warn in reversalAlert if BUY rallied high into R1/BSL or RSI>=68, and note imminent NFP/High USD news in riskNote. If sidewayBlocked=true or sig.state="WAIT", use bias="WAIT". ` +
                `STRICT GEOMETRY: BUY must have SL < Entry < TP1; SELL must have SL > Entry > TP1. ` +
                `Return ONLY a valid JSON object with keys: bias ("BUY"|"SELL"|"WAIT"), confidence (integer 0..100), setupType, srVerdict, reversalAlert, entryPlan, riskNote, summary. Crisp English under 18 words per field.`,
            },
            { role: 'user', content: snapshotMessage },
          ],
        },
      }).then((res) => {
        if (!res.ok) {
          const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
          attemptNotes.push(`pollinations:${res.status}(${elapsed}s)`);
          modelCooldownUntil.set('pollinations', Date.now() + 25000);
          throw new Error(`pollinations:${res.status}`);
        }
        return res;
      })
    );
  }

  if (keylessRacers.length > 0) {
    try {
      const winner = await Promise.any(keylessRacers);
      const cleanData = enforceAiChartConsistency(winner.data, body, liveNews);
      serverAiCache.set(cacheKey, { payload: cleanData, expiresAt: Date.now() + 120000 });
      return { ok: true, status: 200, data: cleanData };
    } catch {
      // Both failed; fall through to final error return
    }
  }

  return {
    ok: false,
    status: lastErr.status,
    error: attemptNotes.length ? `${lastErr.message} [${attemptNotes.join(', ')}]` : lastErr.message,
  };
}
