import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_MODEL_WEIGHTS = {
  neon: 1.0,
  carbon: 0.65,
  helium: 0.5,
  hydrogen: 0.2,
  legacy: 0.75,
};

export const DEFAULT_SETTINGS = {
  planPreset: 'pro',
  fiveHourLimitQu: 25,
  weeklyLimitQu: 100,
  weeklyMode: 'rolling7d',
  weeklyResetDay: 1,
  weeklyResetHour: 0,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  modelWeights: { ...DEFAULT_MODEL_WEIGHTS },
  lastCalibratedAt: null,
  calibratedFiveHour: false,
  calibratedWeekly: false,
};

const tzValidityCache = new Map();

export function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  const cached = tzValidityCache.get(tz);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    Intl.DateTimeFormat('en-CA', { timeZone: tz });
    valid = true;
  } catch {
    valid = false;
  }
  if (tzValidityCache.size > 512) tzValidityCache.clear();
  tzValidityCache.set(tz, valid);
  return valid;
}

export function resolveDataDir(argv = process.argv.slice(2)) {
  let candidate = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      candidate = arg.slice('--data-dir='.length);
    } else if (arg.startsWith('--data_dir=')) {
      candidate = arg.slice('--data_dir='.length);
    } else if ((arg === '--data-dir' || arg === '--data_dir') && i + 1 < argv.length) {
      candidate = argv[i + 1];
      i += 1;
    }
  }
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (
    !trimmed ||
    trimmed === '${PLUGIN_DATA}' ||
    /^\$\{[^}]+\}$/.test(trimmed) ||
    trimmed.includes('${PLUGIN_DATA}')
  ) {
    return path.join(PLUGIN_ROOT, 'data');
  }
  return path.resolve(trimmed);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data);
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EEXIST' || err.code === 'EBUSY')) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore if missing
      }
      fs.renameSync(tmpPath, filePath);
    } else {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }
}

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function normalizeSettings(input) {
  const src = input && typeof input === 'object' ? input : {};
  const fallbackTz = isValidTimezone(DEFAULT_SETTINGS.timezone)
    ? DEFAULT_SETTINGS.timezone
    : 'UTC';
  const timezone = isValidTimezone(src.timezone) ? src.timezone : fallbackTz;
  const rawPreset = src.planPreset === 'ultra' ? 'ultra5x' : src.planPreset;
  const planPreset = ['free', 'pro', 'ultra5x', 'ultra20x', 'auto', 'custom'].includes(rawPreset)
    ? rawPreset
    : DEFAULT_SETTINGS.planPreset;
  const weeklyMode = src.weeklyMode === 'fixedWeekly' ? 'fixedWeekly' : 'rolling7d';
  const weeklyResetDay = Number.isInteger(src.weeklyResetDay) && src.weeklyResetDay >= 0 && src.weeklyResetDay <= 6
    ? src.weeklyResetDay
    : DEFAULT_SETTINGS.weeklyResetDay;
  const weeklyResetHour = Number.isInteger(src.weeklyResetHour) && src.weeklyResetHour >= 0 && src.weeklyResetHour <= 23
    ? src.weeklyResetHour
    : DEFAULT_SETTINGS.weeklyResetHour;

  const fiveHourLimitQu = Number.isFinite(Number(src.fiveHourLimitQu)) && Number(src.fiveHourLimitQu) > 0
    ? Number(src.fiveHourLimitQu)
    : DEFAULT_SETTINGS.fiveHourLimitQu;
  const weeklyLimitQu = Number.isFinite(Number(src.weeklyLimitQu)) && Number(src.weeklyLimitQu) > 0
    ? Number(src.weeklyLimitQu)
    : DEFAULT_SETTINGS.weeklyLimitQu;

  const weightsIn = src.modelWeights && typeof src.modelWeights === 'object' ? src.modelWeights : {};
  const modelWeights = { ...DEFAULT_MODEL_WEIGHTS };
  for (const key of Object.keys(DEFAULT_MODEL_WEIGHTS)) {
    const val = Number(weightsIn[key]);
    if (Number.isFinite(val) && val > 0 && val <= 20) {
      modelWeights[key] = val;
    }
  }

  return {
    planPreset,
    fiveHourLimitQu,
    weeklyLimitQu,
    weeklyMode,
    weeklyResetDay,
    weeklyResetHour,
    timezone,
    modelWeights,
    lastCalibratedAt: typeof src.lastCalibratedAt === 'string' ? src.lastCalibratedAt : null,
    calibratedFiveHour: Boolean(src.calibratedFiveHour),
    calibratedWeekly: Boolean(src.calibratedWeekly),
  };
}

export function loadSettings(dataDir) {
  const filePath = path.join(dataDir, 'settings.json');
  const raw = safeReadJson(filePath);
  return normalizeSettings(raw);
}

export function saveSettings(dataDir, settings) {
  const normalized = normalizeSettings(settings);
  const filePath = path.join(dataDir, 'settings.json');
  atomicWriteJson(filePath, normalized);
  return normalized;
}

export function loadTranscriptCache(dataDir) {
  const filePath = path.join(dataDir, 'transcript-cache.json');
  const raw = safeReadJson(filePath);
  if (
    !raw ||
    typeof raw !== 'object' ||
    raw.version !== 2 ||
    !Array.isArray(raw.models) ||
    !raw.files ||
    typeof raw.files !== 'object'
  ) {
    return { version: 2, models: [], files: {} };
  }
  return raw;
}

export function saveTranscriptCache(dataDir, cache) {
  const filePath = path.join(dataDir, 'transcript-cache.json');
  atomicWriteJson(filePath, {
    version: 2,
    updatedAt: new Date().toISOString(),
    models: Array.isArray(cache.models) ? cache.models : [],
    files: cache.files || {},
  });
}
