import { DEFAULT_MODEL_WEIGHTS, isValidTimezone } from './store.mjs';

export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * DAY_MS;

export const PLAN_PRESETS = {
  free: { fiveHourLimitQu: 5, weeklyLimitQu: 20 },
  pro: { fiveHourLimitQu: 25, weeklyLimitQu: 100 },
  ultra5x: { fiveHourLimitQu: 125, weeklyLimitQu: 500 },
  ultra20x: { fiveHourLimitQu: 500, weeklyLimitQu: 2000 },
};

export const OTHER_PLAN_PRESETS = {
  free: { fiveHourLimitQu: 2, weeklyLimitQu: 8 },
  pro: { fiveHourLimitQu: 10, weeklyLimitQu: 40 },
  ultra5x: { fiveHourLimitQu: 50, weeklyLimitQu: 200 },
  ultra20x: { fiveHourLimitQu: 200, weeklyLimitQu: 800 },
};

export const QUOTA_POOLS = ['gemini', 'other'];

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const tzContextCache = new Map();
const modelFamilyCache = new Map();
const modelPoolCache = new Map();
const modelLabelCache = new Map();
const flattenedEventsCache = new Map();
const weakEventsCache = new WeakMap();

function round(val, digits = 2) {
  if (!Number.isFinite(val)) return 0;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function getLocalPartsWithFormatter(tsMs, fmt) {
  const parts = fmt.formatToParts(new Date(tsMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') {
      const h = Number(p.value);
      hour = h === 24 ? 0 : h;
    } else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'weekday') dow = WEEKDAY_MAP[p.value] ?? 0;
  }
  const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { date, year, month, day, hour, minute, dow };
}

function computeOffsetMsAt(tsMs, fmt) {
  const p = getLocalPartsWithFormatter(tsMs, fmt);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  const roundedTs = Math.floor(tsMs / 60000) * 60000;
  return asUtc - roundedTs;
}

function getTzContext(tz) {
  const safeTz = isValidTimezone(tz) ? tz : 'UTC';
  let ctx = tzContextCache.get(safeTz);
  if (ctx) return ctx;

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });

  // Probe fixed-offset status across 4 quarters of the current year
  const yr = new Date().getUTCFullYear();
  const o1 = computeOffsetMsAt(Date.UTC(yr, 0, 15, 12, 0, 0), formatter);
  const o2 = computeOffsetMsAt(Date.UTC(yr, 3, 15, 12, 0, 0), formatter);
  const o3 = computeOffsetMsAt(Date.UTC(yr, 6, 15, 12, 0, 0), formatter);
  const o4 = computeOffsetMsAt(Date.UTC(yr, 9, 15, 12, 0, 0), formatter);
  const isFixedOffset = o1 === o2 && o2 === o3 && o3 === o4;

  ctx = {
    tz: safeTz,
    formatter,
    fixedOffsetMs: isFixedOffset ? o1 : null,
    dayCache: isFixedOffset ? new Map() : null,
    bucketCache: isFixedOffset ? null : new Map(),
  };

  if (tzContextCache.size > 64) tzContextCache.clear();
  tzContextCache.set(safeTz, ctx);
  return ctx;
}

function getFixedDayInfo(dayIdx, ctx) {
  let info = ctx.dayCache.get(dayIdx);
  if (!info) {
    if (ctx.dayCache.size > 10000) ctx.dayCache.clear();
    const dt = new Date(dayIdx * DAY_MS);
    const year = dt.getUTCFullYear();
    const month = dt.getUTCMonth() + 1;
    const day = dt.getUTCDate();
    const dow = dt.getUTCDay();
    const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    info = { date, year, month, day, dow };
    ctx.dayCache.set(dayIdx, info);
  }
  return info;
}

function getLocalPartsRaw(tsMs, tz) {
  const ctx = getTzContext(tz);
  return getLocalPartsWithFormatter(tsMs, ctx.formatter);
}

function getLocalPartsCtx(tsMs, ctx) {
  if (ctx.fixedOffsetMs !== null) {
    const localMs = tsMs + ctx.fixedOffsetMs;
    const dayIdx = Math.floor(localMs / DAY_MS);
    const hour = Math.floor((localMs - dayIdx * DAY_MS) / 3600000);
    const d = getFixedDayInfo(dayIdx, ctx);
    return { date: d.date, year: d.year, month: d.month, day: d.day, dow: d.dow, hour };
  }
  const bucketKey = Math.floor(tsMs / 1800000);
  let cached = ctx.bucketCache.get(bucketKey);
  if (!cached) {
    if (ctx.bucketCache.size > 50000) ctx.bucketCache.clear();
    cached = getLocalPartsWithFormatter(bucketKey * 1800000, ctx.formatter);
    ctx.bucketCache.set(bucketKey, cached);
  }
  return cached;
}

function getLocalDateStr(tsMs, ctx) {
  if (ctx.fixedOffsetMs !== null) {
    const dayIdx = Math.floor((tsMs + ctx.fixedOffsetMs) / DAY_MS);
    return getFixedDayInfo(dayIdx, ctx).date;
  }
  return getLocalPartsCtx(tsMs, ctx).date;
}

export function getLocalParts(tsMs, tz) {
  return getLocalPartsCtx(tsMs, getTzContext(tz));
}

function formatLocalHHMM(tsMs, tz) {
  const ctx = getTzContext(tz);
  if (ctx.fixedOffsetMs !== null) {
    const localMs = tsMs + ctx.fixedOffsetMs;
    const dayStart = Math.floor(localMs / DAY_MS) * DAY_MS;
    const minuteOfDay = Math.floor((localMs - dayStart) / 60000);
    const h = Math.floor(minuteOfDay / 60);
    const m = minuteOfDay % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const p = getLocalPartsWithFormatter(tsMs, ctx.formatter);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function shiftDateString(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getDateDow(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function zonedLocalToUtcMs(year, month, day, hour, minute, tz) {
  const safeTz = isValidTimezone(tz) ? tz : 'UTC';
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Two-pass offset correction handles DST boundaries cleanly
  let guess = targetAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const p = getLocalPartsRaw(guess, safeTz);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    guess += targetAsUtc - actualAsUtc;
  }
  return guess;
}

export function classifyQuotaPool(modelId) {
  const key = String(modelId || 'legacy');
  const cached = modelPoolCache.get(key);
  if (cached !== undefined) return cached;
  const id = key.toLowerCase();
  let pool;
  if (
    id.includes('claude') ||
    id.includes('anthropic') ||
    id.includes('opus') ||
    id.includes('sonnet') ||
    id.includes('haiku') ||
    id.includes('gpt') ||
    id.includes('openai') ||
    id.includes('codex') ||
    /(^|[-_/])o[134]($|[-_])/.test(id)
  ) {
    pool = 'other';
  } else if (
    id === 'legacy' ||
    id === 'checkpoint' ||
    id.includes('gemini') ||
    id.includes('neon') ||
    id.includes('carbon') ||
    id.includes('helium') ||
    id.includes('hydrogen') ||
    id.includes('flash') ||
    id.includes('orchestrator')
  ) {
    pool = 'gemini';
  } else {
    pool = 'other';
  }
  if (modelPoolCache.size > 512) modelPoolCache.clear();
  modelPoolCache.set(key, pool);
  return pool;
}

export function classifyModelFamily(modelId) {
  const key = String(modelId || 'legacy');
  const cached = modelFamilyCache.get(key);
  if (cached !== undefined) return cached;
  const id = key.toLowerCase();
  let family = 'legacy';
  if (id.includes('neon')) {
    family = 'neon';
  } else if (id.includes('carbon')) {
    family = 'carbon';
  } else if (id.includes('helium')) {
    family = 'helium';
  } else if (id.includes('hydrogen') || id.includes('checkpoint')) {
    family = 'hydrogen';
  } else if (id.includes('orchestrator')) {
    family = 'carbon';
  } else if (id.includes('opus')) {
    family = 'neon';
  } else if (id.includes('sonnet')) {
    family = 'carbon';
  } else if (id.includes('haiku') || id.includes('flash')) {
    family = 'hydrogen';
  } else if (id.includes('claude') || /(^|[-_])pro($|[-_])/.test(id)) {
    family = 'neon';
  }
  if (modelFamilyCache.size > 512) modelFamilyCache.clear();
  modelFamilyCache.set(key, family);
  return family;
}

export function formatModelLabel(modelId) {
  const raw = String(modelId || 'legacy');
  const cached = modelLabelCache.get(raw);
  if (cached !== undefined) return cached;
  let label;
  if (raw === 'checkpoint') label = 'Checkpoint';
  else if (raw === 'legacy') label = 'Legacy (旧版)';
  else {
    label = raw
      .replace(/(?<=-)([1-9]\d?)-(\d)(?=-|$)(?!-\d{2}(?=-|$))/g, '$1.$2')
      .split('-')
      .map((part) => {
        const lower = part.toLowerCase();
        if (lower === 'xhigh') return 'XHigh';
        if (lower === 'agy') return 'AGY';
        if (lower === 'gpt') return 'GPT';
        return part.charAt(0).toUpperCase() + part.slice(1);
      })
      .join(' ');
  }
  if (modelLabelCache.size > 512) modelLabelCache.clear();
  modelLabelCache.set(raw, label);
  return label;
}

export function getModelWeight(modelId, modelWeights) {
  const family = classifyModelFamily(modelId);
  const w = modelWeights && Number.isFinite(Number(modelWeights[family]))
    ? Number(modelWeights[family])
    : DEFAULT_MODEL_WEIGHTS[family];
  return Number.isFinite(w) && w > 0 ? w : 0.75;
}

export function computeQu(inputTokens, cacheReadTokens, outputTokens, weight) {
  const eqTokens = (inputTokens * 1.0 + cacheReadTokens * 0.1 + outputTokens * 6.0) * weight;
  return eqTokens / 1_000_000;
}

function resolveRootConversation(convId, metadata) {
  let cur = convId;
  const visited = new Set([convId]);
  while (metadata[cur]?.parentId) {
    const next = metadata[cur].parentId;
    if (!next || visited.has(next)) break;
    visited.add(next);
    cur = next;
  }
  return cur;
}

function getWeightsKey(weights) {
  const w = weights || DEFAULT_MODEL_WEIGHTS;
  return `${w.neon ?? DEFAULT_MODEL_WEIGHTS.neon}|${w.carbon ?? DEFAULT_MODEL_WEIGHTS.carbon}|${w.helium ?? DEFAULT_MODEL_WEIGHTS.helium}|${w.hydrogen ?? DEFAULT_MODEL_WEIGHTS.hydrogen}|${w.legacy ?? DEFAULT_MODEL_WEIGHTS.legacy}`;
}

function getFlattenedEvents(parsedData, settings) {
  const weights = settings.modelWeights || DEFAULT_MODEL_WEIGHTS;
  const wKey = getWeightsKey(weights);
  const hasVersion = Number.isInteger(parsedData.version) && parsedData.version > 0;
  const dirId = Array.isArray(parsedData.antigravityDirs)
    ? parsedData.antigravityDirs.join('\0')
    : parsedData.antigravityDir || '';

  if (hasVersion) {
    const cacheKey = `${dirId}|${parsedData.version}|${wKey}`;
    const cached = flattenedEventsCache.get(cacheKey);
    if (cached) return cached;
  } else if (parsedData.conversations && typeof parsedData.conversations === 'object') {
    const byWeights = weakEventsCache.get(parsedData.conversations);
    if (byWeights && byWeights.has(wKey)) {
      return byWeights.get(wKey);
    }
  }

  const metadata = parsedData.metadata || {};
  const modelsDict = Array.isArray(parsedData.models) ? parsedData.models : null;
  const rootCache = new Map();
  const modelMetaCache = new Map();
  const events = [];

  for (const [convId, records] of Object.entries(parsedData.conversations || {})) {
    let rootId = rootCache.get(convId);
    if (!rootId) {
      rootId = resolveRootConversation(convId, metadata);
      rootCache.set(convId, rootId);
    }
    const isSubagent = rootId !== convId;

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      const tsMs = rec[0];
      const rawModel = rec[1];
      const model =
        typeof rawModel === 'number'
          ? (modelsDict && modelsDict[rawModel]) || 'legacy'
          : rawModel || 'legacy';

      let mm = modelMetaCache.get(model);
      if (!mm) {
        const family = classifyModelFamily(model);
        const pool = classifyQuotaPool(model);
        const weight = getModelWeight(model, weights);
        mm = { family, pool, weight };
        modelMetaCache.set(model, mm);
      }

      const inputTokens = rec[2] || 0;
      const cacheReadTokens = rec[3] || 0;
      const outputTokens = rec[4] || 0;
      const steps = rec[5] > 0 ? rec[5] : 1;
      const qu = computeQu(inputTokens, cacheReadTokens, outputTokens, mm.weight);
      events.push({
        tsMs,
        model,
        family: mm.family,
        pool: mm.pool,
        weight: mm.weight,
        steps,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalTokens: inputTokens + cacheReadTokens + outputTokens,
        qu,
        convId,
        rootId,
        isSubagent,
      });
    }
  }

  events.sort((a, b) => a.tsMs - b.tsMs);

  if (hasVersion) {
    // Keep cache bounded; evict older versions for the same antigravityDir set
    const prefix = `${dirId}|`;
    for (const k of flattenedEventsCache.keys()) {
      if (k.startsWith(prefix)) {
        flattenedEventsCache.delete(k);
      }
    }
    flattenedEventsCache.set(`${dirId}|${parsedData.version}|${wKey}`, events);
  } else if (parsedData.conversations && typeof parsedData.conversations === 'object') {
    let byWeights = weakEventsCache.get(parsedData.conversations);
    if (!byWeights) {
      byWeights = new Map();
      weakEventsCache.set(parsedData.conversations, byWeights);
    }
    byWeights.set(wKey, events);
  }

  return events;
}

function lowerBoundTs(events, targetTs) {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].tsMs < targetTs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function computeSlidingWindowPeaks(events, windowMs, tzCtx) {
  let left = 0;
  let sum = 0;
  let peakQu = 0;
  let peakAtMs = null;
  const peakByDate = tzCtx ? new Map() : null;

  for (let right = 0; right < events.length; right += 1) {
    const ev = events[right];
    sum += ev.qu;
    while (left <= right && ev.tsMs - events[left].tsMs > windowMs) {
      sum -= events[left].qu;
      left += 1;
    }
    if (sum < 0) sum = 0;
    if (sum > peakQu) {
      peakQu = sum;
      peakAtMs = ev.tsMs;
    }
    if (tzCtx) {
      const dateStr = getLocalDateStr(ev.tsMs, tzCtx);
      const prev = peakByDate.get(dateStr) || 0;
      if (sum > prev) {
        peakByDate.set(dateStr, sum);
      }
    }
  }

  return {
    peakQu: round(peakQu, 4),
    peakAt: peakAtMs ? new Date(peakAtMs).toISOString() : null,
    peakByDate,
  };
}

function computeFixedWeeklyWindow(nowMs, resetDay, resetHour, tz) {
  const nowParts = getLocalPartsRaw(nowMs, tz);
  let daysSinceReset = (nowParts.dow - resetDay + 7) % 7;
  const todayResetMs = zonedLocalToUtcMs(
    nowParts.year,
    nowParts.month,
    nowParts.day,
    resetHour,
    0,
    tz
  );
  if (daysSinceReset === 0 && nowMs < todayResetMs) {
    daysSinceReset = 7;
  }
  const startDateStr = shiftDateString(nowParts.date, -daysSinceReset);
  const [sy, sm, sd] = startDateStr.split('-').map(Number);
  const windowStartMs = zonedLocalToUtcMs(sy, sm, sd, resetHour, 0, tz);
  const endDateStr = shiftDateString(startDateStr, 7);
  const [ey, em, ed] = endDateStr.split('-').map(Number);
  const windowEndMs = zonedLocalToUtcMs(ey, em, ed, resetHour, 0, tz);
  return {
    windowStartMs,
    windowEndMs,
    startDateStr,
    nextResetAt: new Date(windowEndMs).toISOString(),
  };
}

function computeThresholds(values, isInteger = false) {
  const positives = values.filter((v) => v > 0 && Number.isFinite(v)).sort((a, b) => a - b);
  if (positives.length === 0) {
    return isInteger ? [1, 2, 3, 4] : [0.25, 0.5, 1, 2];
  }
  const pick = (p) => {
    const idx = Math.min(positives.length - 1, Math.floor((positives.length - 1) * p));
    return positives[idx];
  };
  const q1 = pick(0.25);
  const q2 = pick(0.5);
  const q3 = pick(0.75);
  const q4 = pick(0.9);
  const roundVal = (v) => (isInteger ? Math.max(1, Math.round(v)) : Math.max(0.01, round(v, 2)));
  const raw = [roundVal(q1), roundVal(q2), roundVal(q3), roundVal(q4)];
  for (let i = 1; i < 4; i += 1) {
    if (raw[i] <= raw[i - 1]) {
      raw[i] = isInteger ? raw[i - 1] + 1 : round(raw[i - 1] + Math.max(0.01, raw[i - 1] * 0.25), 2);
    }
  }
  return raw;
}

function getLevel(value, thresholds) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

function computeStreaks(activeDatesSorted, todayDate) {
  if (activeDatesSorted.length === 0) {
    return { currentStreak: 0, longestStreak: 0 };
  }
  const dateSet = new Set(activeDatesSorted);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < activeDatesSorted.length; i += 1) {
    if (shiftDateString(activeDatesSorted[i - 1], 1) === activeDatesSorted[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  let current = 0;
  let cursor = dateSet.has(todayDate) ? todayDate : shiftDateString(todayDate, -1);
  while (dateSet.has(cursor)) {
    current += 1;
    cursor = shiftDateString(cursor, -1);
  }
  return { currentStreak: current, longestStreak: longest };
}

function buildConversationList(events, metadata, geminiLimits, otherLimits, tzCtx, limit = 15) {
  const byRoot = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let entry = byRoot.get(ev.rootId);
    if (!entry) {
      entry = {
        id: ev.rootId,
        steps: 0,
        qu: 0,
        geminiQu: 0,
        otherQu: 0,
        totalTokens: 0,
        lastTsMs: ev.tsMs,
        subagents: new Set(),
      };
      byRoot.set(ev.rootId, entry);
    }
    const isOther = (ev.pool || classifyQuotaPool(ev.model)) === 'other';
    entry.steps += ev.steps;
    entry.qu += ev.qu;
    if (isOther) entry.otherQu += ev.qu;
    else entry.geminiQu += ev.qu;
    entry.totalTokens += ev.totalTokens;
    if (ev.tsMs > entry.lastTsMs) entry.lastTsMs = ev.tsMs;
    if (ev.isSubagent) entry.subagents.add(ev.convId);
  }

  const list = [];
  for (const entry of byRoot.values()) {
    const meta = metadata[entry.id] || {};
    const title = meta.title || entry.id.slice(0, 8);
    const lastModifiedAt = meta.lastModifiedAt || new Date(entry.lastTsMs).toISOString();
    const pool =
      entry.otherQu > 0 && entry.geminiQu === 0
        ? 'other'
        : entry.geminiQu > 0 && entry.otherQu > 0
          ? 'mixed'
          : 'gemini';
    let weeklyPct;
    let fiveHourPct;
    if (pool === 'other') {
      weeklyPct = round((entry.qu / otherLimits.weeklyLimitQu) * 100, 2);
      fiveHourPct = round((entry.qu / otherLimits.fiveHourLimitQu) * 100, 2);
    } else if (pool === 'mixed') {
      weeklyPct = round(
        Math.max(
          (entry.geminiQu / geminiLimits.weeklyLimitQu) * 100,
          (entry.otherQu / otherLimits.weeklyLimitQu) * 100
        ),
        2
      );
      fiveHourPct = round(
        Math.max(
          (entry.geminiQu / geminiLimits.fiveHourLimitQu) * 100,
          (entry.otherQu / otherLimits.fiveHourLimitQu) * 100
        ),
        2
      );
    } else {
      weeklyPct = round((entry.qu / geminiLimits.weeklyLimitQu) * 100, 2);
      fiveHourPct = round((entry.qu / geminiLimits.fiveHourLimitQu) * 100, 2);
    }
    list.push({
      id: entry.id,
      title,
      pool,
      date: getLocalDateStr(entry.lastTsMs, tzCtx),
      lastModifiedAt,
      projectId: meta.projectId || '',
      steps: entry.steps,
      qu: round(entry.qu, 3),
      weeklyPct,
      fiveHourPct,
      totalTokens: entry.totalTokens,
      subagentCount: entry.subagents.size,
    });
  }

  list.sort((a, b) => b.qu - a.qu);
  return list.slice(0, limit);
}

function buildModelBreakdown(events, totalQu, geminiWeeklyLimitQu, otherWeeklyLimitQu = geminiWeeklyLimitQu) {
  const byModel = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let m = byModel.get(ev.model);
    if (!m) {
      m = {
        id: ev.model,
        family: ev.family,
        pool: ev.pool || classifyQuotaPool(ev.model),
        label: formatModelLabel(ev.model),
        weight: ev.weight,
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        qu: 0,
      };
      byModel.set(ev.model, m);
    }
    m.steps += ev.steps;
    m.inputTokens += ev.inputTokens;
    m.cacheReadTokens += ev.cacheReadTokens;
    m.outputTokens += ev.outputTokens;
    m.totalTokens += ev.totalTokens;
    m.qu += ev.qu;
  }

  const models = [];
  for (const m of byModel.values()) {
    const denom = m.inputTokens + m.cacheReadTokens;
    const poolWeeklyLimit = m.pool === 'other' ? otherWeeklyLimitQu : geminiWeeklyLimitQu;
    models.push({
      id: m.id,
      family: m.family,
      pool: m.pool,
      label: m.label,
      weight: m.weight,
      steps: m.steps,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      outputTokens: m.outputTokens,
      totalTokens: m.totalTokens,
      qu: round(m.qu, 3),
      sharePct: totalQu > 0 ? round((m.qu / totalQu) * 100, 2) : 0,
      weeklyPct: round((m.qu / poolWeeklyLimit) * 100, 2),
      cacheHitRate: denom > 0 ? round((m.cacheReadTokens / denom) * 100, 2) : 0,
    });
  }
  models.sort((a, b) => b.qu - a.qu);
  return models;
}

export function getEffectiveLimits(allEvents, settings, precomputedPeaks = null, pool = 'gemini') {
  const isOther = pool === 'other';
  const defaultFh = isOther ? OTHER_PLAN_PRESETS.pro.fiveHourLimitQu : PLAN_PRESETS.pro.fiveHourLimitQu;
  const defaultWk = isOther ? OTHER_PLAN_PRESETS.pro.weeklyLimitQu : PLAN_PRESETS.pro.weeklyLimitQu;
  const rawFh = isOther ? settings.otherFiveHourLimitQu : settings.fiveHourLimitQu;
  const rawWk = isOther ? settings.otherWeeklyLimitQu : settings.weeklyLimitQu;

  let fiveHourLimitQu = Number(rawFh) > 0 ? Number(rawFh) : defaultFh;
  let weeklyLimitQu = Number(rawWk) > 0 ? Number(rawWk) : defaultWk;
  let allPeak5hQu = precomputedPeaks?.peaks5h?.peakQu ?? 0;
  let allPeak7dQu = precomputedPeaks?.peaks7d?.peakQu ?? 0;

  if (settings.planPreset === 'auto') {
    const poolEvents =
      precomputedPeaks?.peaks5h && precomputedPeaks?.peaks7d
        ? allEvents
        : allEvents.filter((ev) => (ev.pool || classifyQuotaPool(ev.model)) === pool);
    const peaks5h = precomputedPeaks?.peaks5h || computeSlidingWindowPeaks(poolEvents, FIVE_HOUR_MS, null);
    const peaks7d = precomputedPeaks?.peaks7d || computeSlidingWindowPeaks(poolEvents, SEVEN_DAYS_MS, null);
    allPeak5hQu = peaks5h.peakQu;
    allPeak7dQu = peaks7d.peakQu;
    fiveHourLimitQu = Math.max(isOther ? 2 : 5, Math.round(allPeak5hQu * 1.15));
    weeklyLimitQu = Math.max(isOther ? 8 : 20, Math.round(allPeak7dQu * 1.15));
  }

  return {
    fiveHourLimitQu: round(fiveHourLimitQu, 2),
    weeklyLimitQu: round(weeklyLimitQu, 2),
    allPeak5hQu,
    allPeak7dQu,
  };
}

function computePoolSummary(poolId, poolEvents, limits, settings, tzCtx, nowMs, winMeta, precomputedPeaks = null) {
  const { fiveHourStartMs, fiveHourEndMs, weeklyStartMs, weeklyEndMs, weeklyMode, weeklyNextResetAt, todayDate } = winMeta;
  const fhLimit = limits.fiveHourLimitQu;
  const wkLimit = limits.weeklyLimitQu;

  const peaks5h = precomputedPeaks?.peaks5h || computeSlidingWindowPeaks(poolEvents, FIVE_HOUR_MS, null);
  const peaks7d = precomputedPeaks?.peaks7d || computeSlidingWindowPeaks(poolEvents, SEVEN_DAYS_MS, null);

  let fhQu = 0, fhSteps = 0, fhInput = 0, fhCache = 0, fhOutput = 0, fhEarliestTs = null;
  let wkQu = 0, wkSteps = 0, wkInput = 0, wkCache = 0, wkOutput = 0, wkEarliestTs = null;
  let tdQu = 0, tdSteps = 0, tdInput = 0, tdCache = 0, tdOutput = 0;
  let totalSteps = 0, totalInput = 0, totalCache = 0, totalOutput = 0, totalQu = 0;
  const activeDates = new Set();

  for (let i = 0; i < poolEvents.length; i += 1) {
    const ev = poolEvents[i];
    totalSteps += ev.steps;
    totalInput += ev.inputTokens;
    totalCache += ev.cacheReadTokens;
    totalOutput += ev.outputTokens;
    totalQu += ev.qu;

    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= fiveHourEndMs) {
      if (fhEarliestTs === null) fhEarliestTs = ev.tsMs;
      fhQu += ev.qu;
      fhSteps += ev.steps;
      fhInput += ev.inputTokens;
      fhCache += ev.cacheReadTokens;
      fhOutput += ev.outputTokens;
    }
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
      if (wkEarliestTs === null) wkEarliestTs = ev.tsMs;
      wkQu += ev.qu;
      wkSteps += ev.steps;
      wkInput += ev.inputTokens;
      wkCache += ev.cacheReadTokens;
      wkOutput += ev.outputTokens;
    }
    const dateStr = getLocalDateStr(ev.tsMs, tzCtx);
    activeDates.add(dateStr);
    if (dateStr === todayDate) {
      tdQu += ev.qu;
      tdSteps += ev.steps;
      tdInput += ev.inputTokens;
      tdCache += ev.cacheReadTokens;
      tdOutput += ev.outputTokens;
    }
  }

  const fhUsedPct = round((fhQu / fhLimit) * 100, 2);
  const fhRemainingPct = round(Math.max(0, 100 - fhUsedPct), 2);
  const nextRecoveryMs = fhEarliestTs ? Math.max(0, fhEarliestTs + FIVE_HOUR_MS - nowMs) : 0;
  const nextRecoveryAt = fhEarliestTs ? new Date(fhEarliestTs + FIVE_HOUR_MS).toISOString() : null;

  const wkUsedPct = round((wkQu / wkLimit) * 100, 2);
  const wkRemainingPct = round(Math.max(0, 100 - wkUsedPct), 2);
  const elapsedDays =
    weeklyMode === 'fixedWeekly'
      ? Math.max(1, Math.min(7, (nowMs - weeklyStartMs) / DAY_MS))
      : 7;
  const dailyAverageQu = round(wkQu / elapsedDays, 3);
  const dailyAveragePct = round((dailyAverageQu / wkLimit) * 100, 2);
  const projected7dPct = round(dailyAveragePct * 7, 2);
  const nextResetAt =
    weeklyMode === 'rolling7d'
      ? wkEarliestTs
        ? new Date(wkEarliestTs + SEVEN_DAYS_MS).toISOString()
        : null
      : weeklyNextResetAt;

  const cacheDenom = totalInput + totalCache;
  const todayPeak5hQu = peaks5h.peakByDate?.get(todayDate) || 0;

  return {
    id: poolId,
    label: poolId === 'gemini' ? 'Gemini 额度池' : '其他模型池 (Claude / GPT)',
    fiveHour: {
      usedQu: round(fhQu, 3),
      limitQu: fhLimit,
      usedPct: fhUsedPct,
      remainingPct: fhRemainingPct,
      steps: fhSteps,
      inputTokens: fhInput,
      cacheReadTokens: fhCache,
      outputTokens: fhOutput,
      totalTokens: fhInput + fhCache + fhOutput,
      nextRecoveryInSeconds: Math.round(nextRecoveryMs / 1000),
      nextRecoveryAt,
      peakHistoricalQu: peaks5h.peakQu,
      peakHistoricalAt: peaks5h.peakAt,
    },
    weekly: {
      mode: weeklyMode,
      usedQu: round(wkQu, 3),
      limitQu: wkLimit,
      usedPct: wkUsedPct,
      remainingPct: wkRemainingPct,
      steps: wkSteps,
      inputTokens: wkInput,
      cacheReadTokens: wkCache,
      outputTokens: wkOutput,
      totalTokens: wkInput + wkCache + wkOutput,
      dailyAverageQu,
      dailyAveragePct,
      projected7dPct,
      peakHistoricalQu: peaks7d.peakQu,
      peakHistoricalAt: peaks7d.peakAt,
      nextResetAt,
    },
    today: {
      date: todayDate,
      qu: round(tdQu, 3),
      weeklyPct: round((tdQu / wkLimit) * 100, 2),
      fiveHourPct: round((tdQu / fhLimit) * 100, 2),
      peakFiveHourPct: round((todayPeak5hQu / fhLimit) * 100, 2),
      steps: tdSteps,
      totalTokens: tdInput + tdCache + tdOutput,
    },
    totals: {
      activeDays: activeDates.size,
      steps: totalSteps,
      totalTokens: totalInput + totalCache + totalOutput,
      totalQu: round(totalQu, 3),
      cacheHitRate: cacheDenom > 0 ? round((totalCache / cacheDenom) * 100, 2) : 0,
    },
    calibratedFiveHour: Boolean(poolId === 'other' ? settings.calibratedOtherFiveHour : settings.calibratedFiveHour),
    calibratedWeekly: Boolean(poolId === 'other' ? settings.calibratedOtherWeekly : settings.calibratedWeekly),
  };
}

export function computeCalibrationMetrics(parsedData, settings, nowMs = Date.now(), needPeaks = false, pool = 'gemini') {
  const tzCtx = getTzContext(settings.timezone);
  const tz = tzCtx.tz;
  const allEvents = getFlattenedEvents(parsedData, settings);

  const fiveHourStartMs = nowMs - FIVE_HOUR_MS;
  const weeklyMode = settings.weeklyMode === 'fixedWeekly' ? 'fixedWeekly' : 'rolling7d';
  let weeklyStartMs = nowMs - SEVEN_DAYS_MS;
  let weeklyEndMs = nowMs;

  if (weeklyMode === 'fixedWeekly') {
    const fw = computeFixedWeeklyWindow(nowMs, settings.weeklyResetDay, settings.weeklyResetHour, tz);
    weeklyStartMs = fw.windowStartMs;
    weeklyEndMs = fw.windowEndMs;
  }

  const startMs = Math.min(fiveHourStartMs, weeklyStartMs);
  const startIdx = lowerBoundTs(allEvents, startMs);

  let gemFh = 0, gemWk = 0;
  let othFh = 0, othWk = 0;
  for (let i = startIdx; i < allEvents.length; i += 1) {
    const ev = allEvents[i];
    if (ev.tsMs > nowMs && ev.tsMs > weeklyEndMs) break;
    const isOther = (ev.pool || classifyQuotaPool(ev.model)) === 'other';
    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= nowMs) {
      if (isOther) othFh += ev.qu;
      else gemFh += ev.qu;
    }
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
      if (isOther) othWk += ev.qu;
      else gemWk += ev.qu;
    }
  }

  let gemPeak5h = 0, gemPeak7d = 0;
  let othPeak5h = 0, othPeak7d = 0;
  if (needPeaks) {
    const gemEvents = allEvents.filter((ev) => (ev.pool || classifyQuotaPool(ev.model)) !== 'other');
    const othEvents = allEvents.filter((ev) => (ev.pool || classifyQuotaPool(ev.model)) === 'other');
    gemPeak5h = computeSlidingWindowPeaks(gemEvents, FIVE_HOUR_MS, null).peakQu;
    gemPeak7d = computeSlidingWindowPeaks(gemEvents, SEVEN_DAYS_MS, null).peakQu;
    othPeak5h = computeSlidingWindowPeaks(othEvents, FIVE_HOUR_MS, null).peakQu;
    othPeak7d = computeSlidingWindowPeaks(othEvents, SEVEN_DAYS_MS, null).peakQu;
  }

  const byPool = {
    gemini: {
      fiveHourUsedQu: round(gemFh, 3),
      weeklyUsedQu: round(gemWk, 3),
      peak5hQu: gemPeak5h,
      peak7dQu: gemPeak7d,
    },
    other: {
      fiveHourUsedQu: round(othFh, 3),
      weeklyUsedQu: round(othWk, 3),
      peak5hQu: othPeak5h,
      peak7dQu: othPeak7d,
    },
  };
  const selected = pool === 'other' ? byPool.other : byPool.gemini;

  return {
    ...selected,
    byPool,
  };
}

export function buildDashboardPayload(parsedData, settings, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const tz = isValidTimezone(options.timezone)
    ? options.timezone
    : isValidTimezone(settings.timezone)
      ? settings.timezone
      : 'UTC';
  const tzCtx = getTzContext(tz);
  const poolFilter = options.pool === 'gemini' || options.pool === 'other' ? options.pool : 'all';
  let modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';

  if (modelFilter !== 'all' && poolFilter !== 'all' && classifyQuotaPool(modelFilter) !== poolFilter) {
    modelFilter = 'all';
  }

  const allEvents = getFlattenedEvents(parsedData, settings);
  const geminiEvents = [];
  const otherEvents = [];
  for (let i = 0; i < allEvents.length; i += 1) {
    const ev = allEvents[i];
    if ((ev.pool || classifyQuotaPool(ev.model)) === 'other') otherEvents.push(ev);
    else geminiEvents.push(ev);
  }

  const todayDate = getLocalDateStr(nowMs, tzCtx);
  const fiveHourStartMs = nowMs - FIVE_HOUR_MS;
  const fiveHourEndMs = nowMs;

  // Weekly window
  const weeklyMode = settings.weeklyMode === 'fixedWeekly' ? 'fixedWeekly' : 'rolling7d';
  let weeklyStartMs = nowMs - SEVEN_DAYS_MS;
  let weeklyEndMs = nowMs;
  let weeklyNextResetAt = null;
  let dailySeriesDates = [];

  if (weeklyMode === 'fixedWeekly') {
    const fw = computeFixedWeeklyWindow(
      nowMs,
      settings.weeklyResetDay,
      settings.weeklyResetHour,
      tz
    );
    weeklyStartMs = fw.windowStartMs;
    weeklyEndMs = fw.windowEndMs;
    weeklyNextResetAt = fw.nextResetAt;
    for (let i = 0; i < 7; i += 1) {
      dailySeriesDates.push(shiftDateString(fw.startDateStr, i));
    }
  } else {
    for (let i = 6; i >= 0; i -= 1) {
      dailySeriesDates.push(shiftDateString(todayDate, -i));
    }
  }

  const geminiPeaks5h = computeSlidingWindowPeaks(geminiEvents, FIVE_HOUR_MS, tzCtx);
  const geminiPeaks7d = computeSlidingWindowPeaks(geminiEvents, SEVEN_DAYS_MS, null);
  const otherPeaks5h = computeSlidingWindowPeaks(otherEvents, FIVE_HOUR_MS, tzCtx);
  const otherPeaks7d = computeSlidingWindowPeaks(otherEvents, SEVEN_DAYS_MS, null);

  const geminiPeakBundle = { peaks5h: geminiPeaks5h, peaks7d: geminiPeaks7d };
  const otherPeakBundle = { peaks5h: otherPeaks5h, peaks7d: otherPeaks7d };

  const geminiLimits = getEffectiveLimits(geminiEvents, settings, geminiPeakBundle, 'gemini');
  const otherLimits = getEffectiveLimits(otherEvents, settings, otherPeakBundle, 'other');

  const winMeta = {
    fiveHourStartMs,
    fiveHourEndMs,
    weeklyStartMs,
    weeklyEndMs,
    weeklyMode,
    weeklyNextResetAt,
    todayDate,
  };
  const pools = {
    gemini: computePoolSummary('gemini', geminiEvents, geminiLimits, settings, tzCtx, nowMs, winMeta, geminiPeakBundle),
    other: computePoolSummary('other', otherEvents, otherLimits, settings, tzCtx, nowMs, winMeta, otherPeakBundle),
  };

  const poolEvents =
    poolFilter === 'gemini' ? geminiEvents : poolFilter === 'other' ? otherEvents : allEvents;

  // Available models from current pool scope
  const modelSummaryMap = new Map();
  let poolTotalQu = 0;
  let poolTotalSteps = 0;
  for (let i = 0; i < poolEvents.length; i += 1) {
    const ev = poolEvents[i];
    poolTotalQu += ev.qu;
    poolTotalSteps += ev.steps;
    let entry = modelSummaryMap.get(ev.model);
    if (!entry) {
      entry = {
        id: ev.model,
        label: formatModelLabel(ev.model),
        family: ev.family,
        pool: ev.pool || classifyQuotaPool(ev.model),
        weight: ev.weight,
        steps: 0,
        qu: 0,
      };
      modelSummaryMap.set(ev.model, entry);
    }
    entry.steps += ev.steps;
    entry.qu += ev.qu;
  }
  const modelListSorted = [...modelSummaryMap.values()]
    .map((m) => ({ ...m, qu: round(m.qu, 3) }))
    .sort((a, b) => b.qu - a.qu);

  const allOptionLabel =
    poolFilter === 'gemini' ? '全部 Gemini 模型' : poolFilter === 'other' ? '全部其他模型' : '全部模型';
  const availableModels = [
    {
      id: 'all',
      label: allOptionLabel,
      family: 'all',
      pool: poolFilter,
      weight: 1,
      steps: poolTotalSteps,
      qu: round(poolTotalQu, 3),
    },
    ...modelListSorted,
  ];

  // Filtered events
  const events =
    modelFilter === 'all' ? poolEvents : poolEvents.filter((ev) => ev.model === modelFilter);

  const isAllView = poolFilter === 'all' && modelFilter === 'all';
  const activeLimitPool =
    poolFilter === 'other' || (modelFilter !== 'all' && classifyQuotaPool(modelFilter) === 'other')
      ? 'other'
      : 'gemini';
  const activeLimits = activeLimitPool === 'other' ? otherLimits : geminiLimits;
  const fiveHourLimitQu = activeLimits.fiveHourLimitQu;
  const weeklyLimitQu = activeLimits.weeklyLimitQu;

  // Reuse precomputed sliding window peaks whenever possible
  let peaks5h;
  let peaks7d;
  if (modelFilter === 'all' && poolFilter === 'gemini') {
    peaks5h = geminiPeaks5h;
    peaks7d = geminiPeaks7d;
  } else if (modelFilter === 'all' && poolFilter === 'other') {
    peaks5h = otherPeaks5h;
    peaks7d = otherPeaks7d;
  } else if (isAllView) {
    if (otherEvents.length === 0) {
      peaks5h = geminiPeaks5h;
      peaks7d = geminiPeaks7d;
    } else if (geminiEvents.length === 0) {
      peaks5h = otherPeaks5h;
      peaks7d = otherPeaks7d;
    } else {
      peaks5h = computeSlidingWindowPeaks(events, FIVE_HOUR_MS, null);
      peaks7d = computeSlidingWindowPeaks(events, SEVEN_DAYS_MS, null);
    }
  } else {
    peaks5h = computeSlidingWindowPeaks(events, FIVE_HOUR_MS, tzCtx);
    peaks7d = computeSlidingWindowPeaks(events, SEVEN_DAYS_MS, null);
  }

  // 5-hour current window
  const bucketCount = 30;
  const bucketMs = FIVE_HOUR_MS / bucketCount; // 10 minutes
  const buckets = Array.from({ length: bucketCount }, (_, idx) => {
    const startMs = fiveHourStartMs + idx * bucketMs;
    return {
      startAt: new Date(startMs).toISOString(),
      label: formatLocalHHMM(startMs, tz),
      qu: 0,
      geminiQu: 0,
      otherQu: 0,
      pct: 0,
      steps: 0,
    };
  });

  let fhQu = 0;
  let fhSteps = 0;
  let fhInput = 0;
  let fhCache = 0;
  let fhOutput = 0;
  let fhEarliestTs = null;

  const dailySeriesMap = new Map();
  for (const d of dailySeriesDates) {
    dailySeriesMap.set(d, { date: d, label: d.slice(5), qu: 0, geminiQu: 0, otherQu: 0, pct: 0, steps: 0 });
  }

  let wkQu = 0;
  let wkSteps = 0;
  let wkInput = 0;
  let wkCache = 0;
  let wkOutput = 0;
  let wkEarliestTs = null;

  const dayMap = new Map();
  const last7dEvents = [];
  const last7dCutoffMs = nowMs - SEVEN_DAYS_MS;

  let totalSteps = 0;
  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalQu = 0;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const isOtherEv = (ev.pool || classifyQuotaPool(ev.model)) === 'other';
    totalSteps += ev.steps;
    totalInput += ev.inputTokens;
    totalCache += ev.cacheReadTokens;
    totalOutput += ev.outputTokens;
    totalQu += ev.qu;

    if (ev.tsMs >= last7dCutoffMs && ev.tsMs <= nowMs) {
      last7dEvents.push(ev);
    }

    // 5-hour current window
    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= fiveHourEndMs) {
      if (fhEarliestTs === null) fhEarliestTs = ev.tsMs;
      fhQu += ev.qu;
      fhSteps += ev.steps;
      fhInput += ev.inputTokens;
      fhCache += ev.cacheReadTokens;
      fhOutput += ev.outputTokens;
      const bIdx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ev.tsMs - fiveHourStartMs) / bucketMs)));
      buckets[bIdx].qu += ev.qu;
      if (isOtherEv) buckets[bIdx].otherQu += ev.qu;
      else buckets[bIdx].geminiQu += ev.qu;
      buckets[bIdx].steps += ev.steps;
    }

    // Weekly window
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
      if (wkEarliestTs === null) wkEarliestTs = ev.tsMs;
      wkQu += ev.qu;
      wkSteps += ev.steps;
      wkInput += ev.inputTokens;
      wkCache += ev.cacheReadTokens;
      wkOutput += ev.outputTokens;
    }

    // Local day aggregation
    const lp = getLocalPartsCtx(ev.tsMs, tzCtx);
    let day = dayMap.get(lp.date);
    if (!day) {
      day = {
        date: lp.date,
        dow: lp.dow,
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        qu: 0,
        geminiQu: 0,
        otherQu: 0,
      };
      dayMap.set(lp.date, day);
    }
    day.steps += ev.steps;
    day.inputTokens += ev.inputTokens;
    day.cacheReadTokens += ev.cacheReadTokens;
    day.outputTokens += ev.outputTokens;
    day.totalTokens += ev.totalTokens;
    day.qu += ev.qu;
    if (isOtherEv) day.otherQu += ev.qu;
    else day.geminiQu += ev.qu;

    const ds = dailySeriesMap.get(lp.date);
    if (ds) {
      ds.qu += ev.qu;
      if (isOtherEv) ds.otherQu += ev.qu;
      else ds.geminiQu += ev.qu;
      ds.steps += ev.steps;
    }
  }

  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const bGemQu = b.geminiQu;
    const bOthQu = b.otherQu;
    b.qu = round(b.qu, 4);
    b.geminiQu = round(bGemQu, 4);
    b.otherQu = round(bOthQu, 4);
    b.pct = isAllView
      ? round(
          Math.max(
            (bGemQu / geminiLimits.fiveHourLimitQu) * 100,
            (bOthQu / otherLimits.fiveHourLimitQu) * 100
          ),
          2
        )
      : round((b.qu / fiveHourLimitQu) * 100, 2);
  }

  const dailySeries = dailySeriesDates.map((d) => {
    const item = dailySeriesMap.get(d);
    const pct = isAllView
      ? round(
          Math.max(
            (item.geminiQu / geminiLimits.weeklyLimitQu) * 100,
            (item.otherQu / otherLimits.weeklyLimitQu) * 100
          ),
          2
        )
      : round((item.qu / weeklyLimitQu) * 100, 2);
    return {
      date: item.date,
      label: item.label,
      qu: round(item.qu, 3),
      geminiQu: round(item.geminiQu, 3),
      otherQu: round(item.otherQu, 3),
      pct,
      steps: item.steps,
    };
  });

  if (weeklyMode === 'rolling7d') {
    weeklyNextResetAt = wkEarliestTs ? new Date(wkEarliestTs + SEVEN_DAYS_MS).toISOString() : null;
  }

  const fhUsedPct = round((fhQu / fiveHourLimitQu) * 100, 2);
  const fhRemainingPct = round(Math.max(0, 100 - fhUsedPct), 2);
  const nextRecoveryMs = fhEarliestTs ? Math.max(0, fhEarliestTs + FIVE_HOUR_MS - nowMs) : 0;
  const nextRecoveryAt = fhEarliestTs ? new Date(fhEarliestTs + FIVE_HOUR_MS).toISOString() : null;

  const wkUsedPct = round((wkQu / weeklyLimitQu) * 100, 2);
  const wkRemainingPct = round(Math.max(0, 100 - wkUsedPct), 2);
  const elapsedDays =
    weeklyMode === 'fixedWeekly'
      ? Math.max(1, Math.min(7, (nowMs - weeklyStartMs) / DAY_MS))
      : 7;
  const dailyAverageQu = round(wkQu / elapsedDays, 3);
  const dailyAveragePct = round((dailyAverageQu / weeklyLimitQu) * 100, 2);
  const projected7dPct = round(dailyAveragePct * 7, 2);

  // Build heatmap days & thresholds
  const activeDatesSorted = [...dayMap.keys()].sort();
  const rawDays = activeDatesSorted.map((dateStr) => {
    const d = dayMap.get(dateStr);
    if (isAllView) {
      const gemPeak5hPct =
        ((geminiPeaks5h.peakByDate.get(dateStr) || 0) / geminiLimits.fiveHourLimitQu) * 100;
      const othPeak5hPct =
        ((otherPeaks5h.peakByDate.get(dateStr) || 0) / otherLimits.fiveHourLimitQu) * 100;
      return {
        date: d.date,
        dow: d.dow,
        steps: d.steps,
        inputTokens: d.inputTokens,
        cacheReadTokens: d.cacheReadTokens,
        outputTokens: d.outputTokens,
        totalTokens: d.totalTokens,
        qu: round(d.qu, 3),
        geminiQu: round(d.geminiQu, 3),
        otherQu: round(d.otherQu, 3),
        weeklyPct: round(
          Math.max(
            (d.geminiQu / geminiLimits.weeklyLimitQu) * 100,
            (d.otherQu / otherLimits.weeklyLimitQu) * 100
          ),
          2
        ),
        fiveHourPct: round(
          Math.max(
            (d.geminiQu / geminiLimits.fiveHourLimitQu) * 100,
            (d.otherQu / otherLimits.fiveHourLimitQu) * 100
          ),
          2
        ),
        peakFiveHourPct: round(Math.max(gemPeak5hPct, othPeak5hPct), 2),
      };
    }
    const peak5hQuForDay = peaks5h.peakByDate.get(dateStr) || 0;
    return {
      date: d.date,
      dow: d.dow,
      steps: d.steps,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      totalTokens: d.totalTokens,
      qu: round(d.qu, 3),
      weeklyPct: round((d.qu / weeklyLimitQu) * 100, 2),
      fiveHourPct: round((d.qu / fiveHourLimitQu) * 100, 2),
      peakFiveHourPct: round((peak5hQuForDay / fiveHourLimitQu) * 100, 2),
    };
  });

  const thresholds = {
    weeklyPct: computeThresholds(rawDays.map((d) => d.weeklyPct), false),
    fiveHourPct: computeThresholds(rawDays.map((d) => d.peakFiveHourPct), false),
    qu: computeThresholds(rawDays.map((d) => d.qu), false),
    tokens: computeThresholds(rawDays.map((d) => d.totalTokens), true),
    steps: computeThresholds(rawDays.map((d) => d.steps), true),
  };

  const heatmapDays = rawDays.map((d) => ({
    ...d,
    levelWeekly: getLevel(d.weeklyPct, thresholds.weeklyPct),
    levelFiveHour: getLevel(d.peakFiveHourPct, thresholds.fiveHourPct),
    levelQu: getLevel(d.qu, thresholds.qu),
    levelTokens: getLevel(d.totalTokens, thresholds.tokens),
    levelSteps: getLevel(d.steps, thresholds.steps),
  }));

  const todayEntry = rawDays.find((d) => d.date === todayDate);
  const today = todayEntry
    ? {
        date: todayEntry.date,
        qu: todayEntry.qu,
        weeklyPct: todayEntry.weeklyPct,
        fiveHourPct: todayEntry.fiveHourPct,
        peakFiveHourPct: todayEntry.peakFiveHourPct,
        steps: todayEntry.steps,
        inputTokens: todayEntry.inputTokens,
        cacheReadTokens: todayEntry.cacheReadTokens,
        outputTokens: todayEntry.outputTokens,
        totalTokens: todayEntry.totalTokens,
      }
    : {
        date: todayDate,
        qu: 0,
        weeklyPct: 0,
        fiveHourPct: 0,
        peakFiveHourPct: 0,
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };

  const { currentStreak, longestStreak } = computeStreaks(activeDatesSorted, todayDate);
  const totalTokens = totalInput + totalCache + totalOutput;
  const cacheDenom = totalInput + totalCache;

  const models = buildModelBreakdown(events, totalQu, geminiLimits.weeklyLimitQu, otherLimits.weeklyLimitQu);
  const metadata = parsedData.metadata || {};

  return {
    generatedAt: new Date(nowMs).toISOString(),
    timezone: tz,
    dataDir: options.dataDir || '',
    scan: parsedData.scan || {
      filesScanned: 0,
      cacheHits: 0,
      cacheMisses: 0,
      totalEvents: 0,
      durationMs: 0,
      dbAvailable: false,
      conversationCount: 0,
    },
    settings: {
      planPreset: settings.planPreset,
      fiveHourLimitQu: geminiLimits.fiveHourLimitQu,
      weeklyLimitQu: geminiLimits.weeklyLimitQu,
      otherFiveHourLimitQu: otherLimits.fiveHourLimitQu,
      otherWeeklyLimitQu: otherLimits.weeklyLimitQu,
      weeklyMode,
      weeklyResetDay: settings.weeklyResetDay,
      weeklyResetHour: settings.weeklyResetHour,
      timezone: tz,
      modelWeights: { ...DEFAULT_MODEL_WEIGHTS, ...(settings.modelWeights || {}) },
      lastCalibratedAt: settings.lastCalibratedAt || null,
      calibratedFiveHour: Boolean(settings.calibratedFiveHour),
      calibratedWeekly: Boolean(settings.calibratedWeekly),
      calibratedOtherFiveHour: Boolean(settings.calibratedOtherFiveHour),
      calibratedOtherWeekly: Boolean(settings.calibratedOtherWeekly),
      lastCalibratedOtherAt: settings.lastCalibratedOtherAt || null,
      pools: {
        gemini: {
          fiveHourLimitQu: geminiLimits.fiveHourLimitQu,
          weeklyLimitQu: geminiLimits.weeklyLimitQu,
          calibratedFiveHour: Boolean(settings.calibratedFiveHour),
          calibratedWeekly: Boolean(settings.calibratedWeekly),
          lastCalibratedAt: settings.lastCalibratedAt || null,
        },
        other: {
          fiveHourLimitQu: otherLimits.fiveHourLimitQu,
          weeklyLimitQu: otherLimits.weeklyLimitQu,
          calibratedFiveHour: Boolean(settings.calibratedOtherFiveHour),
          calibratedWeekly: Boolean(settings.calibratedOtherWeekly),
          lastCalibratedAt: settings.lastCalibratedOtherAt || null,
        },
      },
    },
    filter: { pool: poolFilter, model: modelFilter },
    pools,
    availableModels,
    fiveHour: {
      usedQu: round(fhQu, 3),
      limitQu: fiveHourLimitQu,
      usedPct: fhUsedPct,
      remainingPct: fhRemainingPct,
      steps: fhSteps,
      inputTokens: fhInput,
      cacheReadTokens: fhCache,
      outputTokens: fhOutput,
      totalTokens: fhInput + fhCache + fhOutput,
      nextRecoveryInSeconds: Math.round(nextRecoveryMs / 1000),
      nextRecoveryAt,
      peakHistoricalQu: peaks5h.peakQu,
      peakHistoricalAt: peaks5h.peakAt,
      windowStartAt: new Date(fiveHourStartMs).toISOString(),
      windowEndAt: new Date(fiveHourEndMs).toISOString(),
      buckets,
    },
    weekly: {
      mode: weeklyMode,
      usedQu: round(wkQu, 3),
      limitQu: weeklyLimitQu,
      usedPct: wkUsedPct,
      remainingPct: wkRemainingPct,
      steps: wkSteps,
      inputTokens: wkInput,
      cacheReadTokens: wkCache,
      outputTokens: wkOutput,
      totalTokens: wkInput + wkCache + wkOutput,
      dailyAverageQu,
      dailyAveragePct,
      projected7dPct,
      peakHistoricalQu: peaks7d.peakQu,
      peakHistoricalAt: peaks7d.peakAt,
      windowStartAt: new Date(weeklyStartMs).toISOString(),
      windowEndAt: new Date(weeklyEndMs).toISOString(),
      nextResetAt: weeklyNextResetAt,
      dailySeries,
    },
    today,
    totals: {
      activeDays: activeDatesSorted.length,
      currentStreak,
      longestStreak,
      steps: totalSteps,
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      outputTokens: totalOutput,
      totalTokens,
      totalQu: round(totalQu, 3),
      cacheHitRate: cacheDenom > 0 ? round((totalCache / cacheDenom) * 100, 2) : 0,
      firstDate: activeDatesSorted[0] || null,
      lastDate: activeDatesSorted[activeDatesSorted.length - 1] || null,
    },
    heatmap: {
      thresholds,
      days: heatmapDays,
    },
    models,
    topConversations: {
      last7d: buildConversationList(last7dEvents, metadata, geminiLimits, otherLimits, tzCtx, 15),
      allTime: buildConversationList(events, metadata, geminiLimits, otherLimits, tzCtx, 15),
    },
  };
}

function computeSliceDayPeak5h(slice, dayStartMs, dayEndMs) {
  let peak5hQu = 0;
  let left = 0;
  let sum = 0;
  for (let right = 0; right < slice.length; right += 1) {
    const ev = slice[right];
    sum += ev.qu;
    while (left <= right && ev.tsMs - slice[left].tsMs > FIVE_HOUR_MS) {
      sum -= slice[left].qu;
      left += 1;
    }
    if (sum < 0) sum = 0;
    if (ev.tsMs >= dayStartMs && ev.tsMs < dayEndMs && sum > peak5hQu) {
      peak5hQu = sum;
    }
  }
  return peak5hQu;
}

export function buildDayDetail(parsedData, settings, options = {}) {
  const tz = isValidTimezone(options.timezone)
    ? options.timezone
    : isValidTimezone(settings.timezone)
      ? settings.timezone
      : 'UTC';
  const tzCtx = getTzContext(tz);
  const poolFilter = options.pool === 'gemini' || options.pool === 'other' ? options.pool : 'all';
  let modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';
  if (modelFilter !== 'all' && poolFilter !== 'all' && classifyQuotaPool(modelFilter) !== poolFilter) {
    modelFilter = 'all';
  }
  const dateStr = String(options.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid date format: "${dateStr}". Expected YYYY-MM-DD.`);
  }

  const allEvents = getFlattenedEvents(parsedData, settings);
  const isAllView = poolFilter === 'all' && modelFilter === 'all';
  const geminiLimits = poolFilter !== 'other' ? getEffectiveLimits(allEvents, settings, null, 'gemini') : null;
  const otherLimits = poolFilter !== 'gemini' ? getEffectiveLimits(allEvents, settings, null, 'other') : null;
  const activeLimitPool =
    poolFilter === 'other' || (modelFilter !== 'all' && classifyQuotaPool(modelFilter) === 'other')
      ? 'other'
      : 'gemini';
  const { fiveHourLimitQu, weeklyLimitQu } = activeLimitPool === 'other' ? otherLimits : geminiLimits;

  const [y, m, d] = dateStr.split('-').map(Number);
  const nextDateStr = shiftDateString(dateStr, 1);
  const [ny, nm, nd] = nextDateStr.split('-').map(Number);
  const dayStartMs = zonedLocalToUtcMs(y, m, d, 0, 0, tz);
  const dayEndMs = zonedLocalToUtcMs(ny, nm, nd, 0, 0, tz);

  // Binary search O(log N + K_day) instead of scanning all history
  const winStartIdx = lowerBoundTs(allEvents, dayStartMs - FIVE_HOUR_MS);
  const dayEndIdx = lowerBoundTs(allEvents, dayEndMs);

  const hours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}:00`,
    qu: 0,
    geminiQu: 0,
    otherQu: 0,
    fiveHourPct: 0,
    weeklyPct: 0,
    steps: 0,
    totalTokens: 0,
  }));

  const windowSlice = [];
  for (let i = winStartIdx; i < dayEndIdx; i += 1) {
    const ev = allEvents[i];
    const evPool = ev.pool || classifyQuotaPool(ev.model);
    if (poolFilter !== 'all' && evPool !== poolFilter) continue;
    if (modelFilter === 'all' || ev.model === modelFilter) {
      windowSlice.push(ev);
    }
  }

  let peakFiveHourPct;
  if (isAllView) {
    const gemSlice = [];
    const othSlice = [];
    for (let i = 0; i < windowSlice.length; i += 1) {
      const ev = windowSlice[i];
      if ((ev.pool || classifyQuotaPool(ev.model)) === 'other') othSlice.push(ev);
      else gemSlice.push(ev);
    }
    const gemPeak5hQu = computeSliceDayPeak5h(gemSlice, dayStartMs, dayEndMs);
    const othPeak5hQu = computeSliceDayPeak5h(othSlice, dayStartMs, dayEndMs);
    peakFiveHourPct = round(
      Math.max(
        (gemPeak5hQu / geminiLimits.fiveHourLimitQu) * 100,
        (othPeak5hQu / otherLimits.fiveHourLimitQu) * 100
      ),
      2
    );
  } else {
    const peak5hQuForDay = computeSliceDayPeak5h(windowSlice, dayStartMs, dayEndMs);
    peakFiveHourPct = round((peak5hQuForDay / fiveHourLimitQu) * 100, 2);
  }

  const dayEvents = [];
  let qu = 0;
  let gemQu = 0;
  let othQu = 0;
  let steps = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;

  for (let i = 0; i < windowSlice.length; i += 1) {
    const ev = windowSlice[i];
    if (ev.tsMs >= dayStartMs && ev.tsMs < dayEndMs) {
      const isOtherEv = (ev.pool || classifyQuotaPool(ev.model)) === 'other';
      dayEvents.push(ev);
      qu += ev.qu;
      if (isOtherEv) othQu += ev.qu;
      else gemQu += ev.qu;
      steps += ev.steps;
      inputTokens += ev.inputTokens;
      cacheReadTokens += ev.cacheReadTokens;
      outputTokens += ev.outputTokens;
      const lp = getLocalPartsCtx(ev.tsMs, tzCtx);
      const h = hours[lp.hour];
      h.qu += ev.qu;
      if (isOtherEv) h.otherQu += ev.qu;
      else h.geminiQu += ev.qu;
      h.steps += ev.steps;
      h.totalTokens += ev.totalTokens;
    }
  }

  for (let i = 0; i < 24; i += 1) {
    const h = hours[i];
    const hGemQu = h.geminiQu;
    const hOthQu = h.otherQu;
    h.qu = round(h.qu, 3);
    h.geminiQu = round(hGemQu, 3);
    h.otherQu = round(hOthQu, 3);
    if (isAllView) {
      h.fiveHourPct = round(
        Math.max(
          (hGemQu / geminiLimits.fiveHourLimitQu) * 100,
          (hOthQu / otherLimits.fiveHourLimitQu) * 100
        ),
        2
      );
      h.weeklyPct = round(
        Math.max(
          (hGemQu / geminiLimits.weeklyLimitQu) * 100,
          (hOthQu / otherLimits.weeklyLimitQu) * 100
        ),
        2
      );
    } else {
      h.fiveHourPct = round((h.qu / fiveHourLimitQu) * 100, 2);
      h.weeklyPct = round((h.qu / weeklyLimitQu) * 100, 2);
    }
  }

  const dow = getDateDow(dateStr);
  const weekday = WEEKDAY_LABELS_ZH[dow] || '';

  const totalsObj = {
    qu: round(qu, 3),
    weeklyPct: isAllView
      ? round(
          Math.max(
            (gemQu / geminiLimits.weeklyLimitQu) * 100,
            (othQu / otherLimits.weeklyLimitQu) * 100
          ),
          2
        )
      : round((qu / weeklyLimitQu) * 100, 2),
    fiveHourPct: isAllView
      ? round(
          Math.max(
            (gemQu / geminiLimits.fiveHourLimitQu) * 100,
            (othQu / otherLimits.fiveHourLimitQu) * 100
          ),
          2
        )
      : round((qu / fiveHourLimitQu) * 100, 2),
    peakFiveHourPct,
    steps,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
  };
  if (isAllView) {
    totalsObj.geminiQu = round(gemQu, 3);
    totalsObj.otherQu = round(othQu, 3);
    totalsObj.geminiWeeklyPct = round((gemQu / geminiLimits.weeklyLimitQu) * 100, 2);
    totalsObj.otherWeeklyPct = round((othQu / otherLimits.weeklyLimitQu) * 100, 2);
  }

  const gemLimForBreakdown = geminiLimits || otherLimits;
  const othLimForBreakdown = otherLimits || geminiLimits;

  return {
    date: dateStr,
    weekday,
    pool: poolFilter,
    model: modelFilter,
    totals: totalsObj,
    hours,
    models: buildModelBreakdown(dayEvents, qu, gemLimForBreakdown.weeklyLimitQu, othLimForBreakdown.weeklyLimitQu),
    conversations: buildConversationList(
      dayEvents,
      parsedData.metadata || {},
      gemLimForBreakdown,
      othLimForBreakdown,
      tzCtx,
      15
    ),
  };
}

export function applyCalibration(
  currentSettings,
  input,
  currentFiveHourUsedQu,
  currentWeeklyUsedQu,
  peak5hQu,
  peak7dQu,
  otherMetrics = null
) {
  const next = {
    ...currentSettings,
    modelWeights: { ...DEFAULT_MODEL_WEIGHTS, ...(currentSettings.modelWeights || {}) },
  };
  const warnings = [];
  const changes = [];
  const nowIso = new Date().toISOString();
  const targetPool = input.pool === 'other' ? 'other' : 'gemini';

  const applyManualLimit = (poolId, windowKind, rawVal) => {
    const val = Number(rawVal);
    const poolLabel = poolId === 'other' ? '其他模型池' : 'Gemini 池';
    const winLabel = windowKind === '5h' ? '5 小时上限' : '周额度上限';
    if (!Number.isFinite(val) || val <= 0) {
      warnings.push(`${poolLabel}${winLabel}必须为大于 0 的数字，已忽略。`);
      return;
    }
    const rounded = round(val, 2);
    if (poolId === 'other') {
      if (windowKind === '5h') {
        next.otherFiveHourLimitQu = rounded;
        next.calibratedOtherFiveHour = true;
      } else {
        next.otherWeeklyLimitQu = rounded;
        next.calibratedOtherWeekly = true;
      }
      next.lastCalibratedOtherAt = nowIso;
    } else {
      if (windowKind === '5h') {
        next.fiveHourLimitQu = rounded;
        next.calibratedFiveHour = true;
      } else {
        next.weeklyLimitQu = rounded;
        next.calibratedWeekly = true;
      }
      next.lastCalibratedAt = nowIso;
    }
    next.planPreset = 'custom';
    changes.push(`${poolLabel}${winLabel}已手动设为 ${rounded} QU`);
  };

  const applyObservedRemaining = (poolId, windowKind, rawRem, usedQu) => {
    const rem = Number(rawRem);
    const poolLabel = poolId === 'other' ? '其他模型池' : 'Gemini 池';
    const winLabel = windowKind === '5h' ? '5 小时' : '周额度';
    if (!Number.isFinite(rem) || rem < 0 || rem > 100) {
      warnings.push(`${poolLabel} ${winLabel}剩余百分比必须在 0 到 100 之间，已忽略。`);
      return;
    }
    const usedPct = 100 - rem;
    const currentLimit =
      poolId === 'other'
        ? windowKind === '5h'
          ? next.otherFiveHourLimitQu
          : next.otherWeeklyLimitQu
        : windowKind === '5h'
          ? next.fiveHourLimitQu
          : next.weeklyLimitQu;
    if (usedQu >= 0.05 && usedPct >= 0.5) {
      const nextLimit = round(usedQu / (usedPct / 100), 2);
      if (poolId === 'other') {
        if (windowKind === '5h') {
          next.otherFiveHourLimitQu = nextLimit;
          next.calibratedOtherFiveHour = true;
        } else {
          next.otherWeeklyLimitQu = nextLimit;
          next.calibratedOtherWeekly = true;
        }
        next.lastCalibratedOtherAt = nowIso;
      } else {
        if (windowKind === '5h') {
          next.fiveHourLimitQu = nextLimit;
          next.calibratedFiveHour = true;
        } else {
          next.weeklyLimitQu = nextLimit;
          next.calibratedWeekly = true;
        }
        next.lastCalibratedAt = nowIso;
      }
      next.planPreset = 'custom';
      changes.push(
        `${poolLabel}${winLabel}上限已校准为 ${nextLimit} QU（依据当前 ${round(usedQu, 3)} QU ≈ 已用 ${round(usedPct, 2)}%）`
      );
    } else {
      warnings.push(
        `${poolLabel}当前 ${winLabel}窗口消耗过低（${round(usedQu, 3)} QU，目标已用 ${round(usedPct, 2)}%），无法可靠反推上限，已保留原值 ${currentLimit} QU。`
      );
    }
  };

  if (input.timezone !== undefined) {
    if (isValidTimezone(input.timezone)) {
      next.timezone = input.timezone;
      changes.push(`时区已设为 ${input.timezone}`);
    } else {
      warnings.push(`无效时区 "${input.timezone}"，已保留原设置 ${next.timezone}。`);
    }
  }

  if (input.weeklyMode === 'rolling7d' || input.weeklyMode === 'fixedWeekly') {
    next.weeklyMode = input.weeklyMode;
    changes.push(`周统计模式已设为 ${input.weeklyMode === 'fixedWeekly' ? '固定周重置' : '滚动 7 天'}`);
  }

  if (input.weeklyResetDay !== undefined) {
    const d = Number(input.weeklyResetDay);
    if (Number.isInteger(d) && d >= 0 && d <= 6) {
      next.weeklyResetDay = d;
      changes.push(`周重置日已设为 ${WEEKDAY_LABELS_ZH[d]}`);
    }
  }

  if (input.weeklyResetHour !== undefined) {
    const h = Number(input.weeklyResetHour);
    if (Number.isInteger(h) && h >= 0 && h <= 23) {
      next.weeklyResetHour = h;
      changes.push(`周重置小时已设为 ${String(h).padStart(2, '0')}:00`);
    }
  }

  if (input.modelWeights && typeof input.modelWeights === 'object') {
    for (const key of Object.keys(DEFAULT_MODEL_WEIGHTS)) {
      if (input.modelWeights[key] !== undefined) {
        const val = Number(input.modelWeights[key]);
        if (Number.isFinite(val) && val > 0 && val <= 20) {
          next.modelWeights[key] = round(val, 3);
        }
      }
    }
    changes.push('模型权重已更新');
  }

  if (input.planPreset) {
    const rawPreset = input.planPreset === 'ultra' ? 'ultra5x' : input.planPreset;
    if (['free', 'pro', 'ultra5x', 'ultra20x', 'auto', 'custom'].includes(rawPreset)) {
      next.planPreset = rawPreset;
      if (PLAN_PRESETS[rawPreset]) {
        next.fiveHourLimitQu = PLAN_PRESETS[rawPreset].fiveHourLimitQu;
        next.weeklyLimitQu = PLAN_PRESETS[rawPreset].weeklyLimitQu;
        next.otherFiveHourLimitQu = OTHER_PLAN_PRESETS[rawPreset].fiveHourLimitQu;
        next.otherWeeklyLimitQu = OTHER_PLAN_PRESETS[rawPreset].weeklyLimitQu;
        next.calibratedFiveHour = false;
        next.calibratedWeekly = false;
        next.calibratedOtherFiveHour = false;
        next.calibratedOtherWeekly = false;
        changes.push(`套餐预设已切换为 ${rawPreset}（Gemini ${next.fiveHourLimitQu}/${next.weeklyLimitQu} QU · 其他 ${next.otherFiveHourLimitQu}/${next.otherWeeklyLimitQu} QU）`);
      } else if (rawPreset === 'auto') {
        next.fiveHourLimitQu = Math.max(5, Math.round((Number(peak5hQu) || 0) * 1.15));
        next.weeklyLimitQu = Math.max(20, Math.round((Number(peak7dQu) || 0) * 1.15));
        next.otherFiveHourLimitQu = Math.max(2, Math.round((Number(otherMetrics?.peak5hQu) || 0) * 1.15));
        next.otherWeeklyLimitQu = Math.max(8, Math.round((Number(otherMetrics?.peak7dQu) || 0) * 1.15));
        next.calibratedFiveHour = false;
        next.calibratedWeekly = false;
        next.calibratedOtherFiveHour = false;
        next.calibratedOtherWeekly = false;
        changes.push(
          `已切换为自动估算预设（Gemini ${next.fiveHourLimitQu}/${next.weeklyLimitQu} QU · 其他 ${next.otherFiveHourLimitQu}/${next.otherWeeklyLimitQu} QU）`
        );
      } else {
        changes.push('套餐预设已切换为 custom');
      }
    }
  }

  if (input.fiveHourLimitQu !== undefined) {
    applyManualLimit(targetPool, '5h', input.fiveHourLimitQu);
  }
  if (input.weeklyLimitQu !== undefined) {
    applyManualLimit(targetPool, 'wk', input.weeklyLimitQu);
  }
  if (input.otherFiveHourLimitQu !== undefined) {
    applyManualLimit('other', '5h', input.otherFiveHourLimitQu);
  }
  if (input.otherWeeklyLimitQu !== undefined) {
    applyManualLimit('other', 'wk', input.otherWeeklyLimitQu);
  }

  const targetFhUsed = targetPool === 'other' ? (otherMetrics ? otherMetrics.fiveHourUsedQu : 0) : currentFiveHourUsedQu;
  const targetWkUsed = targetPool === 'other' ? (otherMetrics ? otherMetrics.weeklyUsedQu : 0) : currentWeeklyUsedQu;
  if (input.observedFiveHourRemainingPct !== undefined) {
    applyObservedRemaining(targetPool, '5h', input.observedFiveHourRemainingPct, targetFhUsed);
  }
  if (input.observedWeeklyRemainingPct !== undefined) {
    applyObservedRemaining(targetPool, 'wk', input.observedWeeklyRemainingPct, targetWkUsed);
  }
  if (input.observedOtherFiveHourRemainingPct !== undefined) {
    applyObservedRemaining('other', '5h', input.observedOtherFiveHourRemainingPct, otherMetrics?.fiveHourUsedQu ?? 0);
  }
  if (input.observedOtherWeeklyRemainingPct !== undefined) {
    applyObservedRemaining('other', 'wk', input.observedOtherWeeklyRemainingPct, otherMetrics?.weeklyUsedQu ?? 0);
  }

  const message =
    changes.length > 0
      ? changes.join('；')
      : warnings.length > 0
        ? '未应用新的额度上限修改，请查看警告信息。'
        : '设置已确认（无变更）。';

  return {
    settings: next,
    warnings,
    message,
  };
}
