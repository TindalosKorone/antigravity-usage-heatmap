import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { commitCacheDelta, loadCacheStore } from './store.mjs';

const SKIP_TYPE_BUFS = [
  Buffer.from('"type":"GENERIC"'),
  Buffer.from('"type":"USER_INPUT"'),
  Buffer.from('"type":"SYSTEM_MESSAGE"'),
  Buffer.from('"type":"ERROR_MESSAGE"'),
];
const KEY_IN_BUF = Buffer.from('"input_tokens"');
const KEY_OUT_BUF = Buffer.from('"output_tokens"');
const KEY_MODEL_BUF = Buffer.from('"model"');

const RE_IN = /"input_tokens"\s*:\s*(\d+)(?=\s*[,}])/;
const RE_CA = /"cache_read_tokens"\s*:\s*(\d+)(?=\s*[,}])/;
const RE_OUT = /"output_tokens"\s*:\s*(\d+)(?=\s*[,}])/;
const RE_TS = /"created_at"\s*:\s*"([^"]+)"/;
const RE_MODEL = /"model"\s*:\s*"([^"]+)"/;
const RE_TYPE = /"type"\s*:\s*"([^"]+)"/;

const RECENT_CACHE_TTL_MS = 5000;
const CHUNK_SIZE = 512 * 1024;
const HEADER_PREFIX_BYTES = 1024;
const MAX_FALLBACK_LINE_BYTES = 4 * 1024 * 1024;
const COLD_AGE_MS = 8 * 24 * 60 * 60 * 1000;
const COLD_BUCKET_MS = 5 * 60 * 1000;
const YIELD_EVERY_FILES = 32;
const YIELD_SLICE_MS = 15;

const memoryCache = new Map();
const inFlightScans = new Map();
const dataDirQueues = new Map();
let nextScanVersion = 1;

function dedupeResolvedPaths(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    const trimmed = p.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync.native(resolved);
    } catch {
      canonical = resolved;
    }
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (!seen.has(key)) {
      seen.add(key);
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
    path.join(os.homedir(), '.gemini', 'antigravity-ide'),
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

function copyPrefix(parts, extraSlice, maxBytes) {
  const chunks = [];
  let remaining = maxBytes;
  for (let i = 0; i < parts.length && remaining > 0; i += 1) {
    const p = parts[i];
    if (p.length <= remaining) {
      chunks.push(p);
      remaining -= p.length;
    } else {
      chunks.push(p.subarray(0, remaining));
      remaining = 0;
    }
  }
  if (extraSlice && extraSlice.length > 0 && remaining > 0) {
    chunks.push(extraSlice.length <= remaining ? extraSlice : extraSlice.subarray(0, remaining));
  }
  return chunks.length === 1 ? Buffer.from(chunks[0]) : Buffer.concat(chunks);
}

function processLine(lineBuf, totalLineLen, hasNewline, lastByte, isOversizedHead, modelToIdx, models, records) {
  if (totalLineLen <= 2) {
    return hasNewline;
  }

  // Never trust header regex or fast skip on an incomplete EOF line without newline:
  // validate the full line with JSON.parse so partial writes cannot double-count or truncate.
  if (!hasNewline) {
    if (isOversizedHead) {
      return false;
    }
    const mayHaveTokens = lineBuf.indexOf(KEY_IN_BUF) !== -1 || lineBuf.indexOf(KEY_OUT_BUF) !== -1;
    if (mayHaveTokens) {
      const fb = parseLineFallback(lineBuf, modelToIdx, models);
      if (fb.parsed) {
        if (fb.record) records.push(fb.record);
        return true;
      }
      return false;
    }
    if (lastByte === 0x7d) {
      try {
        JSON.parse(lineBuf.toString('utf8'));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  // Fast skip for common non-token step types on tiny header prefix (newline-terminated line)
  const head = lineBuf.subarray(0, Math.min(lineBuf.length, 260));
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
    return true;
  }

  // Fast extract from header metadata slice (<= 1024 bytes)
  const metaBuf = lineBuf.subarray(0, Math.min(lineBuf.length, HEADER_PREFIX_BYTES));
  const hasIn = metaBuf.indexOf(KEY_IN_BUF) !== -1;
  const hasOut = hasIn || metaBuf.indexOf(KEY_OUT_BUF) !== -1;

  if (hasOut) {
    const s = metaBuf.toString('utf8');
    const mTs = RE_TS.exec(s);
    const mIn = RE_IN.exec(s);
    const mOut = RE_OUT.exec(s);
    const mCa = RE_CA.exec(s);
    const mModel = RE_MODEL.exec(s);
    const mType = RE_TYPE.exec(s);
    const needsFallback =
      totalLineLen > HEADER_PREFIX_BYTES &&
      !isOversizedHead &&
      ((s.includes('"cache_read_tokens"') && !mCa) ||
        (s.includes('"model"') && !mModel) ||
        (!mModel && (!mType || mType[1] !== 'CHECKPOINT') && lineBuf.indexOf(KEY_MODEL_BUF) !== -1));

    const completeInMeta =
      !needsFallback && mTs && (mIn || mOut) && (totalLineLen <= HEADER_PREFIX_BYTES || (mIn && mOut));
    if (completeInMeta) {
      const tsMs = Date.parse(mTs[1]);
      if (Number.isFinite(tsMs) && tsMs > 0) {
        const rawModel = mModel && mModel[1] ? mModel[1].trim() : '';
        const model = rawModel || (mType && mType[1] === 'CHECKPOINT' ? 'checkpoint' : 'legacy');
        const modelIdx = internModel(model, modelToIdx, models);
        const inputTokens = mIn ? toNonNegInt(mIn[1]) : 0;
        const cacheReadTokens = mCa ? toNonNegInt(mCa[1]) : 0;
        const outputTokens = mOut ? toNonNegInt(mOut[1]) : 0;
        records.push([tsMs, modelIdx, inputTokens, cacheReadTokens, outputTokens]);
        return true;
      }
    }
  }

  if (isOversizedHead) {
    return true;
  }

  const mayHaveTokens = hasOut || lineBuf.indexOf(KEY_IN_BUF) !== -1 || lineBuf.indexOf(KEY_OUT_BUF) !== -1;
  if (mayHaveTokens) {
    const fb = parseLineFallback(lineBuf, modelToIdx, models);
    if (fb.parsed && fb.record) {
      records.push(fb.record);
    }
  }
  return true;
}

function parseTranscriptStream(filePath, fromOffset, totalSize, modelToIdx, models) {
  const records = [];
  let parsedBytes = fromOffset;
  if (totalSize <= fromOffset) {
    return { records, parsedBytes };
  }

  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, totalSize - fromOffset));
    let readPos = fromOffset;
    let carryParts = [];
    let carryBytes = 0;
    let isOversized = false;
    let oversizedHead = null;
    let lastNonCrByte = -1;

    const appendCarry = (slice) => {
      if (slice.length === 0) return;
      if (slice[slice.length - 1] !== 0x0d) {
        lastNonCrByte = slice[slice.length - 1];
      } else if (slice.length >= 2) {
        lastNonCrByte = slice[slice.length - 2];
      }
      carryBytes += slice.length;
      if (isOversized) {
        if (oversizedHead.length < HEADER_PREFIX_BYTES) {
          const take = Math.min(HEADER_PREFIX_BYTES - oversizedHead.length, slice.length);
          oversizedHead = Buffer.concat([oversizedHead, slice.subarray(0, take)]);
        }
        return;
      }
      if (carryBytes > MAX_FALLBACK_LINE_BYTES) {
        oversizedHead = copyPrefix(carryParts, slice, HEADER_PREFIX_BYTES);
        carryParts = [];
        isOversized = true;
        return;
      }
      carryParts.push(Buffer.from(slice));
    };

    const resetCarry = () => {
      carryParts = [];
      carryBytes = 0;
      isOversized = false;
      oversizedHead = null;
      lastNonCrByte = -1;
    };

    while (readPos < totalSize) {
      const toRead = Math.min(chunkBuf.length, totalSize - readPos);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, readPos);
      if (bytesRead <= 0) break;

      const chunk = bytesRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, bytesRead);
      let pos = 0;

      while (pos < bytesRead) {
        const rawNl = chunk.indexOf(0x0a, pos);
        if (rawNl === -1) {
          appendCarry(chunk.subarray(pos, bytesRead));
          pos = bytesRead;
          break;
        }

        const seg = chunk.subarray(pos, rawNl);
        let lineBuf;
        let lineLen;
        let lastByte;
        let oversized = isOversized;

        if (carryBytes === 0) {
          let lineEnd = rawNl;
          if (lineEnd > pos && chunk[lineEnd - 1] === 0x0d) lineEnd -= 1;
          lineBuf = chunk.subarray(pos, lineEnd);
          lineLen = lineBuf.length;
          lastByte = lineLen > 0 ? lineBuf[lineLen - 1] : -1;
        } else {
          appendCarry(seg);
          oversized = isOversized;
          lineLen = carryBytes;
          if (oversized) {
            lineBuf = oversizedHead;
            lastByte = lastNonCrByte;
          } else {
            let fullLine = Buffer.concat(carryParts);
            if (fullLine.length > 0 && fullLine[fullLine.length - 1] === 0x0d) {
              fullLine = fullLine.subarray(0, fullLine.length - 1);
            }
            lineBuf = fullLine;
            lineLen = fullLine.length;
            lastByte = lineLen > 0 ? fullLine[lineLen - 1] : -1;
          }
          resetCarry();
        }

        const consumed = processLine(
          lineBuf,
          lineLen,
          true,
          lastByte,
          oversized,
          modelToIdx,
          models,
          records
        );
        if (consumed) {
          parsedBytes = readPos + rawNl + 1;
        }
        pos = rawNl + 1;
      }

      readPos += bytesRead;
    }

    // Handle EOF line without trailing newline
    if (carryBytes > 0) {
      let lineBuf;
      let lineLen = carryBytes;
      let lastByte = lastNonCrByte;
      if (isOversized) {
        lineBuf = oversizedHead;
      } else {
        let fullLine = Buffer.concat(carryParts);
        if (fullLine.length > 0 && fullLine[fullLine.length - 1] === 0x0d) {
          fullLine = fullLine.subarray(0, fullLine.length - 1);
        }
        lineBuf = fullLine;
        lineLen = fullLine.length;
        lastByte = lineLen > 0 ? fullLine[lineLen - 1] : -1;
      }
      if (processLine(lineBuf, lineLen, false, lastByte, isOversized, modelToIdx, models, records)) {
        parsedBytes = readPos;
      }
    }

    return { records, parsedBytes, error: false };
  } catch {
    return { records: [], parsedBytes: fromOffset, error: true };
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

function countRecordSteps(records) {
  let sum = 0;
  for (let i = 0; i < records.length; i += 1) {
    const s = records[i][5];
    sum += s > 0 ? s : 1;
  }
  return sum;
}

export function compactRecords(records, coldCutoffMs) {
  if (!Array.isArray(records) || records.length <= 1) return records || [];
  const buckets = new Map();
  const hot = [];

  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    const tsMs = r[0];
    if (tsMs >= coldCutoffMs) {
      hot.push(r);
      continue;
    }
    const modelIdx = r[1];
    const key = `${Math.floor(tsMs / COLD_BUCKET_MS)}:${modelIdx}`;
    const inTok = r[2] || 0;
    const caTok = r[3] || 0;
    const outTok = r[4] || 0;
    const steps = r[5] > 0 ? r[5] : 1;
    let entry = buckets.get(key);
    if (!entry) {
      entry = { maxTsMs: tsMs, modelIdx, inTok, caTok, outTok, steps };
      buckets.set(key, entry);
    } else {
      if (tsMs > entry.maxTsMs) entry.maxTsMs = tsMs;
      entry.inTok += inTok;
      entry.caTok += caTok;
      entry.outTok += outTok;
      entry.steps += steps;
    }
  }

  if (buckets.size === 0) return records;

  const cold = [];
  for (const e of buckets.values()) {
    if (e.steps > 1) {
      cold.push([e.maxTsMs, e.modelIdx, e.inTok, e.caTok, e.outTok, e.steps]);
    } else {
      cold.push([e.maxTsMs, e.modelIdx, e.inTok, e.caTok, e.outTok]);
    }
  }
  cold.sort((a, b) => a[0] - b[0]);
  return hot.length > 0 ? cold.concat(hot) : cold;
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

function allRecordsCold(records, cutoffMs) {
  for (let i = 0; i < records.length; i += 1) {
    if (records[i][0] >= cutoffMs) return false;
  }
  return true;
}

function removeCorruptCacheFiles(dataDir) {
  const dbPath = path.join(dataDir, 'usage-cache.db');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // Ignore missing or busy files
    }
  }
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
    try {
      db.exec('PRAGMA busy_timeout = 1000;');
    } catch {
      // Ignore if read-only driver rejects PRAGMA
    }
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

function buildDirTagMap(antigravityDirs) {
  const dirToTag = new Map();
  const baseCounts = new Map();
  const usedTags = new Set();
  const orderedTags = [];
  for (let i = 0; i < antigravityDirs.length; i += 1) {
    const dir = antigravityDirs[i];
    const rawBase = path.basename(dir).replace(/[\x00-\x1f]/g, '').trim() || 'antigravity';
    const count = (baseCounts.get(rawBase) || 0) + 1;
    baseCounts.set(rawBase, count);
    let tag = count === 1 ? rawBase : `${rawBase}#${count}`;
    let suffix = count;
    while (usedTags.has(tag)) {
      suffix += 1;
      tag = `${rawBase}#${suffix}`;
    }
    usedTags.add(tag);
    dirToTag.set(dir, tag);
    orderedTags.push(tag);
  }
  return { dirToTag, orderedTags };
}

function initScanContext(dataDir, options = {}) {
  const startedAt = Date.now();
  const resolvedDataDir = path.resolve(dataDir);
  const forceRescan = Boolean(options.forceRescan);
  const allowRecentCache = Boolean(options.allowRecentCache);
  const antigravityDirs = getAntigravityDataDirs(options);
  const antigravityDir = antigravityDirs[0];
  const dirsKey = antigravityDirs.join('\0');
  const coldCutoffMs = Number.isFinite(options.coldCutoffMs)
    ? options.coldCutoffMs
    : startedAt - COLD_AGE_MS;

  const mem = memoryCache.get(resolvedDataDir);
  if (
    !forceRescan &&
    allowRecentCache &&
    mem &&
    mem.dirsKey === dirsKey &&
    startedAt - mem.lastScanAt < RECENT_CACHE_TTL_MS
  ) {
    return {
      hit: {
        antigravityDir,
        antigravityDirs,
        version: mem.version,
        models: mem.models,
        conversations: mem.conversations,
        convDirTags: mem.convDirTags || {},
        detectedDirs: mem.detectedDirs || [],
        metadata: mem.metadata,
        scan: {
          filesScanned: mem.filesScanned,
          cacheHits: mem.filesScanned,
          cacheMisses: 0,
          totalEvents: mem.totalEvents,
          storedRecords: mem.storedRecords,
          cacheBackend: 'sqlite',
          durationMs: 0,
          dbAvailable: mem.dbAvailable,
          conversationCount: mem.conversationCount,
        },
      },
    };
  }

  let cacheStore;
  let models;
  let modelToIdx;
  let effectiveForceRescan = forceRescan;
  if (!forceRescan && mem && mem.dirsKey === dirsKey) {
    cacheStore = mem.cacheStore;
    models = [...mem.models];
    modelToIdx = new Map(mem.modelToIdx);
  } else if (forceRescan) {
    cacheStore = { version: 3, models: [], files: {} };
    models = [];
    modelToIdx = new Map();
  } else {
    try {
      cacheStore = loadCacheStore(resolvedDataDir);
      models = Array.isArray(cacheStore.models) ? [...cacheStore.models] : [];
    } catch (err) {
      console.error('[usage-heatmap] Failed to load SQLite cache, rebuilding:', err?.message || err);
      const msg = String(err?.message || err);
      if (/not a database|malformed|corrupt/i.test(msg)) {
        removeCorruptCacheFiles(resolvedDataDir);
      }
      cacheStore = { version: 3, models: [], files: {} };
      models = [];
      effectiveForceRescan = true;
    }
    modelToIdx = new Map();
    for (let i = 0; i < models.length; i += 1) {
      modelToIdx.set(models[i], i);
    }
  }

  const { dirToTag, orderedTags } = buildDirTagMap(antigravityDirs);
  const dirStats = new Map();
  for (let i = 0; i < orderedTags.length; i += 1) {
    const tag = orderedTags[i];
    dirStats.set(tag, { tag, fileCount: 0, eventCount: 0 });
  }

  return {
    hit: null,
    startedAt,
    resolvedDataDir,
    forceRescan: effectiveForceRescan,
    antigravityDirs,
    antigravityDir,
    dirsKey,
    dirToTag,
    orderedDirTags: orderedTags,
    dirStats,
    convDirTags: {},
    coldCutoffMs,
    mem,
    oldFiles: cacheStore.files || {},
    nextFiles: {},
    conversations: {},
    models,
    initialModelCount: models.length,
    modelToIdx,
    upserts: [],
    filesScanned: 0,
    cacheHits: 0,
    cacheMisses: 0,
    totalEvents: 0,
    storedRecords: 0,
    cacheDirty: effectiveForceRescan,
  };
}

function collectTranscriptTargets(antigravityDirs) {
  const targets = [];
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
      targets.push({
        dir,
        convId: entry.name,
        transcriptPath: path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl'),
      });
    }
  }
  return targets;
}

function scanSingleTranscript(ctx, target) {
  const { dir, convId, transcriptPath } = target;
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return;
  }
  if (!stat.isFile()) return;

  ctx.filesScanned += 1;
  const dirTag = ctx.dirToTag.get(dir) || 'antigravity';
  let dirStat = ctx.dirStats.get(dirTag);
  if (!dirStat) {
    dirStat = { tag: dirTag, fileCount: 0, eventCount: 0 };
    ctx.dirStats.set(dirTag, dirStat);
  }
  dirStat.fileCount += 1;

  const appendConvRecords = (recs) => {
    ctx.conversations[convId] = ctx.conversations[convId]
      ? ctx.conversations[convId].concat(recs)
      : recs;
    if (!ctx.convDirTags[convId]) {
      ctx.convDirTags[convId] = dirTag;
    }
    const stepCount = countRecordSteps(recs);
    ctx.totalEvents += stepCount;
    ctx.storedRecords += recs.length;
    dirStat.eventCount += stepCount;
  };

  const fileCacheKey = `${dir}::${convId}`;
  const hasNewKey = Object.prototype.hasOwnProperty.call(ctx.oldFiles, fileCacheKey);
  const legacyKey =
    !hasNewKey &&
    ctx.antigravityDirs.length === 1 &&
    Object.prototype.hasOwnProperty.call(ctx.oldFiles, convId)
      ? convId
      : null;
  const cached = hasNewKey ? ctx.oldFiles[fileCacheKey] : legacyKey ? ctx.oldFiles[legacyKey] : null;
  let records;
  let parsedBytes;
  let compacted = false;

  if (
    !ctx.forceRescan &&
    cached &&
    cached.m === stat.mtimeMs &&
    cached.s === stat.size &&
    Array.isArray(cached.r)
  ) {
    ctx.cacheHits += 1;
    records = cached.r;
    parsedBytes = Number.isFinite(cached.b) ? cached.b : stat.size;
    compacted = Boolean(cached.c);
    let needsUpsert = Boolean(legacyKey);
    if (!compacted && stat.mtimeMs < ctx.coldCutoffMs && records.length > 0 && allRecordsCold(records, ctx.coldCutoffMs)) {
      records = compactRecords(records, ctx.coldCutoffMs);
      compacted = true;
      needsUpsert = true;
    }
    if (needsUpsert) {
      ctx.cacheDirty = true;
      ctx.upserts.push([
        fileCacheKey,
        { m: stat.mtimeMs, s: stat.size, b: parsedBytes, c: compacted, r: records },
      ]);
    }
  } else if (
    !ctx.forceRescan &&
    cached &&
    Array.isArray(cached.r) &&
    Number.isFinite(cached.b) &&
    cached.b > 0 &&
    cached.b <= stat.size &&
    stat.size > cached.s
  ) {
    // Incremental byte-offset tailing for growing transcript files
    ctx.cacheMisses += 1;
    const delta = parseTranscriptStream(
      transcriptPath,
      cached.b,
      stat.size,
      ctx.modelToIdx,
      ctx.models
    );
    if (delta.error) {
      const keepKey = legacyKey || fileCacheKey;
      ctx.nextFiles[keepKey] = cached;
      if (cached.r.length > 0) {
        appendConvRecords(cached.r);
      }
      return;
    }
    ctx.cacheDirty = true;
    records = delta.records.length > 0 ? cached.r.concat(delta.records) : cached.r;
    parsedBytes = delta.parsedBytes;
    compacted = false;
    ctx.upserts.push([
      fileCacheKey,
      { m: stat.mtimeMs, s: stat.size, b: parsedBytes, c: compacted, r: records },
    ]);
  } else {
    ctx.cacheMisses += 1;
    const full = parseTranscriptStream(transcriptPath, 0, stat.size, ctx.modelToIdx, ctx.models);
    if (full.error) {
      if (cached && Array.isArray(cached.r)) {
        const keepKey = legacyKey || fileCacheKey;
        ctx.nextFiles[keepKey] = cached;
        if (cached.r.length > 0) {
          appendConvRecords(cached.r);
        }
      }
      return;
    }
    ctx.cacheDirty = true;
    records = full.records;
    parsedBytes = full.parsedBytes;
    if (stat.mtimeMs < ctx.coldCutoffMs && records.length > 0) {
      records = compactRecords(records, ctx.coldCutoffMs);
      compacted = allRecordsCold(records, ctx.coldCutoffMs);
    }
    ctx.upserts.push([
      fileCacheKey,
      { m: stat.mtimeMs, s: stat.size, b: parsedBytes, c: compacted, r: records },
    ]);
  }

  ctx.nextFiles[fileCacheKey] = {
    m: stat.mtimeMs,
    s: stat.size,
    b: parsedBytes,
    c: compacted,
    r: records,
  };

  if (records.length > 0) {
    appendConvRecords(records);
  }
}

function finalizeScan(ctx) {
  const deletedKeys = [];
  for (const oldKey of Object.keys(ctx.oldFiles)) {
    if (!(oldKey in ctx.nextFiles)) {
      deletedKeys.push(oldKey);
    }
  }
  if (deletedKeys.length > 0) {
    ctx.cacheDirty = true;
  }

  const newModels = [];
  for (let i = ctx.initialModelCount; i < ctx.models.length; i += 1) {
    newModels.push([i, ctx.models[i]]);
  }

  let commitOk = true;
  let commitRemapped = false;
  if (
    ctx.forceRescan ||
    ctx.upserts.length > 0 ||
    deletedKeys.length > 0 ||
    newModels.length > 0
  ) {
    try {
      const res = commitCacheDelta(ctx.resolvedDataDir, {
        replaceAll: ctx.forceRescan,
        models: ctx.models,
        newModels,
        upserts: ctx.upserts,
        deletes: deletedKeys,
      });
      commitRemapped = Boolean(res?.remapped);
    } catch (err) {
      commitOk = false;
      console.error('[usage-heatmap] Failed to persist SQLite cache:', err?.message || err);
    }
  }

  const nextCacheStore = { version: 3, models: ctx.models, files: ctx.nextFiles };

  // Only re-query SQLite when db/wal signature changes or on forced rescan
  const dbSig = ctx.antigravityDirs.map((d) => `${d}#${getDbSignature(d) ?? 'none'}`).join('||');
  let metadata;
  let dbAvailable;
  let dbChanged = false;
  if (!ctx.forceRescan && ctx.mem && ctx.mem.dirsKey === ctx.dirsKey && dbSig === ctx.mem.dbSig) {
    metadata = ctx.mem.metadata;
    dbAvailable = ctx.mem.dbAvailable;
  } else {
    metadata = {};
    dbAvailable = false;
    for (let dIdx = 0; dIdx < ctx.antigravityDirs.length; dIdx += 1) {
      const dbRes = readConversationMetadata(ctx.antigravityDirs[dIdx]);
      if (dbRes.dbAvailable) dbAvailable = true;
      for (const [id, item] of Object.entries(dbRes.metadata)) {
        const prev = metadata[id];
        if (!prev) {
          metadata[id] = item;
        } else {
          let lastModifiedAt = prev.lastModifiedAt || item.lastModifiedAt;
          if (prev.lastModifiedAt && item.lastModifiedAt) {
            lastModifiedAt =
              Date.parse(item.lastModifiedAt) > Date.parse(prev.lastModifiedAt)
                ? item.lastModifiedAt
                : prev.lastModifiedAt;
          }
          metadata[id] = {
            id,
            title: prev.title || item.title,
            parentId: prev.parentId || item.parentId,
            projectId: prev.projectId || item.projectId,
            lastModifiedAt,
          };
        }
      }
    }
    dbChanged = true;
  }

  const conversationCount = new Set([
    ...Object.keys(metadata),
    ...Object.keys(ctx.conversations),
  ]).size;
  const needBump =
    !ctx.mem || ctx.mem.dirsKey !== ctx.dirsKey || ctx.cacheDirty || dbChanged || ctx.forceRescan;
  const version = needBump ? nextScanVersion++ : ctx.mem.version;

  const detectedDirs = ctx.orderedDirTags.map((tag) => {
    const st = ctx.dirStats.get(tag);
    return {
      tag,
      fileCount: st ? st.fileCount : 0,
      eventCount: st ? st.eventCount : 0,
    };
  });

  if (commitOk && !commitRemapped) {
    memoryCache.set(ctx.resolvedDataDir, {
      antigravityDir: ctx.antigravityDir,
      antigravityDirs: ctx.antigravityDirs,
      dirsKey: ctx.dirsKey,
      cacheStore: nextCacheStore,
      models: ctx.models,
      modelToIdx: ctx.modelToIdx,
      conversations: ctx.conversations,
      convDirTags: ctx.convDirTags,
      detectedDirs,
      metadata,
      dbSig,
      dbAvailable,
      filesScanned: ctx.filesScanned,
      totalEvents: ctx.totalEvents,
      storedRecords: ctx.storedRecords,
      conversationCount,
      lastScanAt: Date.now(),
      version,
    });
  } else {
    memoryCache.delete(ctx.resolvedDataDir);
  }

  return {
    antigravityDir: ctx.antigravityDir,
    antigravityDirs: ctx.antigravityDirs,
    version,
    models: ctx.models,
    conversations: ctx.conversations,
    convDirTags: ctx.convDirTags,
    detectedDirs,
    metadata,
    scan: {
      filesScanned: ctx.filesScanned,
      cacheHits: ctx.cacheHits,
      cacheMisses: ctx.cacheMisses,
      totalEvents: ctx.totalEvents,
      storedRecords: ctx.storedRecords,
      cacheBackend: 'sqlite',
      durationMs: Math.max(0, Date.now() - ctx.startedAt),
      dbAvailable,
      conversationCount,
    },
  };
}

export function scanUsageData(dataDir, options = {}) {
  const ctx = initScanContext(dataDir, options);
  if (ctx.hit) return ctx.hit;
  const targets = collectTranscriptTargets(ctx.antigravityDirs);
  for (let i = 0; i < targets.length; i += 1) {
    scanSingleTranscript(ctx, targets[i]);
  }
  return finalizeScan(ctx);
}

export async function scanUsageDataAsync(dataDir, options = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const antigravityDirs = getAntigravityDataDirs(options);
  const dirsKey = antigravityDirs.join('\0');
  const forceRescan = Boolean(options.forceRescan);
  const allowRecentCache = Boolean(options.allowRecentCache);

  const mem = memoryCache.get(resolvedDataDir);
  if (
    !forceRescan &&
    allowRecentCache &&
    mem &&
    mem.dirsKey === dirsKey &&
    Date.now() - mem.lastScanAt < RECENT_CACHE_TTL_MS
  ) {
    return {
      antigravityDir: antigravityDirs[0],
      antigravityDirs,
      version: mem.version,
      models: mem.models,
      conversations: mem.conversations,
      convDirTags: mem.convDirTags || {},
      detectedDirs: mem.detectedDirs || [],
      metadata: mem.metadata,
      scan: {
        filesScanned: mem.filesScanned,
        cacheHits: mem.filesScanned,
        cacheMisses: 0,
        totalEvents: mem.totalEvents,
        storedRecords: mem.storedRecords,
        cacheBackend: 'sqlite',
        durationMs: 0,
        dbAvailable: mem.dbAvailable,
        conversationCount: mem.conversationCount,
      },
    };
  }

  const coldKey = Number.isFinite(options.coldCutoffMs) ? String(options.coldCutoffMs) : 'default';
  const flightKey = `${resolvedDataDir}\0${dirsKey}\0${forceRescan ? 1 : 0}\0${coldKey}`;
  const existingFlight = inFlightScans.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  // Serialize distinct scans per dataDir so forceRescan and regular scans never race on SQLite/models
  const prevQueue = dataDirQueues.get(resolvedDataDir) || Promise.resolve();
  const task = prevQueue
    .catch(() => {})
    .then(async () => {
      const ctx = initScanContext(dataDir, options);
      if (ctx.hit) return ctx.hit;
      const targets = collectTranscriptTargets(ctx.antigravityDirs);
      let sliceStart = Date.now();
      for (let i = 0; i < targets.length; i += 1) {
        scanSingleTranscript(ctx, targets[i]);
        if ((i + 1) % YIELD_EVERY_FILES === 0 || Date.now() - sliceStart >= YIELD_SLICE_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          sliceStart = Date.now();
        }
      }
      return finalizeScan(ctx);
    });

  dataDirQueues.set(resolvedDataDir, task);
  inFlightScans.set(flightKey, task);
  try {
    return await task;
  } finally {
    inFlightScans.delete(flightKey);
    if (dataDirQueues.get(resolvedDataDir) === task) {
      dataDirQueues.delete(resolvedDataDir);
    }
  }
}
