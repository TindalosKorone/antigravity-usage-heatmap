import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

export const OTHER_DEFAULT_LIMITS = {
  free: { fiveHourLimitQu: 2, weeklyLimitQu: 8 },
  pro: { fiveHourLimitQu: 10, weeklyLimitQu: 40 },
  ultra5x: { fiveHourLimitQu: 50, weeklyLimitQu: 200 },
  ultra20x: { fiveHourLimitQu: 200, weeklyLimitQu: 800 },
};

const ROUTING_TARGET_SET = new Set(['gemini', 'other', 'byok', 'ignored']);
const DIR_DEFAULT_TARGET_SET = new Set(['auto', 'gemini', 'other', 'byok', 'ignored']);
const FORBIDDEN_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_MODEL_OVERRIDES = 500;
const MAX_DIR_DEFAULTS = 32;
const MAX_ROUTING_RULES = 100;
const MAX_DISMISSED_REVIEW_MODELS = 500;

export const DEFAULT_POOL_ROUTING = {
  unknownDefault: 'other',
  modelOverrides: {},
  dirDefaults: {},
  rules: [],
  dismissedReviewModels: [],
};

export function normalizePoolRouting(input) {
  const src = input && typeof input === 'object' ? input : {};
  const unknownDefault = src.unknownDefault === 'byok' ? 'byok' : 'other';

  const modelOverrides = {};
  if (src.modelOverrides && typeof src.modelOverrides === 'object' && !Array.isArray(src.modelOverrides)) {
    const seenLower = new Map();
    const entries = Object.entries(src.modelOverrides);
    for (let i = 0; i < entries.length; i += 1) {
      const [rawKey, rawVal] = entries[i];
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim().slice(0, 256);
      if (!key || !ROUTING_TARGET_SET.has(rawVal)) continue;
      const lower = key.toLowerCase();
      if (FORBIDDEN_OBJ_KEYS.has(lower)) continue;
      if (seenLower.has(lower)) {
        const prevKey = seenLower.get(lower);
        if (prevKey !== key) delete modelOverrides[prevKey];
      } else if (seenLower.size >= MAX_MODEL_OVERRIDES) {
        continue;
      }
      seenLower.set(lower, key);
      modelOverrides[key] = rawVal;
    }
  }

  const dirDefaults = {};
  if (src.dirDefaults && typeof src.dirDefaults === 'object' && !Array.isArray(src.dirDefaults)) {
    const seenLower = new Map();
    const entries = Object.entries(src.dirDefaults);
    for (let i = 0; i < entries.length; i += 1) {
      const [rawKey, rawVal] = entries[i];
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim().slice(0, 128);
      if (!key || !DIR_DEFAULT_TARGET_SET.has(rawVal)) continue;
      const lower = key.toLowerCase();
      if (FORBIDDEN_OBJ_KEYS.has(lower)) continue;
      if (seenLower.has(lower)) {
        const prevKey = seenLower.get(lower);
        if (prevKey !== key) delete dirDefaults[prevKey];
      } else if (seenLower.size >= MAX_DIR_DEFAULTS) {
        continue;
      }
      seenLower.set(lower, key);
      dirDefaults[key] = rawVal;
    }
  }

  const rules = [];
  if (Array.isArray(src.rules)) {
    for (let i = 0; i < src.rules.length && rules.length < MAX_ROUTING_RULES; i += 1) {
      const r = src.rules[i];
      if (!r || typeof r !== 'object') continue;
      if (!ROUTING_TARGET_SET.has(r.pool)) continue;

      let since = null;
      let sinceMs = null;
      if (typeof r.since === 'string' && r.since.trim()) {
        const parsed = Date.parse(r.since.trim());
        if (!Number.isFinite(parsed)) continue;
        sinceMs = parsed;
        since = new Date(parsed).toISOString();
      }

      let until = null;
      let untilMs = null;
      if (typeof r.until === 'string' && r.until.trim()) {
        const parsed = Date.parse(r.until.trim());
        if (!Number.isFinite(parsed)) continue;
        untilMs = parsed;
        until = new Date(parsed).toISOString();
      }

      if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) continue;

      const id =
        typeof r.id === 'string' && r.id.trim()
          ? r.id.trim().slice(0, 64)
          : `rule-${rules.length + 1}`;
      const dir = typeof r.dir === 'string' && r.dir.trim() ? r.dir.trim().slice(0, 128) : null;
      const modelPattern =
        typeof r.modelPattern === 'string' && r.modelPattern.trim()
          ? r.modelPattern.trim().slice(0, 256)
          : null;
      const ruleObj = {
        id,
        enabled: r.enabled !== false,
        pool: r.pool,
        dir,
        modelPattern,
        since,
        until,
      };
      if (typeof r.note === 'string' && r.note.trim()) {
        ruleObj.note = r.note.trim().slice(0, 120);
      }
      rules.push(ruleObj);
    }
  }

  const dismissedReviewModels = [];
  if (Array.isArray(src.dismissedReviewModels)) {
    const seen = new Set();
    for (let i = 0; i < src.dismissedReviewModels.length && dismissedReviewModels.length < MAX_DISMISSED_REVIEW_MODELS; i += 1) {
      const raw = src.dismissedReviewModels[i];
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim().slice(0, 256);
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      dismissedReviewModels.push(trimmed);
    }
  }

  return {
    unknownDefault,
    modelOverrides,
    dirDefaults,
    rules,
    dismissedReviewModels,
  };
}

export const DEFAULT_SETTINGS = {
  planPreset: 'pro',
  fiveHourLimitQu: 25,
  weeklyLimitQu: 100,
  otherFiveHourLimitQu: 10,
  otherWeeklyLimitQu: 40,
  weeklyMode: 'rolling7d',
  weeklyResetDay: 1,
  weeklyResetHour: 0,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  modelWeights: { ...DEFAULT_MODEL_WEIGHTS },
  lastCalibratedAt: null,
  calibratedFiveHour: false,
  calibratedWeekly: false,
  calibratedOtherFiveHour: false,
  calibratedOtherWeekly: false,
  lastCalibratedOtherAt: null,
  poolRouting: normalizePoolRouting(DEFAULT_POOL_ROUTING),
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
  const otherPresetDefaults = OTHER_DEFAULT_LIMITS[planPreset] || OTHER_DEFAULT_LIMITS.pro;
  const otherFiveHourLimitQu = Number.isFinite(Number(src.otherFiveHourLimitQu)) && Number(src.otherFiveHourLimitQu) > 0
    ? Number(src.otherFiveHourLimitQu)
    : otherPresetDefaults.fiveHourLimitQu;
  const otherWeeklyLimitQu = Number.isFinite(Number(src.otherWeeklyLimitQu)) && Number(src.otherWeeklyLimitQu) > 0
    ? Number(src.otherWeeklyLimitQu)
    : otherPresetDefaults.weeklyLimitQu;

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
    otherFiveHourLimitQu,
    otherWeeklyLimitQu,
    weeklyMode,
    weeklyResetDay,
    weeklyResetHour,
    timezone,
    modelWeights,
    lastCalibratedAt: typeof src.lastCalibratedAt === 'string' ? src.lastCalibratedAt : null,
    calibratedFiveHour: Boolean(src.calibratedFiveHour),
    calibratedWeekly: Boolean(src.calibratedWeekly),
    calibratedOtherFiveHour: Boolean(src.calibratedOtherFiveHour),
    calibratedOtherWeekly: Boolean(src.calibratedOtherWeekly),
    lastCalibratedOtherAt: typeof src.lastCalibratedOtherAt === 'string' ? src.lastCalibratedOtherAt : null,
    poolRouting: normalizePoolRouting(src.poolRouting),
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

function openCacheDb(dataDir) {
  ensureDir(dataDir);
  const dbPath = path.join(dataDir, 'usage-cache.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS cache_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS models (
        idx INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS transcript_files (
        file_key TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        parsed_bytes INTEGER NOT NULL,
        compacted INTEGER NOT NULL DEFAULT 0,
        records_json TEXT NOT NULL
      );
    `);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
    throw err;
  }
}

function buildDedupeModelMap(rawModels) {
  const deduped = [];
  const nameToIdx = new Map();
  const remap = [];
  let remapped = false;
  for (let i = 0; i < rawModels.length; i += 1) {
    const name = typeof rawModels[i] === 'string' && rawModels[i].trim() ? rawModels[i].trim() : 'legacy';
    let targetIdx = nameToIdx.get(name);
    if (targetIdx === undefined) {
      targetIdx = deduped.length;
      deduped.push(name);
      nameToIdx.set(name, targetIdx);
    }
    remap[i] = targetIdx;
    if (targetIdx !== i) remapped = true;
  }
  return { models: deduped, remap, remapped };
}

function remapRecords(records, remap) {
  const out = new Array(records.length);
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    const oldIdx = r[1];
    const newIdx = Number.isInteger(oldIdx) && remap[oldIdx] !== undefined ? remap[oldIdx] : oldIdx;
    if (newIdx === oldIdx) {
      out[i] = r;
    } else if (r.length >= 6) {
      out[i] = [r[0], newIdx, r[2], r[3], r[4], r[5]];
    } else {
      out[i] = [r[0], newIdx, r[2], r[3], r[4]];
    }
  }
  return out;
}

export function loadCacheStore(dataDir) {
  const db = openCacheDb(dataDir);
  try {
    const modelRows = db.prepare('SELECT idx, name FROM models ORDER BY idx ASC').all();
    const models = [];
    for (let i = 0; i < modelRows.length; i += 1) {
      const row = modelRows[i];
      if (!Number.isInteger(row.idx) || row.idx < 0) continue;
      models[row.idx] = typeof row.name === 'string' && row.name ? row.name : 'legacy';
    }
    const cleanModels = Array.from(
      { length: models.length },
      (_, i) => (typeof models[i] === 'string' && models[i] ? models[i] : 'legacy')
    );

    const fileRows = db
      .prepare('SELECT file_key, mtime_ms, size, parsed_bytes, compacted, records_json FROM transcript_files')
      .all();
    const files = {};
    for (let i = 0; i < fileRows.length; i += 1) {
      const row = fileRows[i];
      let records;
      try {
        records = JSON.parse(row.records_json);
      } catch {
        continue;
      }
      if (!Array.isArray(records)) continue;
      files[row.file_key] = {
        m: row.mtime_ms,
        s: row.size,
        b: row.parsed_bytes,
        c: Boolean(row.compacted),
        r: records,
      };
    }

    if (fileRows.length === 0) {
      const migratedRow = db
        .prepare("SELECT value FROM cache_meta WHERE key = 'migrated_v2'")
        .get();
      if (!migratedRow || migratedRow.value !== '1') {
        const legacyPath = path.join(dataDir, 'transcript-cache.json');
        const legacy = safeReadJson(legacyPath);
        if (
          legacy &&
          typeof legacy === 'object' &&
          legacy.version === 2 &&
          Array.isArray(legacy.models) &&
          legacy.files &&
          typeof legacy.files === 'object'
        ) {
          const { models: migratedModels, remap, remapped } = buildDedupeModelMap(legacy.models);
          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec('DELETE FROM models;');
            const insModel = db.prepare('INSERT INTO models (idx, name) VALUES (?, ?)');
            for (let i = 0; i < migratedModels.length; i += 1) {
              insModel.run(i, migratedModels[i]);
            }
            const insFile = db.prepare(
              'INSERT OR REPLACE INTO transcript_files (file_key, mtime_ms, size, parsed_bytes, compacted, records_json) VALUES (?, ?, ?, ?, ?, ?)'
            );
            const migratedFiles = {};
            for (const [key, entry] of Object.entries(legacy.files)) {
              if (!entry || typeof entry !== 'object' || !Array.isArray(entry.r)) continue;
              const mtimeMs = Number.isFinite(entry.m) ? entry.m : 0;
              const size = Number.isFinite(entry.s) ? entry.s : 0;
              const parsedBytes = Number.isFinite(entry.b) ? entry.b : size;
              const recs = remapped ? remapRecords(entry.r, remap) : entry.r;
              insFile.run(key, mtimeMs, size, parsedBytes, 0, JSON.stringify(recs));
              migratedFiles[key] = { m: mtimeMs, s: size, b: parsedBytes, c: false, r: recs };
            }
            db.prepare("INSERT OR REPLACE INTO cache_meta (key, value) VALUES ('migrated_v2', '1')").run();
            db.exec('COMMIT');
            return { version: 3, models: migratedModels, files: migratedFiles };
          } catch (err) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // Ignore rollback failure
            }
            throw err;
          }
        }
      }
    }

    return { version: 3, models: cleanModels, files };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

export function commitCacheDelta(dataDir, delta) {
  if (!delta || typeof delta !== 'object') return { models: [], remapped: false };
  const replaceAll = Boolean(delta.replaceAll);
  const callerModels = Array.isArray(delta.models) ? delta.models : [];
  const newModels = Array.isArray(delta.newModels) ? delta.newModels : [];
  const upserts = Array.isArray(delta.upserts) ? delta.upserts : [];
  const deletes = Array.isArray(delta.deletes) ? delta.deletes : [];

  if (!replaceAll && callerModels.length === 0 && newModels.length === 0 && upserts.length === 0 && deletes.length === 0) {
    return { models: [], remapped: false };
  }

  const db = openCacheDb(dataDir);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      let dbModels = [];
      let remapped = false;
      let callerIdxToDbIdx = [];

      if (replaceAll) {
        db.exec('DELETE FROM transcript_files; DELETE FROM models;');
        const dedup = buildDedupeModelMap(callerModels);
        dbModels = dedup.models;
        callerIdxToDbIdx = dedup.remap;
        remapped = dedup.remapped;
        const insModel = db.prepare('INSERT INTO models (idx, name) VALUES (?, ?)');
        for (let i = 0; i < dbModels.length; i += 1) {
          insModel.run(i, dbModels[i]);
        }
        db.prepare("INSERT OR REPLACE INTO cache_meta (key, value) VALUES ('migrated_v2', '1')").run();
      } else {
        const rows = db.prepare('SELECT idx, name FROM models ORDER BY idx ASC').all();
        const dbNameToIdx = new Map();
        let nextIdx = 0;
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          if (!Number.isInteger(r.idx) || r.idx < 0) continue;
          const name = typeof r.name === 'string' && r.name ? r.name : 'legacy';
          dbModels[r.idx] = name;
          if (!dbNameToIdx.has(name)) dbNameToIdx.set(name, r.idx);
          if (r.idx >= nextIdx) nextIdx = r.idx + 1;
        }
        dbModels = Array.from(
          { length: dbModels.length },
          (_, i) => (typeof dbModels[i] === 'string' && dbModels[i] ? dbModels[i] : 'legacy')
        );

        const insModel = db.prepare('INSERT OR IGNORE INTO models (idx, name) VALUES (?, ?)');
        const ensureModel = (rawName) => {
          const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'legacy';
          let dbIdx = dbNameToIdx.get(name);
          if (dbIdx === undefined) {
            dbIdx = nextIdx;
            nextIdx += 1;
            insModel.run(dbIdx, name);
            dbNameToIdx.set(name, dbIdx);
            dbModels[dbIdx] = name;
          }
          return dbIdx;
        };

        for (let i = 0; i < callerModels.length; i += 1) {
          const dbIdx = ensureModel(callerModels[i]);
          callerIdxToDbIdx[i] = dbIdx;
          if (dbIdx !== i) remapped = true;
        }
        for (let i = 0; i < newModels.length; i += 1) {
          const [cIdx, name] = newModels[i];
          const dbIdx = ensureModel(name);
          if (Number.isInteger(cIdx) && cIdx >= 0) {
            callerIdxToDbIdx[cIdx] = dbIdx;
            if (dbIdx !== cIdx) remapped = true;
          }
        }
      }

      if (upserts.length > 0) {
        const insFile = db.prepare(
          'INSERT OR REPLACE INTO transcript_files (file_key, mtime_ms, size, parsed_bytes, compacted, records_json) VALUES (?, ?, ?, ?, ?, ?)'
        );
        for (let i = 0; i < upserts.length; i += 1) {
          const [fileKey, entry] = upserts[i];
          const recs = remapped ? remapRecords(entry.r, callerIdxToDbIdx) : entry.r;
          insFile.run(
            fileKey,
            entry.m,
            entry.s,
            entry.b,
            entry.c ? 1 : 0,
            JSON.stringify(recs)
          );
        }
        if (!replaceAll) {
          db.prepare("INSERT OR REPLACE INTO cache_meta (key, value) VALUES ('migrated_v2', '1')").run();
        }
      }

      if (!replaceAll && deletes.length > 0) {
        const delFile = db.prepare('DELETE FROM transcript_files WHERE file_key = ?');
        for (let i = 0; i < deletes.length; i += 1) {
          delFile.run(deletes[i]);
        }
      }

      db.exec('COMMIT');
      return { models: dbModels, remapped };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}
