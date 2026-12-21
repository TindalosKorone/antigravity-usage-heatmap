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

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const tzContextCache = new Map();
const modelFamilyCache = new Map();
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
        const weight = getModelWeight(model, weights);
        mm = { family, weight };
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

function buildConversationList(events, metadata, fiveHourLimitQu, weeklyLimitQu, tzCtx, limit = 15) {
  const byRoot = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let entry = byRoot.get(ev.rootId);
    if (!entry) {
      entry = {
        id: ev.rootId,
        steps: 0,
        qu: 0,
        totalTokens: 0,
        lastTsMs: ev.tsMs,
        subagents: new Set(),
      };
      byRoot.set(ev.rootId, entry);
    }
    entry.steps += ev.steps;
    entry.qu += ev.qu;
    entry.totalTokens += ev.totalTokens;
    if (ev.tsMs > entry.lastTsMs) entry.lastTsMs = ev.tsMs;
    if (ev.isSubagent) entry.subagents.add(ev.convId);
  }

  const list = [];
  for (const entry of byRoot.values()) {
    const meta = metadata[entry.id] || {};
    const title = meta.title || entry.id.slice(0, 8);
    const lastModifiedAt = meta.lastModifiedAt || new Date(entry.lastTsMs).toISOString();
    list.push({
      id: entry.id,
      title,
      date: getLocalDateStr(entry.lastTsMs, tzCtx),
      lastModifiedAt,
      projectId: meta.projectId || '',
      steps: entry.steps,
      qu: round(entry.qu, 3),
      weeklyPct: round((entry.qu / weeklyLimitQu) * 100, 2),
      fiveHourPct: round((entry.qu / fiveHourLimitQu) * 100, 2),
      totalTokens: entry.totalTokens,
      subagentCount: entry.subagents.size,
    });
  }

  list.sort((a, b) => b.qu - a.qu);
  return list.slice(0, limit);
}

function buildModelBreakdown(events, totalQu, weeklyLimitQu) {
  const byModel = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let m = byModel.get(ev.model);
    if (!m) {
      m = {
        id: ev.model,
        family: ev.family,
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
    models.push({
      id: m.id,
      family: m.family,
      label: m.label,
      weight: m.weight,
      steps: m.steps,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      outputTokens: m.outputTokens,
      totalTokens: m.totalTokens,
      qu: round(m.qu, 3),
      sharePct: totalQu > 0 ? round((m.qu / totalQu) * 100, 2) : 0,
      weeklyPct: round((m.qu / weeklyLimitQu) * 100, 2),
      cacheHitRate: denom > 0 ? round((m.cacheReadTokens / denom) * 100, 2) : 0,
    });
  }
  models.sort((a, b) => b.qu - a.qu);
  return models;
}

export function getEffectiveLimits(allEvents, settings, precomputedPeaks = null) {
  let fiveHourLimitQu = Number(settings.fiveHourLimitQu) > 0 ? Number(settings.fiveHourLimitQu) : 25;
  let weeklyLimitQu = Number(settings.weeklyLimitQu) > 0 ? Number(settings.weeklyLimitQu) : 100;
  let allPeak5hQu = precomputedPeaks?.peaks5h?.peakQu ?? 0;
  let allPeak7dQu = precomputedPeaks?.peaks7d?.peakQu ?? 0;

  if (settings.planPreset === 'auto') {
    const peaks5h = precomputedPeaks?.peaks5h || computeSlidingWindowPeaks(allEvents, FIVE_HOUR_MS, null);
    const peaks7d = precomputedPeaks?.peaks7d || computeSlidingWindowPeaks(allEvents, SEVEN_DAYS_MS, null);
    allPeak5hQu = peaks5h.peakQu;
    allPeak7dQu = peaks7d.peakQu;
    fiveHourLimitQu = Math.max(5, Math.round(allPeak5hQu * 1.15));
    weeklyLimitQu = Math.max(20, Math.round(allPeak7dQu * 1.15));
  }

  return {
    fiveHourLimitQu: round(fiveHourLimitQu, 2),
    weeklyLimitQu: round(weeklyLimitQu, 2),
    allPeak5hQu,
    allPeak7dQu,
  };
}

export function computeCalibrationMetrics(parsedData, settings, nowMs = Date.now(), needPeaks = false) {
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

  let fiveHourUsedQu = 0;
  let weeklyUsedQu = 0;
  for (let i = startIdx; i < allEvents.length; i += 1) {
    const ev = allEvents[i];
    if (ev.tsMs > nowMs && ev.tsMs > weeklyEndMs) break;
    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= nowMs) {
      fiveHourUsedQu += ev.qu;
    }
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
      weeklyUsedQu += ev.qu;
    }
  }

  let peak5hQu = 0;
  let peak7dQu = 0;
  if (needPeaks) {
    peak5hQu = computeSlidingWindowPeaks(allEvents, FIVE_HOUR_MS, null).peakQu;
    peak7dQu = computeSlidingWindowPeaks(allEvents, SEVEN_DAYS_MS, null).peakQu;
  }

  return {
    fiveHourUsedQu: round(fiveHourUsedQu, 3),
    weeklyUsedQu: round(weeklyUsedQu, 3),
    peak5hQu,
    peak7dQu,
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
  const modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';

  const allEvents = getFlattenedEvents(parsedData, settings);

  // Available models from all events
  const modelSummaryMap = new Map();
  let allTotalQu = 0;
  let allTotalSteps = 0;
  for (let i = 0; i < allEvents.length; i += 1) {
    const ev = allEvents[i];
    allTotalQu += ev.qu;
    allTotalSteps += ev.steps;
    let entry = modelSummaryMap.get(ev.model);
    if (!entry) {
      entry = {
        id: ev.model,
        label: formatModelLabel(ev.model),
        family: ev.family,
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

  const availableModels = [
    {
      id: 'all',
      label: '全部模型',
      family: 'all',
      weight: 1,
      steps: allTotalSteps,
      qu: round(allTotalQu, 3),
    },
    ...modelListSorted,
  ];

  // Filtered events
  const events =
    modelFilter === 'all' ? allEvents : allEvents.filter((ev) => ev.model === modelFilter);

  const todayDate = getLocalDateStr(nowMs, tzCtx);

  // Sliding window peaks (filtered); reuse when unfiltered so auto preset does zero duplicate work
  const peaks5h = computeSlidingWindowPeaks(events, FIVE_HOUR_MS, tzCtx);
  const peaks7d = computeSlidingWindowPeaks(events, SEVEN_DAYS_MS, null);
  const { fiveHourLimitQu, weeklyLimitQu } = getEffectiveLimits(
    allEvents,
    settings,
    modelFilter === 'all' ? { peaks5h, peaks7d } : null
  );

  // 5-hour current window
  const fiveHourStartMs = nowMs - FIVE_HOUR_MS;
  const fiveHourEndMs = nowMs;
  const bucketCount = 30;
  const bucketMs = FIVE_HOUR_MS / bucketCount; // 10 minutes
  const buckets = Array.from({ length: bucketCount }, (_, idx) => {
    const startMs = fiveHourStartMs + idx * bucketMs;
    return {
      startAt: new Date(startMs).toISOString(),
      label: formatLocalHHMM(startMs, tz),
      qu: 0,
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

  const dailySeriesMap = new Map();
  for (const d of dailySeriesDates) {
    dailySeriesMap.set(d, { date: d, label: d.slice(5), qu: 0, pct: 0, steps: 0 });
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
      };
      dayMap.set(lp.date, day);
    }
    day.steps += ev.steps;
    day.inputTokens += ev.inputTokens;
    day.cacheReadTokens += ev.cacheReadTokens;
    day.outputTokens += ev.outputTokens;
    day.totalTokens += ev.totalTokens;
    day.qu += ev.qu;

    const ds = dailySeriesMap.get(lp.date);
    if (ds) {
      ds.qu += ev.qu;
      ds.steps += ev.steps;
    }
  }

  for (let i = 0; i < buckets.length; i += 1) {
    buckets[i].qu = round(buckets[i].qu, 4);
    buckets[i].pct = round((buckets[i].qu / fiveHourLimitQu) * 100, 2);
  }

  const dailySeries = dailySeriesDates.map((d) => {
    const item = dailySeriesMap.get(d);
    return {
      date: item.date,
      label: item.label,
      qu: round(item.qu, 3),
      pct: round((item.qu / weeklyLimitQu) * 100, 2),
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

  const models = buildModelBreakdown(events, totalQu, weeklyLimitQu);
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
      fiveHourLimitQu,
      weeklyLimitQu,
      weeklyMode,
      weeklyResetDay: settings.weeklyResetDay,
      weeklyResetHour: settings.weeklyResetHour,
      timezone: tz,
      modelWeights: { ...DEFAULT_MODEL_WEIGHTS, ...(settings.modelWeights || {}) },
      lastCalibratedAt: settings.lastCalibratedAt || null,
      calibratedFiveHour: Boolean(settings.calibratedFiveHour),
      calibratedWeekly: Boolean(settings.calibratedWeekly),
    },
    filter: { model: modelFilter },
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
      last7d: buildConversationList(last7dEvents, metadata, fiveHourLimitQu, weeklyLimitQu, tzCtx, 15),
      allTime: buildConversationList(events, metadata, fiveHourLimitQu, weeklyLimitQu, tzCtx, 15),
    },
  };
}

export function buildDayDetail(parsedData, settings, options = {}) {
  const tz = isValidTimezone(options.timezone)
    ? options.timezone
    : isValidTimezone(settings.timezone)
      ? settings.timezone
      : 'UTC';
  const tzCtx = getTzContext(tz);
  const modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';
  const dateStr = String(options.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid date format: "${dateStr}". Expected YYYY-MM-DD.`);
  }

  const allEvents = getFlattenedEvents(parsedData, settings);
  const { fiveHourLimitQu, weeklyLimitQu } = getEffectiveLimits(allEvents, settings);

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
    fiveHourPct: 0,
    weeklyPct: 0,
    steps: 0,
    totalTokens: 0,
  }));

  const windowSlice = [];
  for (let i = winStartIdx; i < dayEndIdx; i += 1) {
    const ev = allEvents[i];
    if (modelFilter === 'all' || ev.model === modelFilter) {
      windowSlice.push(ev);
    }
  }

  // Sliding 5h peak solely across [dayStartMs - 5h, dayEndMs)
  let peak5hQuForDay = 0;
  let left = 0;
  let sum = 0;
  const dayEvents = [];
  let qu = 0;
  let steps = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;

  for (let right = 0; right < windowSlice.length; right += 1) {
    const ev = windowSlice[right];
    sum += ev.qu;
    while (left <= right && ev.tsMs - windowSlice[left].tsMs > FIVE_HOUR_MS) {
      sum -= windowSlice[left].qu;
      left += 1;
    }
    if (sum < 0) sum = 0;
    if (ev.tsMs >= dayStartMs && ev.tsMs < dayEndMs) {
      if (sum > peak5hQuForDay) peak5hQuForDay = sum;
      dayEvents.push(ev);
      qu += ev.qu;
      steps += ev.steps;
      inputTokens += ev.inputTokens;
      cacheReadTokens += ev.cacheReadTokens;
      outputTokens += ev.outputTokens;
      const lp = getLocalPartsCtx(ev.tsMs, tzCtx);
      const h = hours[lp.hour];
      h.qu += ev.qu;
      h.steps += ev.steps;
      h.totalTokens += ev.totalTokens;
    }
  }

  for (let i = 0; i < 24; i += 1) {
    const h = hours[i];
    h.qu = round(h.qu, 3);
    h.fiveHourPct = round((h.qu / fiveHourLimitQu) * 100, 2);
    h.weeklyPct = round((h.qu / weeklyLimitQu) * 100, 2);
  }

  const dow = getDateDow(dateStr);
  const weekday = WEEKDAY_LABELS_ZH[dow] || '';

  return {
    date: dateStr,
    weekday,
    model: modelFilter,
    totals: {
      qu: round(qu, 3),
      weeklyPct: round((qu / weeklyLimitQu) * 100, 2),
      fiveHourPct: round((qu / fiveHourLimitQu) * 100, 2),
      peakFiveHourPct: round((peak5hQuForDay / fiveHourLimitQu) * 100, 2),
      steps,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      totalTokens: inputTokens + cacheReadTokens + outputTokens,
    },
    hours,
    models: buildModelBreakdown(dayEvents, qu, weeklyLimitQu),
    conversations: buildConversationList(
      dayEvents,
      parsedData.metadata || {},
      fiveHourLimitQu,
      weeklyLimitQu,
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
  peak7dQu
) {
  const next = {
    ...currentSettings,
    modelWeights: { ...DEFAULT_MODEL_WEIGHTS, ...(currentSettings.modelWeights || {}) },
  };
  const warnings = [];
  const changes = [];
  const nowIso = new Date().toISOString();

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
        next.calibratedFiveHour = false;
        next.calibratedWeekly = false;
        changes.push(`套餐预设已切换为 ${rawPreset}`);
      } else if (rawPreset === 'auto') {
        next.fiveHourLimitQu = Math.max(5, Math.round((Number(peak5hQu) || 0) * 1.15));
        next.weeklyLimitQu = Math.max(20, Math.round((Number(peak7dQu) || 0) * 1.15));
        next.calibratedFiveHour = false;
        next.calibratedWeekly = false;
        changes.push(`已切换为自动估算预设 (${next.fiveHourLimitQu} / ${next.weeklyLimitQu} QU)`);
      } else {
        changes.push('套餐预设已切换为 custom');
      }
    }
  }

  if (input.fiveHourLimitQu !== undefined) {
    const val = Number(input.fiveHourLimitQu);
    if (Number.isFinite(val) && val > 0) {
      next.fiveHourLimitQu = round(val, 2);
      next.planPreset = 'custom';
      next.calibratedFiveHour = true;
      next.lastCalibratedAt = nowIso;
      changes.push(`5 小时上限已手动设为 ${next.fiveHourLimitQu} QU`);
    } else {
      warnings.push('5 小时上限必须为大于 0 的数字，已忽略。');
    }
  }

  if (input.weeklyLimitQu !== undefined) {
    const val = Number(input.weeklyLimitQu);
    if (Number.isFinite(val) && val > 0) {
      next.weeklyLimitQu = round(val, 2);
      next.planPreset = 'custom';
      next.calibratedWeekly = true;
      next.lastCalibratedAt = nowIso;
      changes.push(`周额度上限已手动设为 ${next.weeklyLimitQu} QU`);
    } else {
      warnings.push('周额度上限必须为大于 0 的数字，已忽略。');
    }
  }

  if (input.observedFiveHourRemainingPct !== undefined) {
    const rem = Number(input.observedFiveHourRemainingPct);
    if (!Number.isFinite(rem) || rem < 0 || rem > 100) {
      warnings.push('observedFiveHourRemainingPct 必须在 0 到 100 之间，已忽略。');
    } else {
      const usedPct = 100 - rem;
      if (currentFiveHourUsedQu >= 0.05 && usedPct >= 0.5) {
        next.fiveHourLimitQu = round(currentFiveHourUsedQu / (usedPct / 100), 2);
        next.calibratedFiveHour = true;
        next.lastCalibratedAt = nowIso;
        next.planPreset = 'custom';
        changes.push(
          `5 小时上限已校准为 ${next.fiveHourLimitQu} QU（依据当前 ${round(currentFiveHourUsedQu, 3)} QU ≈ 已用 ${round(usedPct, 2)}%）`
        );
      } else {
        warnings.push(
          `当前 5 小时窗口消耗过低（${round(currentFiveHourUsedQu, 3)} QU，目标已用 ${round(usedPct, 2)}%），无法可靠反推上限，已保留原值 ${next.fiveHourLimitQu} QU。`
        );
      }
    }
  }

  if (input.observedWeeklyRemainingPct !== undefined) {
    const rem = Number(input.observedWeeklyRemainingPct);
    if (!Number.isFinite(rem) || rem < 0 || rem > 100) {
      warnings.push('observedWeeklyRemainingPct 必须在 0 到 100 之间，已忽略。');
    } else {
      const usedPct = 100 - rem;
      if (currentWeeklyUsedQu >= 0.05 && usedPct >= 0.5) {
        next.weeklyLimitQu = round(currentWeeklyUsedQu / (usedPct / 100), 2);
        next.calibratedWeekly = true;
        next.lastCalibratedAt = nowIso;
        next.planPreset = 'custom';
        changes.push(
          `周额度上限已校准为 ${next.weeklyLimitQu} QU（依据当前 ${round(currentWeeklyUsedQu, 3)} QU ≈ 已用 ${round(usedPct, 2)}%）`
        );
      } else {
        warnings.push(
          `当前周窗口消耗过低（${round(currentWeeklyUsedQu, 3)} QU，目标已用 ${round(usedPct, 2)}%），无法可靠反推上限，已保留原值 ${next.weeklyLimitQu} QU。`
        );
      }
    }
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
