import {
  DEFAULT_MODEL_WEIGHTS,
  DEFAULT_POOL_ROUTING,
  isValidTimezone,
  normalizePoolRouting,
} from './store.mjs';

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
export const ALL_POOLS = ['gemini', 'other', 'byok'];
export const ROUTING_TARGETS = ['gemini', 'other', 'byok', 'ignored'];
export const ROUTING_PRESETS = ['consumer', 'team_enterprise', 'all_byok'];

const ROUTING_TARGET_SET = new Set(ROUTING_TARGETS);
const DIR_DEFAULT_TARGET_SET = new Set(['auto', 'gemini', 'other', 'byok', 'ignored']);

const RE_BYOK_COLON_TAG = /:[a-z0-9._-]+$/i;
const RE_BYOK_GW_PREFIX = /^(?:magpie-|or--|ocgo[-_]|codex--|ollama--|gemini--|byom--)/i;
const RE_BYOK_PROVIDER_PREFIX =
  /^(?:byom|openrouter|ollama|lmstudio|vllm|llamacpp|local|custom|proxy|litellm|oneapi|newapi|siliconflow|together|fireworks|groq|cerebras|deepinfra|bedrock|azure|vertex|aimlapi|kiro|chatgpt)[/:_-]/i;
const RE_BYOK_EFFORT_TAG = /~e(?:low|medium|high|xhigh|max|on|off)(?:$|[^a-z])/i;
const RE_BYOK_WEIGHT_EXT = /\.(?:litertlm|gguf|onnx|safetensors|bin)$/i;
const RE_BYOK_PICKER_TAG =
  /\((?:ai studio|codex|ollama|ollama local|openrouter|opencode go|byok|byom|custom|local)\)$/i;

const RE_BYOK_OPENAI =
  /^(?:gpt-(?:3\.5|4|5|6|7|8|9|o(?!ss(?:$|[-._])))|chatgpt-|codex\b|o[134](?:$|[-._])|text-embedding-|whisper-|dall-e-)/i;
const RE_BYOK_CLAUDE = /^(?:claude-haiku|claude-[23](?:$|[-._])|claude-instant)/i;
const RE_BYOK_EXTERNAL_FAMILY =
  /^(?:deepseek|kimi|moonshot|glm|chatglm|qwen|qwq|minimax|abab|grok|mistral|mixtral|codestral|devstral|pixtral|llama|meta-llama|gemma|phi-?\d|yi-|doubao|ep-|ernie|hunyuan|step-|command-r|sonar|nemotron|internlm|baichuan|spark|jamba|nova-|titan-|cohere)/i;

const RE_MODEL_PLACEHOLDER = /^model_placeholder_m(\d+)$/i;

const RE_OFFICIAL_GEMINI =
  /^(?:gemini-(?:[2-9](?:\.\d+|-\d+)?|pro|flash|helium|neon|carbon|hydrogen|argon|ultra|nano)|(?:neon|carbon|helium|hydrogen|argon|orchestrator)(?:$|[-_])|model_(?:google_)?gemini_|nano[-_\s]?banana)/i;
const RE_OFFICIAL_OTHER =
  /^(?:claude-(?:sonnet|opus)-(?:4[-.]5|4[-.]6|[5-9](?:[-.]\d+)?)(?:$|[-_])|model_claude_(?:sonnet|opus)|gpt-oss-|model_openai_gpt_oss_)/i;

const LABEL_ACRONYMS = {
  xhigh: 'XHigh',
  agy: 'AGY',
  gpt: 'GPT',
  oss: 'OSS',
  api: 'API',
  byom: 'BYOM',
  byok: 'BYOK',
  glm: 'GLM',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  chatgpt: 'ChatGPT',
  openai: 'OpenAI',
};

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const tzContextCache = new Map();
const modelFamilyCache = new Map();
const autoClassifyCache = new Map();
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

function matchGlobLower(pattern, text) {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }
  return pi === pattern.length;
}

function classifyModelAuto(modelId, unknownDefault = 'other') {
  const key = String(modelId || 'legacy');
  const unkPool = unknownDefault === 'byok' ? 'byok' : 'other';
  const cacheKey = `${unkPool}\0${key}`;
  const cached = autoClassifyCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const lower = key.trim().toLowerCase();
  let result;

  // Step 2A: Explicit BYOK / Gateway / URI / Local structural syntax
  if (
    lower.includes('://') ||
    lower.includes('/') ||
    RE_BYOK_COLON_TAG.test(lower) ||
    RE_BYOK_GW_PREFIX.test(lower) ||
    RE_BYOK_PROVIDER_PREFIX.test(lower) ||
    lower.includes('@~byom') ||
    RE_BYOK_EFFORT_TAG.test(lower) ||
    RE_BYOK_WEIGHT_EXT.test(lower) ||
    RE_BYOK_PICKER_TAG.test(lower)
  ) {
    result = { pool: 'byok', matchSource: 'byok_syntax', confidence: 'high', needsReview: false };
  } else if (
    // Step 2B: Explicit non-Antigravity 3P model families (before official allowlists)
    RE_BYOK_OPENAI.test(lower) ||
    RE_BYOK_CLAUDE.test(lower) ||
    RE_BYOK_EXTERNAL_FAMILY.test(lower)
  ) {
    result = { pool: 'byok', matchSource: 'byok_family', confidence: 'high', needsReview: false };
  } else {
    // Step 2C: MODEL_PLACEHOLDER_M<n> catalog bands
    const pm = RE_MODEL_PLACEHOLDER.exec(lower);
    if (pm) {
      const n = Number(pm[1]);
      if (n >= 400 && n <= 405) {
        result = { pool: 'other', matchSource: 'placeholder_band', confidence: 'medium', needsReview: false };
      } else if ((n >= 334 && n <= 399) || n >= 700) {
        result = { pool: 'byok', matchSource: 'placeholder_band', confidence: 'medium', needsReview: true };
      } else {
        result = { pool: 'gemini', matchSource: 'placeholder_band', confidence: 'medium', needsReview: false };
      }
    } else if (lower === 'legacy' || lower === 'checkpoint' || RE_OFFICIAL_GEMINI.test(lower)) {
      // Step 2D: Strict anchored official allowlists
      result = { pool: 'gemini', matchSource: 'official_gemini', confidence: 'high', needsReview: false };
    } else if (RE_OFFICIAL_OTHER.test(lower)) {
      result = { pool: 'other', matchSource: 'official_other', confidence: 'high', needsReview: false };
    } else {
      // Step 2E: Unrecognized bare slug fallback
      result = { pool: unkPool, matchSource: 'fallback_unknown', confidence: 'low', needsReview: true };
    }
  }

  if (autoClassifyCache.size > 1024) autoClassifyCache.clear();
  autoClassifyCache.set(cacheKey, result);
  return result;
}

export function classifyQuotaPool(modelId, unknownDefault = 'other') {
  return classifyModelAuto(modelId, unknownDefault).pool;
}

export function createPoolResolver(settings) {
  const routing = normalizePoolRouting(settings?.poolRouting);
  const unknownDefault = routing.unknownDefault;

  const overrideMap = new Map();
  for (const [k, v] of Object.entries(routing.modelOverrides)) {
    overrideMap.set(k.toLowerCase(), v);
  }

  const dirDefaultMap = new Map();
  for (const [k, v] of Object.entries(routing.dirDefaults)) {
    if (v && v !== 'auto') {
      dirDefaultMap.set(k.toLowerCase(), v);
    }
  }

  const dismissedSet = new Set();
  for (let i = 0; i < routing.dismissedReviewModels.length; i += 1) {
    dismissedSet.add(routing.dismissedReviewModels[i].toLowerCase());
  }

  const customRules = [];
  const presetRules = [];
  let hasCustomTimeRules = false;
  let hasPresetTimeRules = false;
  for (let i = 0; i < routing.rules.length; i += 1) {
    const r = routing.rules[i];
    if (r.enabled === false) continue;
    const sinceMs = r.since ? Date.parse(r.since) : NaN;
    const untilMs = r.until ? Date.parse(r.until) : NaN;
    const validSince = Number.isFinite(sinceMs) ? sinceMs : null;
    const validUntil = Number.isFinite(untilMs) ? untilMs : null;
    const compiled = {
      id: r.id,
      pool: r.pool,
      dirLower: r.dir ? r.dir.toLowerCase() : null,
      patternLower: r.modelPattern ? r.modelPattern.toLowerCase() : null,
      sinceMs: validSince,
      untilMs: validUntil,
    };
    const isPreset = String(r.id || '').startsWith('preset-');
    if (isPreset) {
      if (validSince !== null || validUntil !== null) hasPresetTimeRules = true;
      presetRules.push(compiled);
    } else {
      if (validSince !== null || validUntil !== null) hasCustomTimeRules = true;
      customRules.push(compiled);
    }
  }
  const hasTimeRules = hasCustomTimeRules || hasPresetTimeRules;

  const staticCacheByDir = new Map();

  function matchRuleList(ruleList, modelLower, dirLower, tsMs, checkTime) {
    for (let i = 0; i < ruleList.length; i += 1) {
      const rule = ruleList[i];
      if (rule.dirLower && rule.dirLower !== dirLower) continue;
      if (rule.patternLower && !matchGlobLower(rule.patternLower, modelLower)) continue;
      if (checkTime) {
        if (rule.sinceMs !== null && (tsMs === null || tsMs < rule.sinceMs)) continue;
        if (rule.untilMs !== null && (tsMs === null || tsMs > rule.untilMs)) continue;
      }
      return rule;
    }
    return null;
  }

  function evaluateStatic(modelId, dirTag) {
    let byModel = staticCacheByDir.get(dirTag);
    if (byModel) {
      const cached = byModel.get(modelId);
      if (cached !== undefined) return cached;
    }

    const auto = classifyModelAuto(modelId, unknownDefault);
    const modelLower = modelId.toLowerCase();
    const dirLower = dirTag ? dirTag.toLowerCase() : '';

    let res = null;

    // Layer 3.1: custom user rules (non-preset; evaluated here when no custom time rules exist)
    if (!hasCustomTimeRules && customRules.length > 0) {
      const rule = matchRuleList(customRules, modelLower, dirLower, null, false);
      if (rule) {
        res = {
          pool: rule.pool,
          autoPool: auto.pool,
          matchSource: 'user_rule',
          confidence: 'high',
          needsReview: false,
          overridden: true,
          matchedRuleId: rule.id,
        };
      }
    }

    // Layer 3.2: exact per-model override
    if (!res) {
      const ov = overrideMap.get(modelLower);
      if (ov) {
        res = {
          pool: ov,
          autoPool: auto.pool,
          matchSource: 'user_override',
          confidence: 'high',
          needsReview: false,
          overridden: true,
          matchedRuleId: null,
        };
      }
    }

    // Layer 3.3: directory-level default
    if (!res && dirLower) {
      const dd = dirDefaultMap.get(dirLower);
      if (dd) {
        res = {
          pool: dd,
          autoPool: auto.pool,
          matchSource: 'dir_default',
          confidence: 'high',
          needsReview: false,
          overridden: true,
          matchedRuleId: null,
        };
      }
    }

    // Layer 3.4: routing preset rules (after modelOverrides & dirDefaults, before Layer 2 auto)
    if (!res && !hasPresetTimeRules && presetRules.length > 0) {
      const rule = matchRuleList(presetRules, modelLower, dirLower, null, false);
      if (rule) {
        res = {
          pool: rule.pool,
          autoPool: auto.pool,
          matchSource: 'user_rule',
          confidence: 'high',
          needsReview: false,
          overridden: true,
          matchedRuleId: rule.id,
        };
      }
    }

    // Layer 2: auto classification
    if (!res) {
      const dismissed = dismissedSet.has(modelLower);
      res = {
        pool: auto.pool,
        autoPool: auto.pool,
        matchSource: auto.matchSource,
        confidence: auto.confidence,
        needsReview: Boolean(auto.needsReview && !dismissed),
        overridden: false,
        matchedRuleId: null,
      };
    }

    if (!byModel) {
      byModel = new Map();
      staticCacheByDir.set(dirTag, byModel);
    }
    byModel.set(modelId, res);
    return res;
  }

  function resolve(modelId, ctx = null) {
    const key = String(modelId || 'legacy');
    const dirTag = ctx && typeof ctx.dirTag === 'string' ? ctx.dirTag : '';

    if (!hasTimeRules) {
      return evaluateStatic(key, dirTag);
    }

    const tsMs = ctx && Number.isFinite(ctx.tsMs) ? ctx.tsMs : null;
    const modelLower = key.toLowerCase();
    const dirLower = dirTag ? dirTag.toLowerCase() : '';

    // Layer 3.1: custom user rules evaluated in strict order when custom time predicates exist
    if (hasCustomTimeRules) {
      const rule = matchRuleList(customRules, modelLower, dirLower, tsMs, true);
      if (rule) {
        const auto = classifyModelAuto(key, unknownDefault);
        return {
          pool: rule.pool,
          autoPool: auto.pool,
          matchSource: 'user_rule',
          confidence: 'high',
          needsReview: false,
          overridden: true,
          matchedRuleId: rule.id,
        };
      }
    }

    const baseRes = evaluateStatic(key, dirTag);
    if (baseRes.overridden || !hasPresetTimeRules) {
      return baseRes;
    }

    // Layer 3.4 fallback for time-scoped preset rules (if any)
    const presetMatch = matchRuleList(presetRules, modelLower, dirLower, tsMs, true);
    if (presetMatch) {
      return {
        pool: presetMatch.pool,
        autoPool: baseRes.autoPool,
        matchSource: 'user_rule',
        confidence: 'high',
        needsReview: false,
        overridden: true,
        matchedRuleId: presetMatch.id,
      };
    }
    return baseRes;
  }

  return {
    routing,
    hasTimeRules,
    overrideMap,
    dirDefaultMap,
    dismissedSet,
    resolve,
  };
}

export function resolveModelPool(modelId, settings, ctx = null) {
  return createPoolResolver(settings).resolve(modelId, ctx);
}

export function classifyModelFamily(modelId) {
  const key = String(modelId || 'legacy');
  const cached = modelFamilyCache.get(key);
  if (cached !== undefined) return cached;
  const auto = classifyModelAuto(key, 'other');
  let family = 'legacy';
  if (auto.pool === 'byok') {
    family = 'byok';
  } else {
    const id = key.toLowerCase();
    if (id.includes('neon')) {
      family = 'neon';
    } else if (id.includes('carbon') || id.includes('argon')) {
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
    } else if (id.includes('flash')) {
      family = 'hydrogen';
    } else if (id.includes('claude') || /(^|[-_])pro($|[-_])/.test(id)) {
      family = 'neon';
    }
  }
  if (modelFamilyCache.size > 512) modelFamilyCache.clear();
  modelFamilyCache.set(key, family);
  return family;
}

function formatDashSegment(seg) {
  const colonIdx = seg.lastIndexOf(':');
  let base = seg;
  let tagSuffix = '';
  if (colonIdx > 0 && colonIdx < seg.length - 1) {
    base = seg.slice(0, colonIdx);
    tagSuffix = ` (${seg.slice(colonIdx + 1)})`;
  }
  const formatted = base
    .replace(/(?<=-)([1-9]\d?)-(\d)(?=-|$)(?!-\d{2}(?=-|$))/g, '$1.$2')
    .split('-')
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (LABEL_ACRONYMS[lower]) return LABEL_ACRONYMS[lower];
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
  return `${formatted}${tagSuffix}`;
}

export function formatModelLabel(modelId) {
  const raw = String(modelId || 'legacy');
  const cached = modelLabelCache.get(raw);
  if (cached !== undefined) return cached;
  let label;
  if (raw === 'checkpoint') {
    label = 'Checkpoint';
  } else if (raw === 'legacy') {
    label = 'Legacy (旧版)';
  } else {
    const pm = RE_MODEL_PLACEHOLDER.exec(raw);
    if (pm) {
      label = `Placeholder M${pm[1]}`;
    } else if (/^gemini-api:\/\//i.test(raw)) {
      let rest = raw.slice('gemini-api://'.length).replace(/~e(?:low|medium|high|xhigh|max|on|off)$/i, '');
      const modelsMatch = /\/models\/(.+)$/i.exec(rest);
      if (modelsMatch) {
        const inner = modelsMatch[1]
          .split('/')
          .filter(Boolean)
          .map((seg) => formatDashSegment(seg))
          .join(' / ');
        label = `${inner} (API)`;
      } else {
        rest = rest.replace(/~s/g, '/').replace(/--/g, '/');
        const parts = rest.split('/').filter(Boolean);
        label = parts
          .map((seg, idx) => (idx === 0 && seg.toLowerCase() === 'or' ? 'OR' : formatDashSegment(seg)))
          .join(' / ');
      }
    } else if (raw.includes('/')) {
      label = raw
        .split('/')
        .filter(Boolean)
        .map((seg) => formatDashSegment(seg))
        .join(' / ');
    } else {
      label = formatDashSegment(raw);
    }
  }
  if (modelLabelCache.size > 512) modelLabelCache.clear();
  modelLabelCache.set(raw, label);
  return label;
}

export function getModelWeight(modelId, modelWeights) {
  const family = classifyModelFamily(modelId);
  if (family === 'byok') return 1.0;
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
  const convDirTags = parsedData.convDirTags && typeof parsedData.convDirTags === 'object'
    ? parsedData.convDirTags
    : {};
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
    const dirTag = typeof convDirTags[convId] === 'string' ? convDirTags[convId] : '';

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
        dirTag,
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

function buildConversationList(
  events,
  metadata,
  geminiLimits,
  otherLimits,
  tzCtx,
  limit = 15,
  resolver = null,
  isByokView = false,
  poolCodes = null,
  fixedCode = -1
) {
  const byRoot = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let code;
    if (poolCodes) {
      code = poolCodes[i];
    } else if (fixedCode >= 0) {
      code = fixedCode;
    } else {
      const evPool = resolver ? resolver.resolve(ev.model, ev).pool : classifyQuotaPool(ev.model);
      if (evPool === 'ignored') continue;
      code = evPool === 'byok' ? 2 : evPool === 'other' ? 1 : 0;
    }

    let entry = byRoot.get(ev.rootId);
    if (!entry) {
      entry = {
        id: ev.rootId,
        steps: 0,
        qu: 0,
        geminiQu: 0,
        otherQu: 0,
        byokQu: 0,
        geminiSteps: 0,
        otherSteps: 0,
        byokSteps: 0,
        totalTokens: 0,
        lastTsMs: ev.tsMs,
        subagents: new Set(),
      };
      byRoot.set(ev.rootId, entry);
    }
    entry.steps += ev.steps;
    entry.qu += ev.qu;
    if (code === 2) {
      entry.byokQu += ev.qu;
      entry.byokSteps += ev.steps;
    } else if (code === 1) {
      entry.otherQu += ev.qu;
      entry.otherSteps += ev.steps;
    } else {
      entry.geminiQu += ev.qu;
      entry.geminiSteps += ev.steps;
    }
    entry.totalTokens += ev.totalTokens;
    if (ev.tsMs > entry.lastTsMs) entry.lastTsMs = ev.tsMs;
    if (ev.isSubagent) entry.subagents.add(ev.convId);
  }

  const list = [];
  for (const entry of byRoot.values()) {
    const meta = metadata[entry.id] || {};
    const title = meta.title || entry.id.slice(0, 8);
    const lastModifiedAt = meta.lastModifiedAt || new Date(entry.lastTsMs).toISOString();
    const hasGem = entry.geminiSteps > 0;
    const hasOth = entry.otherSteps > 0;
    const hasByok = entry.byokSteps > 0;

    let pool;
    let weeklyPct;
    let fiveHourPct;
    if (hasByok && !hasGem && !hasOth) {
      pool = 'byok';
      weeklyPct = null;
      fiveHourPct = null;
    } else if (hasOth && !hasGem && !hasByok) {
      pool = 'other';
      weeklyPct = round((entry.otherQu / otherLimits.weeklyLimitQu) * 100, 2);
      fiveHourPct = round((entry.otherQu / otherLimits.fiveHourLimitQu) * 100, 2);
    } else if (hasGem && !hasOth && !hasByok) {
      pool = 'gemini';
      weeklyPct = round((entry.geminiQu / geminiLimits.weeklyLimitQu) * 100, 2);
      fiveHourPct = round((entry.geminiQu / geminiLimits.fiveHourLimitQu) * 100, 2);
    } else {
      pool = 'mixed';
      // Subscription % strictly excludes BYOK traffic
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

  if (isByokView) {
    list.sort((a, b) => b.totalTokens - a.totalTokens || b.qu - a.qu);
  } else {
    list.sort((a, b) => b.qu - a.qu || b.totalTokens - a.totalTokens);
  }
  return list.slice(0, limit);
}

function buildModelBreakdown(
  events,
  totalQu,
  totalTokens,
  geminiWeeklyLimitQu,
  otherWeeklyLimitQu = geminiWeeklyLimitQu,
  resolver = null,
  isByokView = false,
  poolCodes = null,
  fixedCode = -1,
  modelMetaMap = null
) {
  const byModel = new Map();
  const hasPrecomputedPool = Boolean(poolCodes || fixedCode >= 0);

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let code;
    let res = null;
    if (hasPrecomputedPool) {
      code = poolCodes ? poolCodes[i] : fixedCode;
    } else {
      res = resolver
        ? resolver.resolve(ev.model, ev)
        : (() => {
            const auto = classifyModelAuto(ev.model, 'other');
            return {
              pool: auto.pool,
              autoPool: auto.pool,
              matchSource: auto.matchSource,
              confidence: auto.confidence,
              needsReview: auto.needsReview,
              overridden: false,
            };
          })();
      if (res.pool === 'ignored') continue;
      code = res.pool === 'byok' ? 2 : res.pool === 'other' ? 1 : 0;
    }

    let m = byModel.get(ev.model);
    if (!m) {
      const meta = modelMetaMap ? modelMetaMap.get(ev.model) : null;
      const initRes =
        res ||
        meta ||
        (resolver
          ? resolver.resolve(ev.model, ev)
          : (() => {
              const auto = classifyModelAuto(ev.model, 'other');
              return {
                pool: auto.pool,
                autoPool: auto.pool,
                matchSource: auto.matchSource,
                confidence: auto.confidence,
                needsReview: auto.needsReview,
                overridden: false,
              };
            })());
      m = {
        id: ev.model,
        family: ev.family,
        pool: code === 2 ? 'byok' : code === 1 ? 'other' : 'gemini',
        autoPool: initRes.autoPool,
        matchSource: initRes.matchSource,
        confidence: initRes.confidence || 'high',
        needsReview: Boolean(initRes.needsReview),
        overridden: Boolean(initRes.overridden),
        label: formatModelLabel(ev.model),
        weight: ev.weight,
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        qu: 0,
        geminiQu: 0,
        otherQu: 0,
        byokQu: 0,
        geminiSteps: 0,
        otherSteps: 0,
        byokSteps: 0,
      };
      byModel.set(ev.model, m);
    } else if (res && res.overridden && !m.overridden) {
      m.overridden = true;
      m.matchSource = res.matchSource;
      m.confidence = res.confidence;
      m.needsReview = false;
    }

    m.steps += ev.steps;
    m.inputTokens += ev.inputTokens;
    m.cacheReadTokens += ev.cacheReadTokens;
    m.outputTokens += ev.outputTokens;
    m.totalTokens += ev.totalTokens;
    m.qu += ev.qu;
    if (code === 2) {
      m.byokQu += ev.qu;
      m.byokSteps += ev.steps;
    } else if (code === 1) {
      m.otherQu += ev.qu;
      m.otherSteps += ev.steps;
    } else {
      m.geminiQu += ev.qu;
      m.geminiSteps += ev.steps;
    }
  }

  const models = [];
  for (const m of byModel.values()) {
    // Pick dominant pool if a model was split across dir/time rules
    let effectivePool = m.pool;
    if (
      (m.geminiSteps > 0 ? 1 : 0) + (m.otherSteps > 0 ? 1 : 0) + (m.byokSteps > 0 ? 1 : 0) > 1
    ) {
      if (m.byokSteps >= m.geminiSteps && m.byokSteps >= m.otherSteps) effectivePool = 'byok';
      else if (m.otherSteps >= m.geminiSteps) effectivePool = 'other';
      else effectivePool = 'gemini';
    }
    const denom = m.inputTokens + m.cacheReadTokens;
    let weeklyPct;
    if (effectivePool === 'byok') {
      weeklyPct = null;
    } else if (effectivePool === 'other') {
      weeklyPct = round((m.otherQu / otherWeeklyLimitQu) * 100, 2);
    } else {
      weeklyPct = round((m.geminiQu / geminiWeeklyLimitQu) * 100, 2);
    }

    models.push({
      id: m.id,
      family: m.family,
      pool: effectivePool,
      autoPool: m.autoPool,
      matchSource: m.matchSource,
      confidence: m.confidence,
      needsReview: m.needsReview,
      overridden: m.overridden,
      label: m.label,
      weight: m.weight,
      steps: m.steps,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      outputTokens: m.outputTokens,
      totalTokens: m.totalTokens,
      qu: round(m.qu, 3),
      sharePct: totalQu > 0 ? round((m.qu / totalQu) * 100, 2) : 0,
      tokenSharePct: totalTokens > 0 ? round((m.totalTokens / totalTokens) * 100, 2) : 0,
      weeklyPct,
      cacheHitRate: denom > 0 ? round((m.cacheReadTokens / denom) * 100, 2) : 0,
    });
  }
  if (isByokView) {
    models.sort((a, b) => b.totalTokens - a.totalTokens || b.qu - a.qu);
  } else {
    models.sort((a, b) => b.qu - a.qu || b.totalTokens - a.totalTokens);
  }
  return models;
}

export function getEffectiveLimits(allEvents, settings, precomputedPeaks = null, pool = 'gemini', resolver = null) {
  if (pool !== 'gemini' && pool !== 'other') {
    return {
      fiveHourLimitQu: null,
      weeklyLimitQu: null,
      allPeak5hQu: 0,
      allPeak7dQu: 0,
    };
  }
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
    let poolEvents = allEvents;
    if (!(precomputedPeaks?.peaks5h && precomputedPeaks?.peaks7d)) {
      const r = resolver || createPoolResolver(settings);
      poolEvents = [];
      for (let i = 0; i < allEvents.length; i += 1) {
        const ev = allEvents[i];
        if (r.resolve(ev.model, ev).pool === pool) {
          poolEvents.push(ev);
        }
      }
    }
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
  const wkTotalTokens = wkInput + wkCache + wkOutput;
  const dailyAverageQu = round(wkQu / elapsedDays, 3);
  const dailyAverageTokens = Math.round(wkTotalTokens / elapsedDays);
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
    isSubscription: true,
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
      totalTokens: wkTotalTokens,
      dailyAverageQu,
      dailyAverageTokens,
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

function computeByokPoolSummary(byokEvents, tzCtx, nowMs, winMeta) {
  const { fiveHourStartMs, fiveHourEndMs, weeklyStartMs, weeklyEndMs, weeklyMode, todayDate } = winMeta;

  let fhQu = 0, fhSteps = 0, fhInput = 0, fhCache = 0, fhOutput = 0;
  let wkQu = 0, wkSteps = 0, wkInput = 0, wkCache = 0, wkOutput = 0;
  let tdQu = 0, tdSteps = 0, tdInput = 0, tdCache = 0, tdOutput = 0;
  let totalSteps = 0, totalInput = 0, totalCache = 0, totalOutput = 0, totalQu = 0;
  const activeDates = new Set();

  for (let i = 0; i < byokEvents.length; i += 1) {
    const ev = byokEvents[i];
    totalSteps += ev.steps;
    totalInput += ev.inputTokens;
    totalCache += ev.cacheReadTokens;
    totalOutput += ev.outputTokens;
    totalQu += ev.qu;

    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= fiveHourEndMs) {
      fhQu += ev.qu;
      fhSteps += ev.steps;
      fhInput += ev.inputTokens;
      fhCache += ev.cacheReadTokens;
      fhOutput += ev.outputTokens;
    }
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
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

  const elapsedDays =
    weeklyMode === 'fixedWeekly'
      ? Math.max(1, Math.min(7, (nowMs - weeklyStartMs) / DAY_MS))
      : 7;
  const wkTotalTokens = wkInput + wkCache + wkOutput;
  const cacheDenom = totalInput + totalCache;

  return {
    id: 'byok',
    label: '自接 API / BYOK',
    isSubscription: false,
    fiveHour: {
      usedQu: round(fhQu, 3),
      limitQu: null,
      usedPct: null,
      remainingPct: null,
      steps: fhSteps,
      inputTokens: fhInput,
      cacheReadTokens: fhCache,
      outputTokens: fhOutput,
      totalTokens: fhInput + fhCache + fhOutput,
      nextRecoveryInSeconds: 0,
      nextRecoveryAt: null,
      peakHistoricalQu: null,
      peakHistoricalAt: null,
    },
    weekly: {
      mode: weeklyMode,
      usedQu: round(wkQu, 3),
      limitQu: null,
      usedPct: null,
      remainingPct: null,
      steps: wkSteps,
      inputTokens: wkInput,
      cacheReadTokens: wkCache,
      outputTokens: wkOutput,
      totalTokens: wkTotalTokens,
      dailyAverageQu: round(wkQu / elapsedDays, 3),
      dailyAverageTokens: Math.round(wkTotalTokens / elapsedDays),
      dailyAveragePct: null,
      projected7dPct: null,
      peakHistoricalQu: null,
      peakHistoricalAt: null,
      nextResetAt: null,
    },
    today: {
      date: todayDate,
      qu: round(tdQu, 3),
      weeklyPct: null,
      fiveHourPct: null,
      peakFiveHourPct: null,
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
    calibratedFiveHour: false,
    calibratedWeekly: false,
  };
}

export function computeCalibrationMetrics(parsedData, settings, nowMs = Date.now(), needPeaks = false, pool = 'gemini') {
  const tzCtx = getTzContext(settings.timezone);
  const tz = tzCtx.tz;
  const allEvents = getFlattenedEvents(parsedData, settings);
  const resolver = createPoolResolver(settings);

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
    const evPool = resolver.resolve(ev.model, ev).pool;
    if (evPool !== 'gemini' && evPool !== 'other') continue;
    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= nowMs) {
      if (evPool === 'other') othFh += ev.qu;
      else gemFh += ev.qu;
    }
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
      if (evPool === 'other') othWk += ev.qu;
      else gemWk += ev.qu;
    }
  }

  let gemPeak5h = 0, gemPeak7d = 0;
  let othPeak5h = 0, othPeak7d = 0;
  if (needPeaks) {
    const gemEvents = [];
    const othEvents = [];
    for (let i = 0; i < allEvents.length; i += 1) {
      const ev = allEvents[i];
      const evPool = resolver.resolve(ev.model, ev).pool;
      if (evPool === 'gemini') gemEvents.push(ev);
      else if (evPool === 'other') othEvents.push(ev);
    }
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

function hasRoutingTargetingByok(routing) {
  for (const val of Object.values(routing.modelOverrides)) {
    if (val === 'byok') return true;
  }
  for (const val of Object.values(routing.dirDefaults)) {
    if (val === 'byok') return true;
  }
  for (let i = 0; i < routing.rules.length; i += 1) {
    const r = routing.rules[i];
    if (r.enabled !== false && r.pool === 'byok') return true;
  }
  return false;
}

export function buildDashboardPayload(parsedData, settings, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const tz = isValidTimezone(options.timezone)
    ? options.timezone
    : isValidTimezone(settings.timezone)
      ? settings.timezone
      : 'UTC';
  const tzCtx = getTzContext(tz);
  const poolFilter =
    options.pool === 'gemini' || options.pool === 'other' || options.pool === 'byok'
      ? options.pool
      : 'all';
  let modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';

  const resolver = createPoolResolver(settings);
  const routing = resolver.routing;
  const allEvents = getFlattenedEvents(parsedData, settings);

  // Single O(N) partition pass: separates gemini/other/byok, skips ignored, and tracks allModels for routingMeta
  const geminiEvents = [];
  const otherEvents = [];
  const byokEvents = [];
  const activeEvents = [];
  const activePoolCodes = []; // 0=gemini, 1=other, 2=byok
  const allModelStats = new Map();
  let ignoredCount = 0;
  let byokTotalSteps = 0;

  for (let i = 0; i < allEvents.length; i += 1) {
    const ev = allEvents[i];
    const res = resolver.resolve(ev.model, ev);
    let ms = allModelStats.get(ev.model);
    if (!ms) {
      ms = {
        id: ev.model,
        label: formatModelLabel(ev.model),
        pool: res.pool,
        autoPool: res.autoPool,
        matchSource: res.matchSource,
        confidence: res.confidence,
        overridden: res.overridden,
        needsReview: res.needsReview,
        steps: 0,
        totalTokens: 0,
        poolSteps: { gemini: 0, other: 0, byok: 0, ignored: 0 },
      };
      allModelStats.set(ev.model, ms);
    } else if (res.overridden && !ms.overridden) {
      ms.overridden = true;
      ms.matchSource = res.matchSource;
      ms.confidence = res.confidence;
      ms.needsReview = false;
    }
    ms.steps += ev.steps;
    ms.totalTokens += ev.totalTokens;
    ms.poolSteps[res.pool] = (ms.poolSteps[res.pool] || 0) + ev.steps;

    if (res.pool === 'ignored') {
      ignoredCount += ev.steps;
      continue;
    }
    if (res.pool === 'byok') {
      byokEvents.push(ev);
      activeEvents.push(ev);
      activePoolCodes.push(2);
      byokTotalSteps += ev.steps;
    } else if (res.pool === 'other') {
      otherEvents.push(ev);
      activeEvents.push(ev);
      activePoolCodes.push(1);
    } else {
      geminiEvents.push(ev);
      activeEvents.push(ev);
      activePoolCodes.push(0);
    }
  }

  const allModels = [];
  const unreviewedModels = [];
  for (const ms of allModelStats.values()) {
    // Dominant pool if split across dir/time rules
    let domPool = ms.pool;
    let maxS = -1;
    for (const p of ROUTING_TARGETS) {
      const s = ms.poolSteps[p] || 0;
      if (s > maxS) {
        maxS = s;
        domPool = p;
      }
    }
    const item = {
      id: ms.id,
      label: ms.label,
      pool: domPool,
      autoPool: ms.autoPool,
      matchSource: ms.matchSource,
      overridden: ms.overridden,
      needsReview: ms.needsReview,
      steps: ms.steps,
      totalTokens: ms.totalTokens,
    };
    allModels.push(item);
    if (item.needsReview) {
      unreviewedModels.push({
        id: item.id,
        label: item.label,
        pool: item.pool,
        autoPool: item.autoPool,
        matchSource: item.matchSource,
        steps: item.steps,
        totalTokens: item.totalTokens,
      });
    }
  }
  allModels.sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps);
  unreviewedModels.sort((a, b) => b.totalTokens - a.totalTokens || b.steps - a.steps);

  const detectedDirs = (Array.isArray(parsedData.detectedDirs) ? parsedData.detectedDirs : []).map((d) => ({
    tag: d.tag,
    fileCount: d.fileCount || 0,
    eventCount: d.eventCount || 0,
    effectiveDefault: resolver.dirDefaultMap.get(String(d.tag || '').toLowerCase()) || 'auto',
  }));

  const hasByokActivity = byokTotalSteps > 0 || hasRoutingTargetingByok(routing);
  const routingMeta = {
    hasByokActivity,
    unreviewedModels,
    allModels,
    ignoredCount,
    detectedDirs,
  };

  const todayDate = getLocalDateStr(nowMs, tzCtx);
  const fiveHourStartMs = nowMs - FIVE_HOUR_MS;
  const fiveHourEndMs = nowMs;

  // Weekly window
  const weeklyMode = settings.weeklyMode === 'fixedWeekly' ? 'fixedWeekly' : 'rolling7d';
  let weeklyStartMs = nowMs - SEVEN_DAYS_MS;
  let weeklyEndMs = nowMs;
  let weeklyNextResetAt = null;
  const dailySeriesDates = [];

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

  // Sliding-window peak scans run ONLY on subscription pools (NEVER on byokEvents)
  const geminiPeaks5h = computeSlidingWindowPeaks(geminiEvents, FIVE_HOUR_MS, tzCtx);
  const geminiPeaks7d = computeSlidingWindowPeaks(geminiEvents, SEVEN_DAYS_MS, null);
  const otherPeaks5h = computeSlidingWindowPeaks(otherEvents, FIVE_HOUR_MS, tzCtx);
  const otherPeaks7d = computeSlidingWindowPeaks(otherEvents, SEVEN_DAYS_MS, null);

  const geminiPeakBundle = { peaks5h: geminiPeaks5h, peaks7d: geminiPeaks7d };
  const otherPeakBundle = { peaks5h: otherPeaks5h, peaks7d: otherPeaks7d };

  const geminiLimits = getEffectiveLimits(geminiEvents, settings, geminiPeakBundle, 'gemini', resolver);
  const otherLimits = getEffectiveLimits(otherEvents, settings, otherPeakBundle, 'other', resolver);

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
    byok: computeByokPoolSummary(byokEvents, tzCtx, nowMs, winMeta),
  };

  const poolEvents =
    poolFilter === 'gemini'
      ? geminiEvents
      : poolFilter === 'other'
        ? otherEvents
        : poolFilter === 'byok'
          ? byokEvents
          : activeEvents;

  // Available models from current pool scope
  const modelSummaryMap = new Map();
  let poolTotalQu = 0;
  let poolTotalSteps = 0;
  for (let i = 0; i < poolEvents.length; i += 1) {
    const ev = poolEvents[i];
    const evPool =
      poolFilter === 'all'
        ? activePoolCodes[i] === 2
          ? 'byok'
          : activePoolCodes[i] === 1
            ? 'other'
            : 'gemini'
        : poolFilter;
    poolTotalQu += ev.qu;
    poolTotalSteps += ev.steps;
    let entry = modelSummaryMap.get(ev.model);
    if (!entry) {
      entry = {
        id: ev.model,
        label: formatModelLabel(ev.model),
        family: ev.family,
        pool: evPool,
        weight: ev.weight,
        steps: 0,
        qu: 0,
        totalTokens: 0,
      };
      modelSummaryMap.set(ev.model, entry);
    }
    entry.steps += ev.steps;
    entry.qu += ev.qu;
    entry.totalTokens += ev.totalTokens;
  }

  if (
    modelFilter !== 'all' &&
    poolFilter !== 'all' &&
    !modelSummaryMap.has(modelFilter) &&
    resolver.resolve(modelFilter).pool !== poolFilter
  ) {
    modelFilter = 'all';
  }

  const modelListSorted = [...modelSummaryMap.values()]
    .map((m) => ({ ...m, qu: round(m.qu, 3) }))
    .sort((a, b) => (poolFilter === 'byok' ? b.totalTokens - a.totalTokens : b.qu - a.qu));

  const allOptionLabel =
    poolFilter === 'gemini'
      ? '全部 Gemini 模型'
      : poolFilter === 'other'
        ? '全部其他模型'
        : poolFilter === 'byok'
          ? '全部自接 API 模型'
          : '全部模型';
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

  // Filtered events and parallel pool codes (0=gemini, 1=other, 2=byok)
  let events;
  let eventPoolCodes;
  if (modelFilter === 'all') {
    events = poolEvents;
    eventPoolCodes = poolFilter === 'all' ? activePoolCodes : null;
  } else {
    events = [];
    eventPoolCodes = poolFilter === 'all' ? [] : null;
    for (let i = 0; i < poolEvents.length; i += 1) {
      if (poolEvents[i].model === modelFilter) {
        events.push(poolEvents[i]);
        if (eventPoolCodes) eventPoolCodes.push(activePoolCodes[i]);
      }
    }
  }

  const isAllView = poolFilter === 'all' && modelFilter === 'all';
  let activeLimitPool = 'gemini';
  if (poolFilter === 'byok') {
    activeLimitPool = 'byok';
  } else if (poolFilter === 'other') {
    activeLimitPool = 'other';
  } else if (poolFilter === 'gemini') {
    activeLimitPool = 'gemini';
  } else if (modelFilter !== 'all') {
    if (eventPoolCodes && eventPoolCodes.length > 0) {
      let hasG = false;
      let hasO = false;
      let hasB = false;
      for (let i = 0; i < eventPoolCodes.length; i += 1) {
        if (eventPoolCodes[i] === 0) hasG = true;
        else if (eventPoolCodes[i] === 1) hasO = true;
        else hasB = true;
      }
      if (hasB && !hasG && !hasO) activeLimitPool = 'byok';
      else if (hasO && !hasG) activeLimitPool = 'other';
      else activeLimitPool = 'gemini';
    } else {
      const rp = resolver.resolve(modelFilter).pool;
      activeLimitPool = rp === 'byok' ? 'byok' : rp === 'other' ? 'other' : 'gemini';
    }
  }

  const isByokView = activeLimitPool === 'byok';
  const activePoolCode = activeLimitPool === 'other' ? 1 : 0;
  const activeLimits = isByokView ? null : activeLimitPool === 'other' ? otherLimits : geminiLimits;
  const fiveHourLimitQu = activeLimits ? activeLimits.fiveHourLimitQu : null;
  const weeklyLimitQu = activeLimits ? activeLimits.weeklyLimitQu : null;

  // Reuse precomputed sliding window peaks whenever possible; NEVER run sliding window on BYOK
  let peaks5h;
  let peaks7d;
  if (isByokView) {
    peaks5h = { peakQu: null, peakAt: null, peakByDate: null };
    peaks7d = { peakQu: null, peakAt: null, peakByDate: null };
  } else if (modelFilter === 'all' && poolFilter === 'gemini') {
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
      const subEvents =
        byokEvents.length === 0
          ? events
          : events.filter((_, idx) => eventPoolCodes[idx] !== 2);
      peaks5h = computeSlidingWindowPeaks(subEvents, FIVE_HOUR_MS, null);
      peaks7d = computeSlidingWindowPeaks(subEvents, SEVEN_DAYS_MS, null);
    }
  } else {
    const subEvents =
      eventPoolCodes
        ? events.filter((_, idx) => eventPoolCodes[idx] === activePoolCode)
        : events;
    peaks5h = computeSlidingWindowPeaks(subEvents, FIVE_HOUR_MS, tzCtx);
    peaks7d = computeSlidingWindowPeaks(subEvents, SEVEN_DAYS_MS, null);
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
      byokQu: 0,
      pct: isByokView ? null : 0,
      steps: 0,
      totalTokens: 0,
    };
  });

  let fhQu = 0;
  let fhGemQu = 0;
  let fhOthQu = 0;
  let fhSteps = 0;
  let fhInput = 0;
  let fhCache = 0;
  let fhOutput = 0;
  let fhEarliestTs = null;

  const dailySeriesMap = new Map();
  for (const d of dailySeriesDates) {
    dailySeriesMap.set(d, {
      date: d,
      label: d.slice(5),
      qu: 0,
      geminiQu: 0,
      otherQu: 0,
      byokQu: 0,
      pct: isByokView ? null : 0,
      steps: 0,
      totalTokens: 0,
    });
  }

  let wkQu = 0;
  let wkGemQu = 0;
  let wkOthQu = 0;
  let wkSteps = 0;
  let wkInput = 0;
  let wkCache = 0;
  let wkOutput = 0;
  let wkEarliestTs = null;

  const dayMap = new Map();
  const last7dEvents = [];
  const last7dPoolCodes = eventPoolCodes ? [] : null;
  const last7dCutoffMs = nowMs - SEVEN_DAYS_MS;

  let totalSteps = 0;
  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalQu = 0;

  const fixedCode = poolFilter === 'byok' ? 2 : poolFilter === 'other' ? 1 : 0;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const code = eventPoolCodes ? eventPoolCodes[i] : fixedCode;
    totalSteps += ev.steps;
    totalInput += ev.inputTokens;
    totalCache += ev.cacheReadTokens;
    totalOutput += ev.outputTokens;
    totalQu += ev.qu;

    if (ev.tsMs >= last7dCutoffMs && ev.tsMs <= nowMs) {
      last7dEvents.push(ev);
      if (last7dPoolCodes) last7dPoolCodes.push(code);
    }

    // 5-hour current window
    if (ev.tsMs >= fiveHourStartMs && ev.tsMs <= fiveHourEndMs) {
      if (fhEarliestTs === null && (isAllView ? code !== 2 : !isByokView && code === activePoolCode)) {
        fhEarliestTs = ev.tsMs;
      }
      fhQu += ev.qu;
      if (code === 0) fhGemQu += ev.qu;
      else if (code === 1) fhOthQu += ev.qu;
      fhSteps += ev.steps;
      fhInput += ev.inputTokens;
      fhCache += ev.cacheReadTokens;
      fhOutput += ev.outputTokens;
      const bIdx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ev.tsMs - fiveHourStartMs) / bucketMs)));
      buckets[bIdx].qu += ev.qu;
      if (code === 2) buckets[bIdx].byokQu += ev.qu;
      else if (code === 1) buckets[bIdx].otherQu += ev.qu;
      else buckets[bIdx].geminiQu += ev.qu;
      buckets[bIdx].steps += ev.steps;
      buckets[bIdx].totalTokens += ev.totalTokens;
    }

    // Weekly window
    if (ev.tsMs >= weeklyStartMs && ev.tsMs <= weeklyEndMs) {
      if (wkEarliestTs === null && (isAllView ? code !== 2 : !isByokView && code === activePoolCode)) {
        wkEarliestTs = ev.tsMs;
      }
      wkQu += ev.qu;
      if (code === 0) wkGemQu += ev.qu;
      else if (code === 1) wkOthQu += ev.qu;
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
        byokQu: 0,
      };
      dayMap.set(lp.date, day);
    }
    day.steps += ev.steps;
    day.inputTokens += ev.inputTokens;
    day.cacheReadTokens += ev.cacheReadTokens;
    day.outputTokens += ev.outputTokens;
    day.totalTokens += ev.totalTokens;
    day.qu += ev.qu;
    if (code === 2) day.byokQu += ev.qu;
    else if (code === 1) day.otherQu += ev.qu;
    else day.geminiQu += ev.qu;

    const ds = dailySeriesMap.get(lp.date);
    if (ds) {
      ds.qu += ev.qu;
      if (code === 2) ds.byokQu += ev.qu;
      else if (code === 1) ds.otherQu += ev.qu;
      else ds.geminiQu += ev.qu;
      ds.steps += ev.steps;
      ds.totalTokens += ev.totalTokens;
    }
  }

  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const bGemQu = b.geminiQu;
    const bOthQu = b.otherQu;
    const bByokQu = b.byokQu;
    b.qu = round(b.qu, 4);
    b.geminiQu = round(bGemQu, 4);
    b.otherQu = round(bOthQu, 4);
    b.byokQu = round(bByokQu, 4);
    if (isByokView) {
      b.pct = null;
    } else if (isAllView) {
      b.pct = round(
        Math.max(
          (bGemQu / geminiLimits.fiveHourLimitQu) * 100,
          (bOthQu / otherLimits.fiveHourLimitQu) * 100
        ),
        2
      );
    } else {
      const subQu = activeLimitPool === 'other' ? bOthQu : bGemQu;
      b.pct = round((subQu / fiveHourLimitQu) * 100, 2);
    }
  }

  const dailySeries = dailySeriesDates.map((d) => {
    const item = dailySeriesMap.get(d);
    let pct;
    if (isByokView) {
      pct = null;
    } else if (isAllView) {
      pct = round(
        Math.max(
          (item.geminiQu / geminiLimits.weeklyLimitQu) * 100,
          (item.otherQu / otherLimits.weeklyLimitQu) * 100
        ),
        2
      );
    } else {
      const subQu = activeLimitPool === 'other' ? item.otherQu : item.geminiQu;
      pct = round((subQu / weeklyLimitQu) * 100, 2);
    }
    return {
      date: item.date,
      label: item.label,
      qu: round(item.qu, 3),
      geminiQu: round(item.geminiQu, 3),
      otherQu: round(item.otherQu, 3),
      byokQu: round(item.byokQu, 3),
      pct,
      steps: item.steps,
      totalTokens: item.totalTokens,
    };
  });

  if (weeklyMode === 'rolling7d') {
    weeklyNextResetAt = isByokView
      ? null
      : wkEarliestTs
        ? new Date(wkEarliestTs + SEVEN_DAYS_MS).toISOString()
        : null;
  }

  const elapsedDays =
    weeklyMode === 'fixedWeekly'
      ? Math.max(1, Math.min(7, (nowMs - weeklyStartMs) / DAY_MS))
      : 7;
  const reportedFhQu = !isAllView && !isByokView
    ? (activeLimitPool === 'other' ? fhOthQu : fhGemQu)
    : fhQu;
  const reportedWkQu = !isAllView && !isByokView
    ? (activeLimitPool === 'other' ? wkOthQu : wkGemQu)
    : wkQu;
  const wkTotalTokens = wkInput + wkCache + wkOutput;
  const dailyAverageQu = round(reportedWkQu / elapsedDays, 3);
  const dailyAverageTokens = Math.round(wkTotalTokens / elapsedDays);

  let fhUsedPct;
  let fhRemainingPct;
  let nextRecoveryMs = 0;
  let nextRecoveryAt = null;
  let wkUsedPct;
  let wkRemainingPct;
  let dailyAveragePct;
  let projected7dPct;

  if (isByokView) {
    fhUsedPct = null;
    fhRemainingPct = null;
    wkUsedPct = null;
    wkRemainingPct = null;
    dailyAveragePct = null;
    projected7dPct = null;
    weeklyNextResetAt = null;
  } else if (isAllView) {
    fhUsedPct = round(
      Math.max(
        (fhGemQu / geminiLimits.fiveHourLimitQu) * 100,
        (fhOthQu / otherLimits.fiveHourLimitQu) * 100
      ),
      2
    );
    fhRemainingPct = round(Math.max(0, 100 - fhUsedPct), 2);
    nextRecoveryMs = fhEarliestTs ? Math.max(0, fhEarliestTs + FIVE_HOUR_MS - nowMs) : 0;
    nextRecoveryAt = fhEarliestTs ? new Date(fhEarliestTs + FIVE_HOUR_MS).toISOString() : null;
    wkUsedPct = round(
      Math.max(
        (wkGemQu / geminiLimits.weeklyLimitQu) * 100,
        (wkOthQu / otherLimits.weeklyLimitQu) * 100
      ),
      2
    );
    wkRemainingPct = round(Math.max(0, 100 - wkUsedPct), 2);
    dailyAveragePct = round(
      Math.max(
        ((wkGemQu / elapsedDays) / geminiLimits.weeklyLimitQu) * 100,
        ((wkOthQu / elapsedDays) / otherLimits.weeklyLimitQu) * 100
      ),
      2
    );
    projected7dPct = round(dailyAveragePct * 7, 2);
  } else {
    const subFhQu = activeLimitPool === 'other' ? fhOthQu : fhGemQu;
    const subWkQu = activeLimitPool === 'other' ? wkOthQu : wkGemQu;
    fhUsedPct = round((subFhQu / fiveHourLimitQu) * 100, 2);
    fhRemainingPct = round(Math.max(0, 100 - fhUsedPct), 2);
    nextRecoveryMs = fhEarliestTs ? Math.max(0, fhEarliestTs + FIVE_HOUR_MS - nowMs) : 0;
    nextRecoveryAt = fhEarliestTs ? new Date(fhEarliestTs + FIVE_HOUR_MS).toISOString() : null;
    wkUsedPct = round((subWkQu / weeklyLimitQu) * 100, 2);
    wkRemainingPct = round(Math.max(0, 100 - wkUsedPct), 2);
    dailyAveragePct = round(((subWkQu / elapsedDays) / weeklyLimitQu) * 100, 2);
    projected7dPct = round(dailyAveragePct * 7, 2);
  }

  // Build heatmap days & thresholds
  const activeDatesSorted = [...dayMap.keys()].sort();
  const rawDays = activeDatesSorted.map((dateStr) => {
    const d = dayMap.get(dateStr);
    if (isByokView) {
      return {
        date: d.date,
        dow: d.dow,
        steps: d.steps,
        inputTokens: d.inputTokens,
        cacheReadTokens: d.cacheReadTokens,
        outputTokens: d.outputTokens,
        totalTokens: d.totalTokens,
        qu: round(d.qu, 3),
        weeklyPct: null,
        fiveHourPct: null,
        peakFiveHourPct: null,
      };
    }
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
        byokQu: round(d.byokQu, 3),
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
    const peak5hQuForDay = peaks5h.peakByDate?.get(dateStr) || 0;
    const subDayQu = activeLimitPool === 'other' ? d.otherQu : d.geminiQu;
    return {
      date: d.date,
      dow: d.dow,
      steps: d.steps,
      inputTokens: d.inputTokens,
      cacheReadTokens: d.cacheReadTokens,
      outputTokens: d.outputTokens,
      totalTokens: d.totalTokens,
      qu: round(d.qu, 3),
      weeklyPct: round((subDayQu / weeklyLimitQu) * 100, 2),
      fiveHourPct: round((subDayQu / fiveHourLimitQu) * 100, 2),
      peakFiveHourPct: round((peak5hQuForDay / fiveHourLimitQu) * 100, 2),
    };
  });

  const thresholds = {
    weeklyPct: isByokView ? [0.25, 0.5, 1, 2] : computeThresholds(rawDays.map((d) => d.weeklyPct), false),
    fiveHourPct: isByokView ? [0.25, 0.5, 1, 2] : computeThresholds(rawDays.map((d) => d.peakFiveHourPct), false),
    qu: computeThresholds(rawDays.map((d) => d.qu), false),
    tokens: computeThresholds(rawDays.map((d) => d.totalTokens), true),
    steps: computeThresholds(rawDays.map((d) => d.steps), true),
  };

  const heatmapDays = rawDays.map((d) => ({
    ...d,
    levelWeekly: isByokView ? 0 : getLevel(d.weeklyPct, thresholds.weeklyPct),
    levelFiveHour: isByokView ? 0 : getLevel(d.peakFiveHourPct, thresholds.fiveHourPct),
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
        weeklyPct: isByokView ? null : 0,
        fiveHourPct: isByokView ? null : 0,
        peakFiveHourPct: isByokView ? null : 0,
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };

  const { currentStreak, longestStreak } = computeStreaks(activeDatesSorted, todayDate);
  const totalTokens = totalInput + totalCache + totalOutput;
  const cacheDenom = totalInput + totalCache;

  const models = buildModelBreakdown(
    events,
    totalQu,
    totalTokens,
    geminiLimits.weeklyLimitQu,
    otherLimits.weeklyLimitQu,
    resolver,
    isByokView,
    eventPoolCodes,
    eventPoolCodes ? -1 : fixedCode,
    allModelStats
  );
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
      poolRouting: routing,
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
    routingMeta,
    availableModels,
    fiveHour: {
      usedQu: round(reportedFhQu, 3),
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
      usedQu: round(reportedWkQu, 3),
      limitQu: weeklyLimitQu,
      usedPct: wkUsedPct,
      remainingPct: wkRemainingPct,
      steps: wkSteps,
      inputTokens: wkInput,
      cacheReadTokens: wkCache,
      outputTokens: wkOutput,
      totalTokens: wkTotalTokens,
      dailyAverageQu,
      dailyAverageTokens,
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
      last7d: buildConversationList(
        last7dEvents,
        metadata,
        geminiLimits,
        otherLimits,
        tzCtx,
        15,
        resolver,
        isByokView,
        last7dPoolCodes,
        eventPoolCodes ? -1 : fixedCode
      ),
      allTime: buildConversationList(
        events,
        metadata,
        geminiLimits,
        otherLimits,
        tzCtx,
        15,
        resolver,
        isByokView,
        eventPoolCodes,
        eventPoolCodes ? -1 : fixedCode
      ),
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
  const poolFilter =
    options.pool === 'gemini' || options.pool === 'other' || options.pool === 'byok'
      ? options.pool
      : 'all';
  let modelFilter = options.model && options.model !== 'all' ? String(options.model) : 'all';
  const dateStr = String(options.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid date format: "${dateStr}". Expected YYYY-MM-DD.`);
  }

  const resolver = createPoolResolver(settings);
  const allEvents = getFlattenedEvents(parsedData, settings);

  const [y, m, d] = dateStr.split('-').map(Number);
  const nextDateStr = shiftDateString(dateStr, 1);
  const [ny, nm, nd] = nextDateStr.split('-').map(Number);
  const dayStartMs = zonedLocalToUtcMs(y, m, d, 0, 0, tz);
  const dayEndMs = zonedLocalToUtcMs(ny, nm, nd, 0, 0, tz);

  // Binary search O(log N + K_day) instead of scanning all history
  const winStartIdx = lowerBoundTs(allEvents, dayStartMs - FIVE_HOUR_MS);
  const dayEndIdx = lowerBoundTs(allEvents, dayEndMs);

  const windowSlice = [];
  const slicePools = [];
  let hasMatchingModelInPool = false;
  for (let i = winStartIdx; i < dayEndIdx; i += 1) {
    const ev = allEvents[i];
    const evPool = resolver.resolve(ev.model, ev).pool;
    if (evPool === 'ignored') continue;
    if (poolFilter !== 'all' && evPool !== poolFilter) continue;
    if (modelFilter !== 'all' && ev.model === modelFilter) {
      hasMatchingModelInPool = true;
    }
    if (modelFilter === 'all' || ev.model === modelFilter) {
      windowSlice.push(ev);
      slicePools.push(evPool);
    }
  }

  if (
    modelFilter !== 'all' &&
    poolFilter !== 'all' &&
    !hasMatchingModelInPool &&
    resolver.resolve(modelFilter).pool !== poolFilter
  ) {
    modelFilter = 'all';
    windowSlice.length = 0;
    slicePools.length = 0;
    for (let i = winStartIdx; i < dayEndIdx; i += 1) {
      const ev = allEvents[i];
      const evPool = resolver.resolve(ev.model, ev).pool;
      if (evPool === 'ignored' || evPool !== poolFilter) continue;
      windowSlice.push(ev);
      slicePools.push(evPool);
    }
  }

  const isAllView = poolFilter === 'all' && modelFilter === 'all';
  let activeLimitPool = 'gemini';
  if (poolFilter === 'byok') {
    activeLimitPool = 'byok';
  } else if (poolFilter === 'other') {
    activeLimitPool = 'other';
  } else if (poolFilter === 'gemini') {
    activeLimitPool = 'gemini';
  } else if (modelFilter !== 'all') {
    if (slicePools.length > 0) {
      const hasG = slicePools.includes('gemini');
      const hasO = slicePools.includes('other');
      const hasB = slicePools.includes('byok');
      if (hasB && !hasG && !hasO) activeLimitPool = 'byok';
      else if (hasO && !hasG) activeLimitPool = 'other';
      else activeLimitPool = 'gemini';
    } else {
      const rp = resolver.resolve(modelFilter).pool;
      activeLimitPool = rp === 'byok' ? 'byok' : rp === 'other' ? 'other' : 'gemini';
    }
  }
  const isByokView = activeLimitPool === 'byok';

  const geminiLimits =
    !isByokView && poolFilter !== 'other'
      ? getEffectiveLimits(allEvents, settings, null, 'gemini', resolver)
      : null;
  const otherLimits =
    !isByokView && poolFilter !== 'gemini'
      ? getEffectiveLimits(allEvents, settings, null, 'other', resolver)
      : null;
  const activeLimits = isByokView ? null : activeLimitPool === 'other' ? otherLimits : geminiLimits;
  const fiveHourLimitQu = activeLimits ? activeLimits.fiveHourLimitQu : null;
  const weeklyLimitQu = activeLimits ? activeLimits.weeklyLimitQu : null;

  const hours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, '0')}:00`,
    qu: 0,
    geminiQu: 0,
    otherQu: 0,
    byokQu: 0,
    fiveHourPct: isByokView ? null : 0,
    weeklyPct: isByokView ? null : 0,
    steps: 0,
    totalTokens: 0,
  }));

  let peakFiveHourPct;
  if (isByokView) {
    peakFiveHourPct = null;
  } else if (isAllView) {
    const gemSlice = [];
    const othSlice = [];
    for (let i = 0; i < windowSlice.length; i += 1) {
      if (slicePools[i] === 'gemini') gemSlice.push(windowSlice[i]);
      else if (slicePools[i] === 'other') othSlice.push(windowSlice[i]);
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
    const subSlice = windowSlice.filter((_, idx) => slicePools[idx] === activeLimitPool);
    const peak5hQuForDay = computeSliceDayPeak5h(subSlice, dayStartMs, dayEndMs);
    peakFiveHourPct = round((peak5hQuForDay / fiveHourLimitQu) * 100, 2);
  }

  const dayEvents = [];
  let qu = 0;
  let gemQu = 0;
  let othQu = 0;
  let byokQu = 0;
  let steps = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;

  for (let i = 0; i < windowSlice.length; i += 1) {
    const ev = windowSlice[i];
    if (ev.tsMs >= dayStartMs && ev.tsMs < dayEndMs) {
      const evPool = slicePools[i];
      dayEvents.push(ev);
      qu += ev.qu;
      if (evPool === 'byok') byokQu += ev.qu;
      else if (evPool === 'other') othQu += ev.qu;
      else gemQu += ev.qu;
      steps += ev.steps;
      inputTokens += ev.inputTokens;
      cacheReadTokens += ev.cacheReadTokens;
      outputTokens += ev.outputTokens;
      const lp = getLocalPartsCtx(ev.tsMs, tzCtx);
      const h = hours[lp.hour];
      h.qu += ev.qu;
      if (evPool === 'byok') h.byokQu += ev.qu;
      else if (evPool === 'other') h.otherQu += ev.qu;
      else h.geminiQu += ev.qu;
      h.steps += ev.steps;
      h.totalTokens += ev.totalTokens;
    }
  }

  for (let i = 0; i < 24; i += 1) {
    const h = hours[i];
    const hGemQu = h.geminiQu;
    const hOthQu = h.otherQu;
    const hByokQu = h.byokQu;
    h.qu = round(h.qu, 3);
    h.geminiQu = round(hGemQu, 3);
    h.otherQu = round(hOthQu, 3);
    h.byokQu = round(hByokQu, 3);
    if (isByokView) {
      h.fiveHourPct = null;
      h.weeklyPct = null;
    } else if (isAllView) {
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
      const subHQu = activeLimitPool === 'other' ? hOthQu : hGemQu;
      h.fiveHourPct = round((subHQu / fiveHourLimitQu) * 100, 2);
      h.weeklyPct = round((subHQu / weeklyLimitQu) * 100, 2);
    }
  }

  const dow = getDateDow(dateStr);
  const weekday = WEEKDAY_LABELS_ZH[dow] || '';
  const dayTotalTokens = inputTokens + cacheReadTokens + outputTokens;

  const totalsObj = {
    qu: round(qu, 3),
    weeklyPct: isByokView
      ? null
      : isAllView
        ? round(
            Math.max(
              (gemQu / geminiLimits.weeklyLimitQu) * 100,
              (othQu / otherLimits.weeklyLimitQu) * 100
            ),
            2
          )
        : round(((activeLimitPool === 'other' ? othQu : gemQu) / weeklyLimitQu) * 100, 2),
    fiveHourPct: isByokView
      ? null
      : isAllView
        ? round(
            Math.max(
              (gemQu / geminiLimits.fiveHourLimitQu) * 100,
              (othQu / otherLimits.fiveHourLimitQu) * 100
            ),
            2
          )
        : round(((activeLimitPool === 'other' ? othQu : gemQu) / fiveHourLimitQu) * 100, 2),
    peakFiveHourPct,
    steps,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: dayTotalTokens,
  };
  if (isAllView) {
    totalsObj.geminiQu = round(gemQu, 3);
    totalsObj.otherQu = round(othQu, 3);
    totalsObj.byokQu = round(byokQu, 3);
    totalsObj.geminiWeeklyPct = round((gemQu / geminiLimits.weeklyLimitQu) * 100, 2);
    totalsObj.otherWeeklyPct = round((othQu / otherLimits.weeklyLimitQu) * 100, 2);
  }

  const gemLimForBreakdown = geminiLimits || otherLimits || { fiveHourLimitQu: 25, weeklyLimitQu: 100 };
  const othLimForBreakdown = otherLimits || geminiLimits || { fiveHourLimitQu: 10, weeklyLimitQu: 40 };

  return {
    date: dateStr,
    weekday,
    pool: poolFilter,
    model: modelFilter,
    totals: totalsObj,
    hours,
    models: buildModelBreakdown(
      dayEvents,
      qu,
      dayTotalTokens,
      gemLimForBreakdown.weeklyLimitQu,
      othLimForBreakdown.weeklyLimitQu,
      resolver,
      isByokView
    ),
    conversations: buildConversationList(
      dayEvents,
      parsedData.metadata || {},
      gemLimForBreakdown,
      othLimForBreakdown,
      tzCtx,
      15,
      resolver,
      isByokView
    ),
  };
}

export function applyPoolRoutingInput(currentPoolRouting, input = {}) {
  const routing = normalizePoolRouting(currentPoolRouting);
  const changes = [];
  const warnings = [];

  if (input && typeof input === 'object') {
    if (input.routingPreset) {
      const nonPresetRules = routing.rules.filter((r) => !String(r.id || '').startsWith('preset-'));
      if (input.routingPreset === 'consumer') {
        routing.unknownDefault = DEFAULT_POOL_ROUTING.unknownDefault;
        routing.modelOverrides = {};
        routing.dirDefaults = {};
        routing.rules = nonPresetRules;
        changes.push('路由预设已切换为标准订阅模式');
      } else if (input.routingPreset === 'team_enterprise') {
        routing.unknownDefault = DEFAULT_POOL_ROUTING.unknownDefault;
        routing.rules = [
          ...nonPresetRules,
          {
            id: 'preset-team-claude-byok',
            enabled: true,
            pool: 'byok',
            dir: null,
            modelPattern: 'claude-*',
            since: null,
            until: null,
            note: 'Team/Enterprise Claude PAYG',
          },
          {
            id: 'preset-team-model-claude-byok',
            enabled: true,
            pool: 'byok',
            dir: null,
            modelPattern: 'model_claude_*',
            since: null,
            until: null,
            note: 'Team/Enterprise Claude PAYG',
          },
          ...[400, 401, 402, 403, 404, 405].map((n) => ({
            id: `preset-team-placeholder-m${n}`,
            enabled: true,
            pool: 'byok',
            dir: null,
            modelPattern: `model_placeholder_m${n}`,
            since: null,
            until: null,
            note: 'Team/Enterprise Claude PAYG',
          })),
        ];
        changes.push('路由预设已切换为 Team / Enterprise（Claude 归入自接/按量池）');
      } else if (input.routingPreset === 'all_byok') {
        routing.unknownDefault = 'byok';
        routing.modelOverrides = {};
        routing.dirDefaults = {};
        routing.rules = [
          ...nonPresetRules,
          {
            id: 'preset-all-byok',
            enabled: true,
            pool: 'byok',
            dir: null,
            modelPattern: '*',
            since: null,
            until: null,
            note: 'All BYOK / PAYG',
          },
        ];
        changes.push('路由预设已切换为纯 BYOK / PAYG 模式');
      }
    }

    if (input.unknownDefault === 'other' || input.unknownDefault === 'byok') {
      routing.unknownDefault = input.unknownDefault;
      changes.push(
        `未识别模型默认归属已设为 ${input.unknownDefault === 'byok' ? '自接 API / BYOK' : '官方第三方池'}`
      );
    }

    if (input.modelOverrides && typeof input.modelOverrides === 'object' && !Array.isArray(input.modelOverrides)) {
      let updatedCount = 0;
      for (const [rawModel, target] of Object.entries(input.modelOverrides)) {
        const modelKey = String(rawModel || '').trim().slice(0, 256);
        if (!modelKey) continue;
        const lower = modelKey.toLowerCase();
        for (const existingKey of Object.keys(routing.modelOverrides)) {
          if (existingKey.toLowerCase() === lower) {
            delete routing.modelOverrides[existingKey];
          }
        }
        if (target === null) {
          updatedCount += 1;
        } else if (ROUTING_TARGET_SET.has(target)) {
          routing.modelOverrides[modelKey] = target;
          updatedCount += 1;
        } else {
          warnings.push(`无效的模型归属目标 "${target}"（模型 ${modelKey}），已忽略。`);
        }
      }
      if (updatedCount > 0) {
        changes.push('模型归属覆盖已更新');
      }
    }

    if (input.dirDefaults && typeof input.dirDefaults === 'object' && !Array.isArray(input.dirDefaults)) {
      let updatedCount = 0;
      for (const [rawDir, target] of Object.entries(input.dirDefaults)) {
        const dirKey = String(rawDir || '').trim().slice(0, 128);
        if (!dirKey) continue;
        const lower = dirKey.toLowerCase();
        for (const existingKey of Object.keys(routing.dirDefaults)) {
          if (existingKey.toLowerCase() === lower) {
            delete routing.dirDefaults[existingKey];
          }
        }
        if (target === null) {
          updatedCount += 1;
        } else if (DIR_DEFAULT_TARGET_SET.has(target)) {
          routing.dirDefaults[dirKey] = target;
          updatedCount += 1;
        } else {
          warnings.push(`无效的目录路由目标 "${target}"（目录 ${dirKey}），已忽略。`);
        }
      }
      if (updatedCount > 0) {
        changes.push('目录级路由规则已更新');
      }
    }

    if (Array.isArray(input.routingRules)) {
      routing.rules = normalizePoolRouting({ rules: input.routingRules }).rules;
      changes.push('自定义路由规则已更新');
    }

    if (Array.isArray(input.dismissReviewModels)) {
      const merged = [...routing.dismissedReviewModels, ...input.dismissReviewModels];
      routing.dismissedReviewModels = normalizePoolRouting({ dismissedReviewModels: merged }).dismissedReviewModels;
      if (input.dismissReviewModels.length > 0) {
        changes.push('已忽略指定未识别模型提醒');
      }
    }
  }

  return {
    poolRouting: normalizePoolRouting(routing),
    changes,
    warnings,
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
    poolRouting: normalizePoolRouting(currentSettings.poolRouting),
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
      if (input.timezone !== next.timezone) {
        next.timezone = input.timezone;
        changes.push(`时区已设为 ${input.timezone}`);
      }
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

  const routingRes = applyPoolRoutingInput(next.poolRouting, input);
  next.poolRouting = routingRes.poolRouting;
  for (const c of routingRes.changes) changes.push(c);
  for (const w of routingRes.warnings) warnings.push(w);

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
