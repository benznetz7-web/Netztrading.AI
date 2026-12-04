import type { EconomicNewsEvent, EconomicNewsSummary } from '../types/trading.ts';

interface RawFfEvent {
  title?: string;
  country?: string;
  date?: string;
  impact?: string;
  forecast?: string;
  previous?: string;
}

const FF_THIS_WEEK_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const FF_NEXT_WEEK_URL = 'https://nfs.faireconomy.media/ff_calendar_nextweek.json';

let rawCache: { events: RawFfEvent[]; expiresAt: number } = { events: [], expiresAt: 0 };

function getRelevantCountriesForSymbol(symbol: string): Set<string> {
  const s = symbol.toUpperCase().trim();
  const out = new Set<string>(['USD']);
  if (s.startsWith('EUR') || s.endsWith('EUR')) out.add('EUR');
  if (s.startsWith('GBP') || s.endsWith('GBP')) out.add('GBP');
  if (s.startsWith('JPY') || s.endsWith('JPY')) out.add('JPY');
  if (s.startsWith('AUD') || s.endsWith('AUD')) out.add('AUD');
  if (s.startsWith('CAD') || s.endsWith('CAD')) out.add('CAD');
  if (s.startsWith('CHF') || s.endsWith('CHF')) out.add('CHF');
  if (s.startsWith('NZD') || s.endsWith('NZD')) out.add('NZD');
  return out;
}

function getShortTag(title: string): string | undefined {
  if (/non-farm\s+employment\s+change|nonfarm\s+payroll/i.test(title)) return 'NFP';
  if (/adp\s+non-farm/i.test(title)) return 'ADP NFP';
  if (/fomc|federal\s+funds\s+rate/i.test(title)) return 'FOMC';
  if (/powell/i.test(title)) return 'POWELL';
  if (/\bcpi\b/i.test(title)) return 'CPI';
  if (/\bppi\b/i.test(title)) return 'PPI';
  if (/\bpce\b/i.test(title)) return 'PCE';
  if (/unemployment\s+rate/i.test(title)) return 'UNEMP';
  if (/average\s+hourly\s+earnings/i.test(title)) return 'WAGES';
  if (/unemployment\s+claims/i.test(title)) return 'CLAIMS';
  if (/retail\s+sales/i.test(title)) return 'RETAIL';
  if (/\bgdp\b/i.test(title)) return 'GDP';
  if (/\bism\b/i.test(title)) return 'ISM';
  return undefined;
}

function formatCountdown(minutesUntil: number): string {
  if (minutesUntil < 0) {
    const ago = Math.abs(minutesUntil);
    if (ago < 60) return `${ago}m ago`;
    const h = Math.floor(ago / 60);
    const m = ago % 60;
    return m > 0 ? `${h}h ${m}m ago` : `${h}h ago`;
  }
  if (minutesUntil === 0) return 'NOW';
  if (minutesUntil < 60) return `in ${minutesUntil}m`;
  const h = Math.floor(minutesUntil / 60);
  const m = minutesUntil % 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return rh > 0 ? `in ${d}d ${rh}h` : `in ${d}d`;
  }
  return m > 0 ? `in ${h}h ${m}m` : `in ${h}h`;
}

function formatTimeZones(timeMs: number): { timeUtc: string; timeIct: string } {
  const dtUtc = new Date(timeMs);
  const utcDay = dtUtc.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const utcHm = dtUtc.toISOString().slice(11, 16);
  const dtIct = new Date(timeMs + 7 * 3600 * 1000);
  const ictDay = dtIct.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const ictHm = dtIct.toISOString().slice(11, 16);
  return {
    timeUtc: `${utcDay} ${utcHm} UTC`,
    timeIct: `${ictDay} ${ictHm} ICT`,
  };
}

async function fetchWeeklyCalendarFeed(): Promise<RawFfEvent[]> {
  const now = Date.now();
  if (rawCache.expiresAt > now && rawCache.events.length > 0) {
    return rawCache.events;
  }

  const headers = {
    Accept: 'application/json',
    'User-Agent': 'NETHAGA-PRO/7.1',
  };

  const results = await Promise.allSettled([
    fetch(FF_THIS_WEEK_URL, { headers, signal: AbortSignal.timeout(7000) }).then((r) => (r.ok ? r.json() : [])),
    fetch(FF_NEXT_WEEK_URL, { headers, signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : [])),
  ]);

  const combined: RawFfEvent[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      combined.push(...r.value);
    }
  }

  if (combined.length > 0) {
    rawCache = {
      events: combined,
      expiresAt: now + 10 * 60 * 1000, // 10m cache
    };
    return combined;
  }

  return rawCache.events;
}

export async function getEconomicNewsForSymbol(symbol: string): Promise<EconomicNewsSummary> {
  const cleanSym = String(symbol || 'XAUUSD').toUpperCase().trim() || 'XAUUSD';
  const countries = getRelevantCountriesForSymbol(cleanSym);
  const rawList = await fetchWeeklyCalendarFeed().catch(() => [] as RawFfEvent[]);
  const now = Date.now();

  const parsed: EconomicNewsEvent[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    const title = String(item?.title || '').trim();
    const country = String(item?.country || '').toUpperCase().trim();
    const dateIso = String(item?.date || '').trim();
    const rawImpact = String(item?.impact || '').trim();
    if (!title || !country || !dateIso) continue;
    if (!countries.has(country)) continue;

    const impact: 'High' | 'Medium' | 'Low' =
      rawImpact === 'High' ? 'High' : rawImpact === 'Medium' ? 'Medium' : 'Low';
    if (impact === 'Low') continue;

    const timeMs = Date.parse(dateIso);
    if (!Number.isFinite(timeMs)) continue;

    const minutesUntil = Math.round((timeMs - now) / 60000);
    // Keep events from 90m ago up to 72h ahead
    if (minutesUntil < -90 || minutesUntil > 72 * 60) continue;

    const dedupKey = `${country}:${title}:${timeMs}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const { timeUtc, timeIct } = formatTimeZones(timeMs);
    const shortTag = getShortTag(title);
    const goldUsdSensitive =
      country === 'USD' ||
      /nfp|non-farm|fomc|powell|cpi|ppi|pce|unemployment|gold/i.test(title);

    parsed.push({
      title,
      shortTag,
      country,
      dateIso,
      timeMs,
      timeUtc,
      timeIct,
      impact,
      forecast: String(item?.forecast || '').trim(),
      previous: String(item?.previous || '').trim(),
      minutesUntil,
      countdownLabel: formatCountdown(minutesUntil),
      goldUsdSensitive,
    });
  }

  // Sort chronologically, keeping High impact prioritized slightly when same timestamp
  parsed.sort((a, b) => {
    if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    const rank = (x: EconomicNewsEvent) => (x.shortTag === 'NFP' ? 0 : x.impact === 'High' ? 1 : 2);
    return rank(a) - rank(b);
  });

  // Prioritize upcoming events first, then recently released (-90m..0m)
  const upcomingHigh = parsed.filter((e) => e.impact === 'High' && e.minutesUntil >= -20);
  const nextHighEvent = upcomingHigh.find((e) => e.shortTag === 'NFP' && e.minutesUntil <= 24 * 60) || upcomingHigh[0] || null;

  const imminentHigh = parsed.find((e) => e.impact === 'High' && e.minutesUntil >= -20 && e.minutesUntil <= 90) || null;
  const imminentHighNews = Boolean(imminentHigh);

  let imminentWarning: string | null = null;
  if (imminentHigh) {
    const tag = imminentHigh.shortTag ? `${imminentHigh.shortTag} (${imminentHigh.title})` : imminentHigh.title;
    imminentWarning = `${imminentHigh.country} HIGH NEWS ${imminentHigh.countdownLabel}: ${tag} @ ${imminentHigh.timeIct}`;
  } else if (nextHighEvent && nextHighEvent.minutesUntil <= 12 * 60) {
    const tag = nextHighEvent.shortTag ? `${nextHighEvent.shortTag} · ${nextHighEvent.title}` : nextHighEvent.title;
    imminentWarning = `Upcoming ${nextHighEvent.country} High News ${nextHighEvent.countdownLabel}: ${tag} (${nextHighEvent.timeIct})`;
  }

  return {
    symbol: cleanSym,
    fetchedAt: new Date(now).toISOString(),
    source: 'ForexFactory Live Calendar',
    imminentHighNews,
    imminentWarning,
    nextHighEvent,
    events: parsed.slice(0, 8),
  };
}
