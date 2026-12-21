import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadTranscriptCache, saveTranscriptCache } from './store.mjs';

const SKIP_TYPE_BUFS = [
  Buffer.from('"type":"GENERIC"'),
  Buffer.from('"type":"USER_INPUT"'),
  Buffer.from('"type":"SYSTEM_MESSAGE"'),
  Buffer.from('"type":"ERROR_MESSAGE"'),
];
const KEY_IN_BUF = Buffer.from('"input_tokens"');
const KEY_OUT_BUF = Buffer.from('"output_tokens"');

const RE_IN = /"input_tokens"\s*:\s*(\d+)/;
const RE_CA = /"cache_read_tokens"\s*:\s*(\d+)/;
const RE_OUT = /"output_tokens"\s*:\s*(\d+)/;
const RE_TS = /"created_at"\s*:\s*"([^"]+)"/;
const RE_MODEL = /"model"\s*:\s*"([^"]+)"/;
const RE_TYPE = /"type"\s*:\s*"([^"]+)"/;

const RECENT_CACHE_TTL_MS = 5000;

const memoryCache = new Map();

function dedupeResolvedPaths(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    const trimmed = p.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

export function getAntigravityDataDirs(options = {}) {
  if (Array.isArray(options.antigravityDirs) && options.antigravityDirs.length > 0) {
    const resolved = dedupeResolvedPaths(options.antigravityDirs);
    if (resolved.length > 0) return resolved;
  }
  if (typeof options.antigravityDir === 'string' && options.antigravityDir.trim()) {
    return [path.resolve(options.antigravityDir.trim())];
  }
  if (typeof process.env.ANTIGRAVITY_DATA_DIR === 'string' && process.env.ANTIGRAVITY_DATA_DIR.trim()) {
    const envDirs = dedupeResolvedPaths(process.env.ANTIGRAVITY_DATA_DIR.split(path.delimiter));
    if (envDirs.length > 0) return envDirs;
  }

  const candidates = dedupeResolvedPaths([
    process.env.ANTIGRAVITY_APP_DATA_DIR || '',
    path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    path.join(os.homedir(), '.gemini', 'antigravity'),
  ]);
  const existing = candidates.filter((dir) => {
    try {
      return fs.existsSync(dir);
    } catch {
      return false;
    }
  });
  if (existing.length > 0) return existing;
  return [candidates[0] || path.resolve(os.homedir(), '.gemini', 'antigravity')];
}

export function getAntigravityDataDir(options = {}) {
  return getAntigravityDataDirs(options)[0];
}

function toNonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function internModel(modelName, modelToIdx, models) {
  const name = typeof modelName === 'string' && modelName.trim() ? modelName.trim() : 'legacy';
  let idx = modelToIdx.get(name);
  if (idx === undefined) {
    idx = models.length;
    models.push(name);
    modelToIdx.set(name, idx);
  }
  return idx;
}

function parseLineFallback(lineBuf, modelToIdx, models) {
  let obj;
  try {
    obj = JSON.parse(lineBuf.toString('utf8'));
  } catch {
    return { parsed: false, record: null };
  }
  if (!obj || typeof obj !== 'object') return { parsed: true, record: null };
  if (!('input_tokens' in obj) && !('output_tokens' in obj)) return { parsed: true, record: null };

  const tsMs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : Number(obj.created_at);
  if (!Number.isFinite(tsMs) || tsMs <= 0) return { parsed: true, record: null };

  let model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : '';
  if (!model) {
    model = obj.type === 'CHECKPOINT' ? 'checkpoint' : 'legacy';
  }
  const modelIdx = internModel(model, modelToIdx, models);
  const inputTokens = toNonNegInt(obj.input_tokens);
  const cacheReadTokens = toNonNegInt(obj.cache_read_tokens);
  const outputTokens = toNonNegInt(obj.output_tokens);

  return {
    parsed: true,
    record: [tsMs, modelIdx, inputTokens, cacheReadTokens, outputTokens],
  };
}

function parseTranscriptBuffer(buf, baseOffset, modelToIdx, models) {
  const records = [];
  const len = buf.length;
  let pos = 0;
  let parsedBytes = baseOffset;

  while (pos < len) {
    const rawNl = buf.indexOf(0x0a, pos);
    const hasNewline = rawNl !== -1;
    const nl = hasNewline ? rawNl : len;
    let lineEnd = nl;
    if (lineEnd > pos && buf[lineEnd - 1] === 0x0d) {
      lineEnd -= 1;
    }
    const lineLen = lineEnd - pos;

    if (lineLen <= 2) {
      if (hasNewline) parsedBytes = baseOffset + rawNl + 1;
      else parsedBytes = baseOffset + len;
      pos = hasNewline ? rawNl + 1 : len;
      continue;
    }

    // Fast skip for common non-token step types on tiny header prefix
    const headEnd = pos + Math.min(lineLen, 260);
    const head = buf.subarray(pos, headEnd);
    let skip = false;
    for (let k = 0; k < SKIP_TYPE_BUFS.length; k += 1) {
      if (head.indexOf(SKIP_TYPE_BUFS[k]) !== -1) {
        if (head.indexOf(KEY_IN_BUF) === -1 && head.indexOf(KEY_OUT_BUF) === -1) {
          skip = true;
        }
        break;
      }
    }

    if (skip) {
      if (hasNewline) {
        parsedBytes = baseOffset + rawNl + 1;
      } else {
        // Confirm EOF non-newline line is actually complete JSON before consuming it
        const lastByte = buf[lineEnd - 1];
        if (lastByte === 0x7d) {
          parsedBytes = baseOffset + len;
        }
      }
      pos = hasNewline ? rawNl + 1 : len;
      continue;
    }

    // Fast extract from header metadata slice (<= 640 bytes)
    const metaLen = Math.min(lineLen, 640);
    const metaBuf = buf.subarray(pos, pos + metaLen);
    const hasIn = metaBuf.indexOf(KEY_IN_BUF) !== -1;
    const hasOut = hasIn || metaBuf.indexOf(KEY_OUT_BUF) !== -1;

    let handled = false;
    if (hasOut) {
      const s = metaBuf.toString('utf8');
      const mTs = RE_TS.exec(s);
      const mIn = RE_IN.exec(s);
      const mOut = RE_OUT.exec(s);
      const completeInMeta = mTs && (mIn || mOut) && (lineLen <= 640 || (mIn && mOut));
      if (completeInMeta) {
        const tsMs = Date.parse(mTs[1]);
        if (Number.isFinite(tsMs) && tsMs > 0) {
          const mCa = RE_CA.exec(s);
          const mModel = RE_MODEL.exec(s);
          const mType = RE_TYPE.exec(s);
          const rawModel = mModel && mModel[1] ? mModel[1].trim() : '';
          const model = rawModel || (mType && mType[1] === 'CHECKPOINT' ? 'checkpoint' : 'legacy');
          const modelIdx = internModel(model, modelToIdx, models);
          const inputTokens = mIn ? toNonNegInt(mIn[1]) : 0;
          const cacheReadTokens = mCa ? toNonNegInt(mCa[1]) : 0;
          const outputTokens = mOut ? toNonNegInt(mOut[1]) : 0;
          records.push([tsMs, modelIdx, inputTokens, cacheReadTokens, outputTokens]);
          handled = true;
          if (hasNewline) {
            parsedBytes = baseOffset + rawNl + 1;
          } else if (buf[lineEnd - 1] === 0x7d) {
            parsedBytes = baseOffset + len;
          }
        }
      }
    }

    if (!handled) {
      const lineBuf = buf.subarray(pos, lineEnd);
      const mayHaveTokens = hasOut || lineBuf.indexOf(KEY_IN_BUF) !== -1 || lineBuf.indexOf(KEY_OUT_BUF) !== -1;
      if (mayHaveTokens) {
        const fb = parseLineFallback(lineBuf, modelToIdx, models);
        if (fb.parsed) {
          if (fb.record) records.push(fb.record);
          parsedBytes = hasNewline ? baseOffset + rawNl + 1 : baseOffset + len;
        } else if (hasNewline) {
          // Malformed middle line terminated by newline: advance past it safely
          parsedBytes = baseOffset + rawNl + 1;
        }
        // If EOF line without newline failed JSON.parse, keep parsedBytes at previous newline!
      } else if (hasNewline) {
        parsedBytes = baseOffset + rawNl + 1;
      } else if (buf[lineEnd - 1] === 0x7d) {
        // Check tail line validity so partial writes at EOF aren't skipped
        try {
          JSON.parse(lineBuf.toString('utf8'));
          parsedBytes = baseOffset + len;
        } catch {
          // Leave parsedBytes before this partial line
        }
      }
    }

    pos = hasNewline ? rawNl + 1 : len;
  }

  return { records, parsedBytes };
}

function parseTranscriptFull(filePath, modelToIdx, models) {
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return { records: [], parsedBytes: 0 };
  }
  return parseTranscriptBuffer(buf, 0, modelToIdx, models);
}

function parseTranscriptDelta(filePath, fromOffset, totalSize, modelToIdx, models) {
  const deltaLen = totalSize - fromOffset;
  if (deltaLen <= 0) {
    return { records: [], parsedBytes: fromOffset };
  }
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(deltaLen);
    let bytesRead = 0;
    while (bytesRead < deltaLen) {
      const n = fs.readSync(fd, buf, bytesRead, deltaLen - bytesRead, fromOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    const slice = bytesRead < deltaLen ? buf.subarray(0, bytesRead) : buf;
    return parseTranscriptBuffer(slice, fromOffset, modelToIdx, models);
  } catch {
    return parseTranscriptFull(filePath, modelToIdx, models);
  } finally {
    if (fd !== -1) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function getDbSignature(antigravityDir) {
  const dbPath = path.join(antigravityDir, 'conversation_summaries.db');
  const walPath = `${dbPath}-wal`;
  let dbStat;
  try {
    dbStat = fs.statSync(dbPath);
  } catch {
    return null;
  }
  let walSig = '0:0';
  try {
    const walStat = fs.statSync(walPath);
    walSig = `${walStat.mtimeMs}:${walStat.size}`;
  } catch {
    // Missing WAL is normal
  }
  return `${dbStat.mtimeMs}:${dbStat.size}|${walSig}`;
}

function normalizeDbTimestamp(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('0001-')) return null;
  const parsed = Date.parse(trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T'));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return new Date(parsed).toISOString();
}

function readConversationMetadata(antigravityDir) {
  const dbPath = path.join(antigravityDir, 'conversation_summaries.db');
  const metadata = {};
  if (!fs.existsSync(dbPath)) {
    return { metadata, dbAvailable: false };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT conversation_id, title, parent_conversation_id, project_id, last_modified_time FROM conversation_summaries'
      )
      .all();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const id = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
      if (!id) continue;
      metadata[id] = {
        id,
        title: typeof row.title === 'string' ? row.title.trim() : '',
        parentId: typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '',
        projectId: typeof row.project_id === 'string' ? row.project_id.trim() : '',
        lastModifiedAt: normalizeDbTimestamp(row.last_modified_time),
      };
    }
    return { metadata, dbAvailable: true };
  } catch {
    return { metadata, dbAvailable: false };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

export function scanUsageData(dataDir, options = {}) {
  const startedAt = Date.now();
  const resolvedDataDir = path.resolve(dataDir);
  const forceRescan = Boolean(options.forceRescan);
  const allowRecentCache = Boolean(options.allowRecentCache);
  const antigravityDirs = getAntigravityDataDirs(options);
  const antigravityDir = antigravityDirs[0];
  const dirsKey = antigravityDirs.join('\0');

  let mem = memoryCache.get(resolvedDataDir);
  if (
    !forceRescan &&
    allowRecentCache &&
    mem &&
    mem.dirsKey === dirsKey &&
    startedAt - mem.lastScanAt < RECENT_CACHE_TTL_MS
  ) {
    return {
      antigravityDir,
      antigravityDirs,
      version: mem.version,
      models: mem.models,
      conversations: mem.conversations,
      metadata: mem.metadata,
      scan: {
        filesScanned: mem.filesScanned,
        cacheHits: mem.filesScanned,
        cacheMisses: 0,
        totalEvents: mem.totalEvents,
        durationMs: 0,
        dbAvailable: mem.dbAvailable,
        conversationCount: mem.conversationCount,
      },
    };
  }

  let cacheV2;
  let models;
  let modelToIdx;
  if (!forceRescan && mem && mem.dirsKey === dirsKey) {
    cacheV2 = mem.cacheV2;
    models = mem.models;
    modelToIdx = mem.modelToIdx;
  } else {
    cacheV2 = forceRescan ? { version: 2, models: [], files: {} } : loadTranscriptCache(resolvedDataDir);
    models = Array.isArray(cacheV2.models) ? [...cacheV2.models] : [];
    modelToIdx = new Map();
    for (let i = 0; i < models.length; i += 1) {
      modelToIdx.set(models[i], i);
    }
  }

  const oldFiles = cacheV2.files || {};
  const nextFiles = {};
  const conversations = {};

  let filesScanned = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let totalEvents = 0;
  let cacheDirty = forceRescan;

  for (let dIdx = 0; dIdx < antigravityDirs.length; dIdx += 1) {
    const dir = antigravityDirs[dIdx];
    const brainDir = path.join(dir, 'brain');
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry.isDirectory()) continue;
      const convId = entry.name;
      const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');

      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      filesScanned += 1;
      const fileCacheKey = `${dir}::${convId}`;
      const cached = oldFiles[fileCacheKey] || (antigravityDirs.length === 1 ? oldFiles[convId] : null);
      let records;
      let parsedBytes;

      if (
        !forceRescan &&
        cached &&
        cached.m === stat.mtimeMs &&
        cached.s === stat.size &&
        Array.isArray(cached.r)
      ) {
        cacheHits += 1;
        records = cached.r;
        parsedBytes = Number.isFinite(cached.b) ? cached.b : stat.size;
      } else if (
        !forceRescan &&
        cached &&
        Array.isArray(cached.r) &&
        Number.isFinite(cached.b) &&
        cached.b > 0 &&
        cached.b <= stat.size &&
        stat.size > cached.s
      ) {
        // Incremental byte-offset tailing for growing transcript files
        cacheMisses += 1;
        cacheDirty = true;
        const delta = parseTranscriptDelta(transcriptPath, cached.b, stat.size, modelToIdx, models);
        if (delta.records.length > 0) {
          records = cached.r.concat(delta.records);
        } else {
          records = cached.r;
        }
        parsedBytes = delta.parsedBytes;
      } else {
        cacheMisses += 1;
        cacheDirty = true;
        const full = parseTranscriptFull(transcriptPath, modelToIdx, models);
        records = full.records;
        parsedBytes = full.parsedBytes;
      }

      nextFiles[fileCacheKey] = {
        m: stat.mtimeMs,
        s: stat.size,
        b: parsedBytes,
        r: records,
      };

      if (records.length > 0) {
        conversations[convId] = conversations[convId]
          ? conversations[convId].concat(records)
          : records;
        totalEvents += records.length;
      }
    }
  }

  const oldKeyCount = Object.keys(oldFiles).length;
  const nextKeyCount = Object.keys(nextFiles).length;
  if (oldKeyCount !== nextKeyCount) {
    cacheDirty = true;
  }

  const nextCacheV2 = { version: 2, models, files: nextFiles };
  if (cacheDirty) {
    try {
      saveTranscriptCache(resolvedDataDir, nextCacheV2);
    } catch (err) {
      console.error('[usage-heatmap] Failed to persist transcript cache:', err?.message || err);
    }
  }

  // Only re-query SQLite when db/wal signature changes or on forced rescan
  const dbSig = antigravityDirs.map((d) => `${d}#${getDbSignature(d) ?? 'none'}`).join('||');
  let metadata;
  let dbAvailable;
  let dbChanged = false;
  if (!forceRescan && mem && mem.dirsKey === dirsKey && dbSig === mem.dbSig) {
    metadata = mem.metadata;
    dbAvailable = mem.dbAvailable;
  } else {
    metadata = {};
    dbAvailable = false;
    for (let dIdx = 0; dIdx < antigravityDirs.length; dIdx += 1) {
      const dbRes = readConversationMetadata(antigravityDirs[dIdx]);
      if (dbRes.dbAvailable) dbAvailable = true;
      for (const [id, item] of Object.entries(dbRes.metadata)) {
        const prev = metadata[id];
        if (!prev) {
          metadata[id] = item;
        } else {
          metadata[id] = {
            id,
            title: prev.title || item.title,
            parentId: prev.parentId || item.parentId,
            projectId: prev.projectId || item.projectId,
            lastModifiedAt: prev.lastModifiedAt || item.lastModifiedAt,
          };
        }
      }
    }
    dbChanged = true;
  }

  const conversationCount = Object.keys(metadata).length || Object.keys(conversations).length;
  const prevVersion = mem && mem.dirsKey === dirsKey ? mem.version : 0;
  const version = prevVersion === 0 || cacheDirty || dbChanged || forceRescan ? prevVersion + 1 : prevVersion;

  mem = {
    antigravityDir,
    antigravityDirs,
    dirsKey,
    cacheV2: nextCacheV2,
    models,
    modelToIdx,
    conversations,
    metadata,
    dbSig,
    dbAvailable,
    filesScanned,
    totalEvents,
    conversationCount,
    lastScanAt: Date.now(),
    version,
  };
  memoryCache.set(resolvedDataDir, mem);

  return {
    antigravityDir,
    antigravityDirs,
    version,
    models,
    conversations,
    metadata,
    scan: {
      filesScanned,
      cacheHits,
      cacheMisses,
      totalEvents,
      durationMs: Math.max(0, Date.now() - startedAt),
      dbAvailable,
      conversationCount,
    },
  };
}
