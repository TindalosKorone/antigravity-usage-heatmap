import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  compactRecords,
  getAntigravityDataDirs,
  scanUsageData,
  scanUsageDataAsync,
} from '../server/parser.mjs';
import {
  OTHER_PLAN_PRESETS,
  PLAN_PRESETS,
  applyCalibration,
  buildDashboardPayload,
  buildDayDetail,
  classifyModelFamily,
  classifyQuotaPool,
  computeCalibrationMetrics,
  formatModelLabel,
  getLocalParts,
} from '../server/quota.mjs';
import {
  commitCacheDelta,
  loadCacheStore,
  normalizeSettings,
  saveTranscriptCache,
} from '../server/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function writeSyntheticFixture(rootDir) {
  const agDir = path.join(rootDir, 'ag');
  const dataDir = path.join(rootDir, 'data');
  const logDir = path.join(agDir, 'brain', 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'transcript.jsonl');

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-20T09:00:00Z',
      content: 'hello',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T09:05:00Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1_000_000,
      cache_read_tokens: 500_000,
      output_tokens: 100_000,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'CHECKPOINT',
      created_at: '2026-12-20T10:00:00Z',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 20_000,
    }),
    JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-15T12:00:00Z',
      input_tokens: 500_000,
      cache_read_tokens: 200_000,
      output_tokens: 50_000,
    }),
    '{not valid json line',
  ];

  const partial = JSON.stringify({
    step_index: 4,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-20T11:00:00Z',
    model: 'gemini-4-carbon-high',
    input_tokens: 200_000,
    cache_read_tokens: 100_000,
    output_tokens: 50_000,
  });

  return { agDir, dataDir, logPath, lines, partial };
}

test('parser supports header fast-scan, partial EOF lines, delta tailing, cache hits, and truncation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-parser-'));
  try {
    const { agDir, dataDir, logPath, lines, partial } = writeSyntheticFixture(tmp);
    const splitAt = Math.floor(partial.length / 2);

    fs.writeFileSync(logPath, `${lines.join('\n')}\n${partial.slice(0, splitAt)}`, 'utf8');
    const s1 = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(s1.scan.filesScanned, 1);
    assert.equal(s1.scan.totalEvents, 3);
    assert.equal(s1.scan.cacheMisses, 1);

    // Unchanged scan hits cache
    const sHit = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(sHit.scan.cacheHits, 1);
    assert.equal(sHit.scan.cacheMisses, 0);

    // Complete partial EOF line and append another record
    const extra = JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T11:30:00Z',
      model: 'gemini-helium-high',
      input_tokens: 400_000,
      cache_read_tokens: 0,
      output_tokens: 100_000,
    });
    fs.appendFileSync(logPath, `${partial.slice(splitAt)}\n${extra}\n`, 'utf8');
    const s2 = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(s2.scan.totalEvents, 5);

    const payload = buildDashboardPayload(s2, normalizeSettings({ timezone: 'Asia/Shanghai' }), {
      nowMs: Date.parse('2026-12-20T12:00:00Z'),
    });
    assert.equal(payload.totals.steps, 5);
    assert.equal(payload.totals.inputTokens, 2_200_000);
    assert.equal(payload.totals.outputTokens, 320_000);

    // Truncate & rewrite smaller file
    fs.writeFileSync(logPath, `${lines[1]}\n`, 'utf8');
    const s3 = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(s3.scan.totalEvents, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('quota presets, aliases, timezone/DST bucketing, day detail, and calibration guards', () => {
  assert.deepEqual(PLAN_PRESETS.free, { fiveHourLimitQu: 5, weeklyLimitQu: 20 });
  assert.deepEqual(PLAN_PRESETS.pro, { fiveHourLimitQu: 25, weeklyLimitQu: 100 });
  assert.deepEqual(PLAN_PRESETS.ultra5x, { fiveHourLimitQu: 125, weeklyLimitQu: 500 });
  assert.deepEqual(PLAN_PRESETS.ultra20x, { fiveHourLimitQu: 500, weeklyLimitQu: 2000 });

  assert.equal(normalizeSettings({ planPreset: 'ultra' }).planPreset, 'ultra5x');
  assert.equal(normalizeSettings({ planPreset: 'ultra20x' }).planPreset, 'ultra20x');
  assert.equal(formatModelLabel('legacy'), 'Legacy (旧版)');

  const sh0 = getLocalParts(Date.parse('2026-12-20T16:00:00Z'), 'Asia/Shanghai');
  assert.equal(sh0.date, '2026-12-21');
  assert.equal(sh0.hour, 0);

  const nyEst = getLocalParts(Date.parse('2026-03-08T06:30:00Z'), 'America/New_York');
  assert.equal(nyEst.date, '2026-03-08');
  assert.equal(nyEst.hour, 1);
  const nyEdt = getLocalParts(Date.parse('2026-03-08T07:30:00Z'), 'America/New_York');
  assert.equal(nyEdt.date, '2026-03-08');
  assert.equal(nyEdt.hour, 3);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-quota-'));
  try {
    const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(tmp);
    fs.writeFileSync(logPath, `${lines.slice(0, 4).join('\n')}\n`, 'utf8');
    const parsed = scanUsageData(dataDir, { antigravityDir: agDir });
    const settings = normalizeSettings({ timezone: 'Asia/Shanghai' });
    const nowMs = Date.parse('2026-12-20T12:00:00Z');

    const dash = buildDashboardPayload(parsed, settings, { nowMs });
    const metrics = computeCalibrationMetrics(parsed, settings, nowMs, false);
    assert.equal(metrics.fiveHourUsedQu, dash.fiveHour.usedQu);
    assert.equal(metrics.weeklyUsedQu, dash.weekly.usedQu);
    assert.equal(dash.fiveHour.buckets.length, 30);
    assert.equal(dash.weekly.dailySeries.length, 7);

    const detail = buildDayDetail(parsed, settings, { date: '2026-12-15', timezone: 'Asia/Shanghai' });
    const hmDay = dash.heatmap.days.find((d) => d.date === '2026-12-15');
    assert.ok(hmDay);
    assert.equal(detail.hours.length, 24);
    assert.equal(detail.totals.peakFiveHourPct, hmDay.peakFiveHourPct);
    assert.equal(detail.totals.qu, hmDay.qu);

    // Calibration math & preset alias
    const ultra20 = applyCalibration(settings, { planPreset: 'ultra20x' }, 5, 20, 10, 40);
    assert.equal(ultra20.settings.planPreset, 'ultra20x');
    assert.equal(ultra20.settings.fiveHourLimitQu, 500);
    assert.equal(ultra20.settings.weeklyLimitQu, 2000);

    const cal = applyCalibration(settings, { observedFiveHourRemainingPct: 75, observedWeeklyRemainingPct: 60 }, 5, 20, 10, 40);
    assert.equal(cal.settings.planPreset, 'custom');
    assert.equal(cal.settings.fiveHourLimitQu, 20);
    assert.equal(cal.settings.weeklyLimitQu, 50);

    const low = applyCalibration(settings, { observedFiveHourRemainingPct: 99.9 }, 0.01, 0.01, 1, 1);
    assert.equal(low.warnings.length, 1);
    assert.equal(low.settings.fiveHourLimitQu, settings.fiveHourLimitQu);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('built UI bundle is self-contained and syntactically valid', () => {
  const htmlPath = path.join(ROOT, 'ui', 'dist', 'app.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(bytes > 10_000 && bytes < 10 * 1024 * 1024, `unexpected HTML size: ${bytes}`);
  assert.ok(html.includes('ultra20x'));
  assert.ok(html.includes('Google AI Ultra (20x)'));
  assert.ok(html.includes('pool-bar'));
  assert.ok(html.includes('其他模型池'));
  assert.ok(html.includes('cfg-cal-pool'));
  assert.ok(!/<script\s[^>]*src=/i.test(html), 'external script src found');
  assert.ok(!/<link\s[^>]*rel=["']stylesheet["']/i.test(html), 'external stylesheet found');
  assert.ok(!/\b(localStorage|sessionStorage|indexedDB)\b/.test(html), 'forbidden browser storage usage found');
  assert.ok(!/\bfetch\s*\(/.test(html), 'forbidden fetch() call found');

  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline script block not found');
  new vm.Script(match[1]);
});

test('MCP server exposes verbatim _meta, UI resource, and handles tools over stdio', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-mcp-'));
  try {
    const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(tmp);
    fs.writeFileSync(logPath, `${lines.slice(0, 4).join('\n')}\n`, 'utf8');

    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'server', 'server.mjs'), `--data-dir=${dataDir}`],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ANTIGRAVITY_DATA_DIR: agDir },
      }
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
    send({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://usage-heatmap/app.html' } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'open_usage_heatmap', arguments: {} } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'app_get_day_detail', arguments: { date: '2026-12-15' } } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'calibrate_quota', arguments: { planPreset: 'ultra20x' } } });

    const responses = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP responses')), 10_000);
      const poll = () => {
        const byId = new Map();
        const linesOut = stdout.split(/\r?\n/);
        linesOut.pop(); // Ignore incomplete trailing chunk until newline arrives
        for (const line of linesOut) {
          if (!line.trim()) continue;
          const obj = JSON.parse(line);
          if (obj.id) byId.set(obj.id, obj);
        }
        if ([1, 2, 3, 4, 5, 6, 7].every((id) => byId.has(id))) {
          clearTimeout(timer);
          resolve(byId);
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));

    const realStderr = stderr
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.includes('ExperimentalWarning') && !l.includes('--trace-warnings'))
      .join('\n');
    assert.equal(realStderr, '', `unexpected stderr: ${realStderr}`);

    const tools = responses.get(2).result.tools;
    assert.equal(tools.length, 6);
    const openTool = tools.find((t) => t.name === 'open_usage_heatmap');
    assert.equal(openTool._meta.ui.resourceUri, 'ui://usage-heatmap/app.html');
    const entrypoints = openTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type);
    assert.deepEqual(entrypoints, ['aux_pane', 'global']);

    for (const appOnlyName of ['app_refresh_usage', 'app_get_day_detail', 'app_save_settings']) {
      const t = tools.find((x) => x.name === appOnlyName);
      assert.deepEqual(t._meta.ui.visibility, ['app']);
    }

    const resRead = responses.get(4).result.contents[0];
    assert.equal(resRead.mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.text.includes('ultra20x'));

    assert.equal(responses.get(5).result.structuredContent.totals.steps, 3);
    assert.equal(responses.get(6).result.structuredContent.hours.length, 24);
    assert.equal(responses.get(7).result.structuredContent.dashboard.settings.planPreset, 'ultra20x');
    assert.equal(responses.get(7).result.structuredContent.dashboard.settings.weeklyLimitQu, 2000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin manifest, mcp_config, and SVG logo are valid', () => {
  const allowedFields = new Set([
    'name',
    'displayName',
    'description',
    'version',
    'author',
    'homepage',
    'repository',
    'logo',
    'suggestedPrompts',
    'disabled',
  ]);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedFields.has(key), `unexpected plugin.json field: ${key}`);
  }
  assert.equal(manifest.name, 'usage-heatmap');
  assert.ok(fs.existsSync(path.join(ROOT, manifest.logo)));

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp_config.json'), 'utf8'));
  assert.ok(mcpCfg.mcpServers['usage-heatmap']);

  const svg = fs.readFileSync(path.join(ROOT, 'assets', 'logo.svg'), 'utf8');
  assert.ok(svg.includes('<svg'));
  assert.ok(svg.includes('viewBox="0 0 128 128"'));
});

test('agy CLI multi-dir discovery, merge, and Go zero-time SQLite filtering', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-agy-'));
  const prevDataDir = process.env.ANTIGRAVITY_DATA_DIR;
  const prevAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    const cliDir = path.join(tmp, 'antigravity-cli');
    const desktopDir = path.join(tmp, 'antigravity');
    const dataDir = path.join(tmp, 'plugin-data');

    const cliLogDir = path.join(cliDir, 'brain', 'conv-cli', '.system_generated', 'logs');
    const deskLogDir = path.join(desktopDir, 'brain', 'conv-desk', '.system_generated', 'logs');
    fs.mkdirSync(cliLogDir, { recursive: true });
    fs.mkdirSync(deskLogDir, { recursive: true });

    fs.writeFileSync(
      path.join(cliLogDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T09:00:00Z',
        model: 'claude-sonnet-5-5-high',
        input_tokens: 100_000,
        cache_read_tokens: 0,
        output_tokens: 20_000,
      })}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(deskLogDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:00:00Z',
        model: 'gemini-pro-orchestrator',
        input_tokens: 200_000,
        cache_read_tokens: 0,
        output_tokens: 30_000,
      })}\n`,
      'utf8'
    );

    const db = new DatabaseSync(path.join(cliDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        parent_conversation_id TEXT,
        project_id TEXT,
        last_modified_time TEXT
      );
    `);
    db.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)'
    ).run('conv-cli', 'CLI Session', '', 'default-cli-project', '0001-01-01 00:00:00+00:00');
    db.close();

    delete process.env.ANTIGRAVITY_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = cliDir;
    const discovered = getAntigravityDataDirs();
    assert.ok(discovered.includes(path.resolve(cliDir)));

    process.env.ANTIGRAVITY_DATA_DIR = desktopDir;
    assert.deepEqual(getAntigravityDataDirs(), [path.resolve(desktopDir)]);

    const merged = scanUsageData(dataDir, { antigravityDirs: [cliDir, desktopDir] });
    assert.equal(merged.scan.filesScanned, 2);
    assert.equal(merged.scan.totalEvents, 2);
    assert.equal(merged.scan.dbAvailable, true);
    assert.equal(merged.metadata['conv-cli'].title, 'CLI Session');
    assert.equal(merged.metadata['conv-cli'].lastModifiedAt, null);

    const dash = buildDashboardPayload(merged, normalizeSettings({ timezone: 'Asia/Shanghai' }), {
      nowMs: Date.parse('2026-12-20T12:00:00Z'),
    });
    const cliConvo = dash.topConversations.allTime.find((c) => c.id === 'conv-cli');
    assert.ok(cliConvo);
    assert.equal(cliConvo.lastModifiedAt, '2026-12-20T09:00:00.000Z');
  } finally {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
    else process.env.ANTIGRAVITY_DATA_DIR = prevDataDir;
    if (prevAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDataDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy model family classification and label formatting', () => {
  assert.equal(classifyModelFamily('claude-sonnet-5-5-high'), 'carbon');
  assert.equal(formatModelLabel('claude-sonnet-5-5-high'), 'Claude Sonnet 5.5 High');

  assert.equal(classifyModelFamily('claude-opus-5-5-high'), 'neon');
  assert.equal(formatModelLabel('claude-opus-5-5-high'), 'Claude Opus 5.5 High');

  assert.equal(classifyModelFamily('claude-haiku-4-5'), 'hydrogen');
  assert.equal(classifyModelFamily('gemini-pro-orchestrator'), 'carbon');
  assert.equal(classifyModelFamily('gemini-pro-orchestrator-neon'), 'neon');
  assert.equal(classifyModelFamily('gemini-4-hydrogen-tiered-high'), 'hydrogen');
  assert.equal(formatModelLabel('gemini-4-neon-xhigh'), 'Gemini 4 Neon XHigh');
});

test('streaming chunked scanner handles >1 MiB files, chunk boundaries, and >4 MiB lines', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-stream-'));
  try {
    const { agDir, dataDir, logPath } = writeSyntheticFixture(tmp);
    const padGeneric = JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      created_at: '2026-12-20T08:00:00Z',
      content: 'x'.repeat(200_000),
    });
    const ev1 = JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T08:10:00Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 100_000,
      cache_read_tokens: 50_000,
      output_tokens: 10_000,
    });
    const oversizedHeader = {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T08:20:00Z',
      model: 'gemini-4-carbon-high',
      input_tokens: 250_000,
      cache_read_tokens: 25_000,
      output_tokens: 5_000,
      content: 'y'.repeat(4_300_000),
    };
    const evOversized = JSON.stringify(oversizedHeader);
    const partial = JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T08:30:00Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 50_000,
      cache_read_tokens: 0,
      output_tokens: 1_000,
    });
    const split = Math.floor(partial.length / 2);

    const content = [padGeneric, padGeneric, padGeneric, ev1, padGeneric, evOversized, partial.slice(0, split)].join('\n');
    fs.writeFileSync(logPath, content, 'utf8');

    const s1 = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(s1.scan.totalEvents, 2);
    assert.equal(s1.scan.cacheBackend, 'sqlite');

    fs.appendFileSync(logPath, `${partial.slice(split)}\n`, 'utf8');
    const s2 = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(s2.scan.totalEvents, 3);

    const dash = buildDashboardPayload(s2, normalizeSettings({ timezone: 'Asia/Shanghai' }), {
      nowMs: Date.parse('2026-12-20T12:00:00Z'),
    });
    assert.equal(dash.totals.steps, 3);
    assert.equal(dash.totals.inputTokens, 400_000);
    assert.equal(dash.totals.outputTokens, 16_000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQLite cache migrates legacy transcript-cache.json and persists deltas/deletions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-sqlite-'));
  try {
    const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(tmp);
    const fullText = `${lines.slice(0, 4).join('\n')}\n`;
    fs.writeFileSync(logPath, fullText, 'utf8');
    const stat = fs.statSync(logPath);

    saveTranscriptCache(dataDir, {
      models: ['gemini-4-neon-xhigh', 'checkpoint', 'legacy'],
      files: {
        [`${path.resolve(agDir)}::conv-1`]: {
          m: stat.mtimeMs,
          s: stat.size,
          b: stat.size,
          r: [
            [Date.parse('2026-12-20T09:05:00Z'), 0, 1_000_000, 500_000, 100_000],
            [Date.parse('2026-12-20T10:00:00Z'), 1, 100_000, 0, 20_000],
            [Date.parse('2026-12-15T12:00:00Z'), 2, 500_000, 200_000, 50_000],
          ],
        },
      },
    });

    const migrated = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(migrated.scan.cacheHits, 1);
    assert.equal(migrated.scan.cacheMisses, 0);
    assert.equal(migrated.scan.totalEvents, 3);
    assert.ok(fs.existsSync(path.join(dataDir, 'usage-cache.db')));

    const db = new DatabaseSync(path.join(dataDir, 'usage-cache.db'), { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) as n FROM transcript_files').get().n, 1);
    db.close();

    // Remove transcript file and ensure SQLite removes stale row
    fs.rmSync(logPath);
    const afterDel = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(afterDel.scan.filesScanned, 0);
    assert.equal(afterDel.scan.totalEvents, 0);

    const db2 = new DatabaseSync(path.join(dataDir, 'usage-cache.db'), { readOnly: true });
    assert.equal(db2.prepare('SELECT COUNT(*) as n FROM transcript_files').get().n, 0);
    db2.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hot/cold 5-minute compaction preserves exact steps, tokens, QU, and UTC+05:45 buckets', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-compact-'));
  try {
    const { agDir, dataDir, logPath } = writeSyntheticFixture(tmp);
    const base = Date.parse('2026-12-01T18:15:10Z'); // 2026-12-02 00:00:10 in Asia/Kathmandu (+05:45)
    const oldEvents = [
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(base).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 100_000, cache_read_tokens: 20_000, output_tokens: 10_000 },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: new Date(base + 30_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 200_000, cache_read_tokens: 30_000, output_tokens: 15_000 },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: new Date(base + 60_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 50_000, cache_read_tokens: 10_000, output_tokens: 5_000 },
      { step_index: 4, type: 'PLANNER_RESPONSE', created_at: new Date(base + 300_000).toISOString(), model: 'gemini-4-carbon-high', input_tokens: 40_000, cache_read_tokens: 0, output_tokens: 4_000 },
    ];
    fs.writeFileSync(logPath, `${oldEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    const oldTime = new Date('2026-12-01T19:00:00Z');
    fs.utimesSync(logPath, oldTime, oldTime);

    const coldCutoffMs = Date.parse('2026-12-13T00:00:00Z');
    const compacted = scanUsageData(dataDir, { antigravityDir: agDir, coldCutoffMs });
    assert.equal(compacted.scan.totalEvents, 4);
    assert.equal(compacted.scan.storedRecords, 2);

    const dash = buildDashboardPayload(compacted, normalizeSettings({ timezone: 'Asia/Kathmandu' }), {
      nowMs: Date.parse('2026-12-21T00:00:00Z'),
    });
    assert.equal(dash.totals.steps, 4);
    assert.equal(dash.totals.inputTokens, 390_000);
    assert.equal(dash.totals.cacheReadTokens, 60_000);
    assert.equal(dash.totals.outputTokens, 34_000);
    assert.equal(dash.availableModels[0].steps, 4);
    assert.equal(dash.topConversations.allTime[0].steps, 4);

    const dayDetail = buildDayDetail(compacted, normalizeSettings({ timezone: 'Asia/Kathmandu' }), {
      date: '2026-12-02',
      timezone: 'Asia/Kathmandu',
    });
    assert.equal(dayDetail.totals.steps, 4);
    assert.equal(dayDetail.hours[0].steps, 4);

    // Ensure subsequent delta append works cleanly on top of compacted row
    const extra = JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T12:00:00Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 1_000,
    });
    fs.appendFileSync(logPath, `${extra}\n`, 'utf8');
    const afterAppend = scanUsageData(dataDir, { antigravityDir: agDir, coldCutoffMs });
    assert.equal(afterAppend.scan.totalEvents, 5);
    assert.equal(afterAppend.scan.storedRecords, 3);

    // Direct helper idempotency check
    const raw = compacted.conversations['conv-1'];
    const reCompacted = compactRecords(raw, coldCutoffMs);
    assert.deepEqual(reCompacted, raw);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scanUsageDataAsync coalesces concurrent calls and matches sync scan', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-async-'));
  try {
    const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(tmp);
    fs.writeFileSync(logPath, `${lines.slice(0, 4).join('\n')}\n`, 'utf8');

    const [a, b] = await Promise.all([
      scanUsageDataAsync(dataDir, { antigravityDir: agDir, forceRescan: true }),
      scanUsageDataAsync(dataDir, { antigravityDir: agDir, forceRescan: true }),
    ]);
    assert.equal(a.scan.totalEvents, 3);
    assert.equal(b.scan.totalEvents, 3);
    assert.equal(a.version, b.version);

    const sync = scanUsageData(dataDir, { antigravityDir: agDir });
    assert.equal(sync.scan.totalEvents, a.scan.totalEvents);
    assert.equal(sync.scan.cacheHits, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('review regressions: EOF safety, 640B boundary, CRLF chunk split, bare v2 migration, model remap, symlink dedupe, corrupt DB, sparse models, dates, and cold flag', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-reg-'));
  try {
    // 1) C1: partial EOF line with full header metadata + incomplete content must NOT double-count
    {
      const { agDir, dataDir, logPath } = writeSyntheticFixture(path.join(tmp, 'c1'));
      const fullLine = JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T09:05:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 100_000,
        cache_read_tokens: 10_000,
        output_tokens: 5_000,
        content: 'const x = { a: 1 }',
      });
      const cutAtBrace = fullLine.indexOf('}') + 1; // Embedded '}' inside content!
      fs.writeFileSync(logPath, fullLine.slice(0, cutAtBrace), 'utf8');
      const sPartial = scanUsageData(dataDir, { antigravityDir: agDir });
      assert.equal(sPartial.scan.totalEvents, 0, 'partial EOF with embedded } must not emit');

      fs.appendFileSync(logPath, `${fullLine.slice(cutAtBrace)}\n`, 'utf8');
      const sComplete = scanUsageData(dataDir, { antigravityDir: agDir });
      assert.equal(sComplete.scan.totalEvents, 1, 'completed line must be counted exactly once');
      assert.equal(sComplete.conversations['conv-1'][0][4], 5_000);

      // 1-2 byte partial EOF ("{") must not be skipped
      const second = JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T09:06:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 2_000,
      });
      fs.appendFileSync(logPath, second.slice(0, 2), 'utf8');
      scanUsageData(dataDir, { antigravityDir: agDir });
      fs.appendFileSync(logPath, `${second.slice(2)}\n`, 'utf8');
      const sAfter2B = scanUsageData(dataDir, { antigravityDir: agDir });
      assert.equal(sAfter2B.scan.totalEvents, 2, '2-byte partial EOF must not lose next line');
    }

    // 2) H2: output_tokens straddling 640B boundary + CRLF split across 512 KiB chunk boundary
    {
      const { agDir, dataDir, logPath } = writeSyntheticFixture(path.join(tmp, 'h2'));
      const prefix = `{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-20T09:00:00Z","meta":"`;
      const tail = `","model":"gemini-4-carbon-high","input_tokens":123456,"cache_read_tokens":65432,"output_tokens":987654,"content":"ok"}\n`;
      // Position "output_tokens":987 so it straddles byte 640
      const targetOutStart = 640 - '"output_tokens":987'.length;
      const beforeOut = `${prefix}","model":"gemini-4-carbon-high","input_tokens":123456,"cache_read_tokens":65432,`;
      const padLen = Math.max(0, targetOutStart - beforeOut.length);
      const boundaryLine = `${prefix}${'a'.repeat(padLen)}${tail}`;

      // Pad so next line ends with \r right at byte 512*1024 - 1 and \n at 512*1024
      const chunkBoundary = 512 * 1024;
      const crlfLineBase = '{"step_index":0,"type":"GENERIC","created_at":"2026-12-20T08:00:00Z","content":"';
      const pad2 = chunkBoundary - 1 - crlfLineBase.length - 2; // '"}' = 2 bytes before \r
      const crlfFirst = `${crlfLineBase}${'z'.repeat(pad2)}"}\r\n`;
      const afterCrlf = JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T09:05:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 1_000,
      }) + '\n';
      fs.writeFileSync(logPath, crlfFirst + boundaryLine + afterCrlf, 'utf8');

      const res = scanUsageData(dataDir, { antigravityDir: agDir });
      assert.equal(res.scan.totalEvents, 2);
      assert.equal(res.conversations['conv-1'][0][4], 987654, 'must not truncate output_tokens at 640B');
      assert.equal(res.conversations['conv-1'][0][3], 65432, 'must preserve cache_read_tokens');
      assert.equal(res.models[res.conversations['conv-1'][0][1]], 'gemini-4-carbon-high');
    }

    // 3) H1: bare convId legacy v2 transcript-cache.json migration keeps rows in SQLite after reload
    {
      const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(path.join(tmp, 'h1'));
      fs.writeFileSync(logPath, `${lines.slice(0, 4).join('\n')}\n`, 'utf8');
      const stat = fs.statSync(logPath);
      saveTranscriptCache(dataDir, {
        models: ['gemini-4-neon-xhigh', 'checkpoint', 'legacy'],
        files: {
          'conv-1': {
            m: stat.mtimeMs,
            s: stat.size,
            b: stat.size,
            r: [
              [Date.parse('2026-12-20T09:05:00Z'), 0, 1_000_000, 500_000, 100_000],
              [Date.parse('2026-12-20T10:00:00Z'), 1, 100_000, 0, 20_000],
              [Date.parse('2026-12-15T12:00:00Z'), 2, 500_000, 200_000, 50_000],
            ],
          },
        },
      });
      const s1 = scanUsageData(dataDir, { antigravityDir: agDir });
      assert.equal(s1.scan.cacheHits, 1);
      assert.equal(s1.scan.totalEvents, 3);
      const reloaded = loadCacheStore(dataDir);
      const expectedKey = `${path.resolve(agDir)}::conv-1`;
      assert.ok(reloaded.files[expectedKey], 'migrated bare key must persist under new key');
      assert.equal(Object.keys(reloaded.files).length, 1);
    }

    // 4) C2: concurrent forceRescan:false + forceRescan:true + commitCacheDelta model remapping
    {
      const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(path.join(tmp, 'c2'));
      fs.writeFileSync(logPath, `${lines.slice(0, 4).join('\n')}\n`, 'utf8');
      const [r1, r2] = await Promise.all([
        scanUsageDataAsync(dataDir, { antigravityDir: agDir, forceRescan: false }),
        scanUsageDataAsync(dataDir, { antigravityDir: agDir, forceRescan: true }),
      ]);
      assert.equal(r1.scan.totalEvents, 3);
      assert.equal(r2.scan.totalEvents, 3);

      // Simulate another writer having inverted model indices in SQLite
      const remapDir = path.join(tmp, 'c2-remap');
      commitCacheDelta(remapDir, {
        replaceAll: true,
        models: ['carbon', 'neon'],
        upserts: [['k1', { m: 1, s: 1, b: 1, c: false, r: [[1000, 0, 10, 0, 1]] }]],
      });
      const commitRes = commitCacheDelta(remapDir, {
        replaceAll: false,
        models: ['neon', 'carbon', 'helium'],
        upserts: [['k2', { m: 2, s: 2, b: 2, c: false, r: [[2000, 0, 20, 0, 2], [3000, 2, 30, 0, 3]] }]],
      });
      assert.equal(commitRes.remapped, true);
      const loaded = loadCacheStore(remapDir);
      assert.equal(loaded.models[loaded.files.k2.r[0][1]], 'neon');
      assert.equal(loaded.models[loaded.files.k2.r[1][1]], 'helium');
    }

    // 5) H4: symlinked / junctioned duplicate directories (and Windows case diffs) deduplicate
    {
      const realDir = path.join(tmp, 'h4-real');
      const linkDir = path.join(tmp, 'h4-link');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(getAntigravityDataDirs({ antigravityDirs: [realDir, linkDir] }).length, 1);
      if (process.platform === 'win32') {
        assert.equal(
          getAntigravityDataDirs({ antigravityDirs: [realDir, realDir.toUpperCase()] }).length,
          1
        );
      }
    }

    // 6) M1 + M2: corrupt usage-cache.db recovers cleanly; sparse models table loads densely
    {
      const { agDir, dataDir, logPath, lines } = writeSyntheticFixture(path.join(tmp, 'm1'));
      fs.writeFileSync(logPath, `${lines.slice(0, 4).join('\n')}\n`, 'utf8');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'usage-cache.db'), 'not a sqlite database', 'utf8');
      const recovered = scanUsageData(dataDir, { antigravityDir: agDir });
      assert.equal(recovered.scan.totalEvents, 3);
      assert.equal(loadCacheStore(dataDir).files[`${path.resolve(agDir)}::conv-1`].r.length, 3);

      const sparseDir = path.join(tmp, 'm2');
      fs.mkdirSync(sparseDir, { recursive: true });
      const sdb = new DatabaseSync(path.join(sparseDir, 'usage-cache.db'));
      sdb.exec('CREATE TABLE cache_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE models (idx INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE); CREATE TABLE transcript_files (file_key TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, parsed_bytes INTEGER NOT NULL, compacted INTEGER NOT NULL DEFAULT 0, records_json TEXT NOT NULL);');
      sdb.prepare('INSERT INTO models (idx, name) VALUES (?, ?)').run(0, 'neon');
      sdb.prepare('INSERT INTO models (idx, name) VALUES (?, ?)').run(2, 'carbon');
      sdb.close();
      const loadedSparse = loadCacheStore(sparseDir);
      assert.deepEqual(loadedSparse.models, ['neon', 'legacy', 'carbon']);
    }

    // 7) M3: formatModelLabel does not corrupt YYYY-MM-DD / MM-DD dates
    assert.equal(formatModelLabel('o3-mini-2025-01-31'), 'O3 Mini 2025 01 31');
    assert.equal(formatModelLabel('gemini-2-5-pro-exp-03-25'), 'Gemini 2.5 Pro Exp 03 25');
    assert.equal(formatModelLabel('claude-sonnet-5-5-high'), 'Claude Sonnet 5.5 High');

    // 8) L1: cold-mtime file containing a hot event must NOT be flagged compacted=1
    {
      const { agDir, dataDir, logPath } = writeSyntheticFixture(path.join(tmp, 'l1'));
      const hotLine = JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T09:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
      });
      fs.writeFileSync(logPath, `${hotLine}\n`, 'utf8');
      const oldTime = new Date('2026-12-01T00:00:00Z');
      fs.utimesSync(logPath, oldTime, oldTime);
      scanUsageData(dataDir, { antigravityDir: agDir, coldCutoffMs: Date.parse('2026-12-13T00:00:00Z') });
      const loaded = loadCacheStore(dataDir);
      assert.equal(loaded.files[`${path.resolve(agDir)}::conv-1`].c, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dual quota pool separation isolates Gemini and other (Claude/GPT) limits, metrics, and calibration', async () => {
  // 1. Pool classification
  assert.equal(classifyQuotaPool('gemini-4-neon-xhigh'), 'gemini');
  assert.equal(classifyQuotaPool('gemini-4-carbon-high'), 'gemini');
  assert.equal(classifyQuotaPool('gemini-helium-high'), 'gemini');
  assert.equal(classifyQuotaPool('gemini-pro-orchestrator'), 'gemini');
  assert.equal(classifyQuotaPool('checkpoint'), 'gemini');
  assert.equal(classifyQuotaPool('legacy'), 'gemini');

  assert.equal(classifyQuotaPool('claude-sonnet-5-5-high'), 'other');
  assert.equal(classifyQuotaPool('claude-opus-5-5-high'), 'other');
  assert.equal(classifyQuotaPool('claude-haiku-4-5'), 'other');
  assert.equal(classifyQuotaPool('gpt-5-codex'), 'other');
  assert.equal(classifyQuotaPool('o3-mini-2025-01-31'), 'other');
  assert.equal(classifyQuotaPool('deepseek-r1'), 'other');

  assert.deepEqual(OTHER_PLAN_PRESETS.free, { fiveHourLimitQu: 2, weeklyLimitQu: 8 });
  assert.deepEqual(OTHER_PLAN_PRESETS.pro, { fiveHourLimitQu: 10, weeklyLimitQu: 40 });
  assert.deepEqual(OTHER_PLAN_PRESETS.ultra5x, { fiveHourLimitQu: 50, weeklyLimitQu: 200 });
  assert.deepEqual(OTHER_PLAN_PRESETS.ultra20x, { fiveHourLimitQu: 200, weeklyLimitQu: 800 });

  // 2. Mixed Gemini + Claude fixture
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-test-pools-'));
  try {
    const { agDir, dataDir, logPath } = writeSyntheticFixture(tmp);
    const mixed = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:30:00Z',
        model: 'claude-sonnet-5-5-high',
        input_tokens: 2_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-15T10:00:00Z',
        model: 'claude-opus-5-5-high',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      },
    ];
    fs.writeFileSync(logPath, `${mixed.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    const parsed = scanUsageData(dataDir, { antigravityDir: agDir });
    const settings = normalizeSettings({ timezone: 'Asia/Shanghai' });
    const nowMs = Date.parse('2026-12-20T12:00:00Z');

    const allDash = buildDashboardPayload(parsed, settings, { nowMs, pool: 'all' });
    // Gemini: 5 QU; Other: 1.3 QU (5h/wk) + 1 QU (Dec 15) = 2.3 QU total
    assert.equal(allDash.pools.gemini.fiveHour.usedQu, 5);
    assert.equal(allDash.pools.gemini.fiveHour.limitQu, 25);
    assert.equal(allDash.pools.gemini.fiveHour.usedPct, 20);
    assert.equal(allDash.pools.gemini.weekly.usedPct, 5);

    assert.equal(allDash.pools.other.fiveHour.usedQu, 1.3);
    assert.equal(allDash.pools.other.fiveHour.limitQu, 10);
    assert.equal(allDash.pools.other.fiveHour.usedPct, 13);
    assert.equal(allDash.pools.other.weekly.usedQu, 2.3);
    assert.equal(allDash.pools.other.weekly.limitQu, 40);
    assert.equal(allDash.pools.other.weekly.usedPct, 5.75);

    const gemOnly = buildDashboardPayload(parsed, settings, { nowMs, pool: 'gemini' });
    assert.equal(gemOnly.totals.steps, 1);
    assert.equal(gemOnly.models[0].pool, 'gemini');

    const othOnly = buildDashboardPayload(parsed, settings, { nowMs, pool: 'other' });
    assert.equal(othOnly.totals.steps, 2);
    assert.equal(othOnly.fiveHour.limitQu, 10);
    assert.equal(othOnly.weekly.limitQu, 40);
    assert.equal(othOnly.models.every((m) => m.pool === 'other'), true);

    // Single Claude model under pool='all' must use OTHER pool limits
    const claudeFiltered = buildDashboardPayload(parsed, settings, {
      nowMs,
      pool: 'all',
      model: 'claude-sonnet-5-5-high',
    });
    assert.equal(claudeFiltered.fiveHour.limitQu, 10);
    assert.equal(claudeFiltered.weekly.limitQu, 40);

    // Model breakdown uses per-pool weekly limits even in all view
    const neonRow = allDash.models.find((m) => m.id === 'gemini-4-neon-xhigh');
    const sonnetRow = allDash.models.find((m) => m.id === 'claude-sonnet-5-5-high');
    assert.equal(neonRow.pool, 'gemini');
    assert.equal(neonRow.weeklyPct, 5);
    assert.equal(sonnetRow.pool, 'other');
    assert.equal(sonnetRow.weeklyPct, 3.25);

    // Day detail respects pool filter and matches heatmap peak
    const dec15Other = buildDayDetail(parsed, settings, { date: '2026-12-15', pool: 'other', timezone: 'Asia/Shanghai' });
    assert.equal(dec15Other.totals.steps, 1);
    assert.equal(dec15Other.totals.fiveHourPct, 10);
    const dec15Gem = buildDayDetail(parsed, settings, { date: '2026-12-15', pool: 'gemini', timezone: 'Asia/Shanghai' });
    assert.equal(dec15Gem.totals.steps, 0);

    // pool='all' heatmap & day detail use per-pool limits (max%), not combined QU / Gemini limits
    const hmDec15All = allDash.heatmap.days.find((d) => d.date === '2026-12-15');
    assert.equal(hmDec15All.weeklyPct, 2.5);
    assert.equal(hmDec15All.fiveHourPct, 10);
    assert.equal(hmDec15All.peakFiveHourPct, 10);
    const dec15AllDetail = buildDayDetail(parsed, settings, { date: '2026-12-15', pool: 'all', timezone: 'Asia/Shanghai' });
    assert.equal(dec15AllDetail.totals.weeklyPct, 2.5);
    assert.equal(dec15AllDetail.totals.fiveHourPct, 10);
    assert.equal(dec15AllDetail.totals.peakFiveHourPct, hmDec15All.peakFiveHourPct);

    const hmDec20All = allDash.heatmap.days.find((d) => d.date === '2026-12-20');
    assert.equal(hmDec20All.geminiQu, 5);
    assert.equal(hmDec20All.otherQu, 1.3);
    assert.equal(hmDec20All.fiveHourPct, 20);
    assert.equal(hmDec20All.weeklyPct, 5);
    const dec20AllDetail = buildDayDetail(parsed, settings, { date: '2026-12-20', pool: 'all', timezone: 'Asia/Shanghai' });
    assert.equal(dec20AllDetail.totals.peakFiveHourPct, hmDec20All.peakFiveHourPct);
    assert.equal(dec20AllDetail.totals.geminiWeeklyPct, 5);
    assert.equal(dec20AllDetail.totals.otherWeeklyPct, 3.25);

    // Conversation pool tagging: mixed conversation vs Claude-only conversation
    const mixedConvo = allDash.topConversations.allTime.find((c) => c.id === 'conv-1');
    assert.equal(mixedConvo.pool, 'mixed');
    const claudeDir = path.join(agDir, 'brain', 'conv-claude-only', '.system_generated', 'logs');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-19T10:00:00Z',
        model: 'claude-sonnet-5-5-high',
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 0,
      })}\n`,
      'utf8'
    );
    const parsedWithClaudeConvo = scanUsageData(dataDir, { antigravityDir: agDir });
    const allWithClaude = buildDashboardPayload(parsedWithClaudeConvo, settings, { nowMs, pool: 'all' });
    const claudeOnlyConvo = allWithClaude.topConversations.allTime.find((c) => c.id === 'conv-claude-only');
    assert.equal(claudeOnlyConvo.pool, 'other');
    assert.equal(claudeOnlyConvo.weeklyPct, 1.63);
    assert.equal(claudeOnlyConvo.fiveHourPct, 6.5);

    // Independent calibration of 'other' pool does NOT overwrite Gemini limits
    const metrics = computeCalibrationMetrics(parsed, settings, nowMs, false, 'other');
    assert.equal(metrics.byPool.gemini.fiveHourUsedQu, 5);
    assert.equal(metrics.byPool.other.fiveHourUsedQu, 1.3);
    const calOtherNull = applyCalibration(
      settings,
      { pool: 'other', observedFiveHourRemainingPct: 50 },
      5,
      20,
      5,
      20,
      null
    );
    assert.equal(calOtherNull.warnings.length, 1);
    assert.equal(calOtherNull.settings.otherFiveHourLimitQu, 10);
    const calOther = applyCalibration(
      settings,
      { pool: 'other', observedFiveHourRemainingPct: 74, observedWeeklyRemainingPct: 54 },
      metrics.byPool.gemini.fiveHourUsedQu,
      metrics.byPool.gemini.weeklyUsedQu,
      metrics.byPool.gemini.peak5hQu,
      metrics.byPool.gemini.peak7dQu,
      metrics.byPool.other
    );
    assert.equal(calOther.settings.fiveHourLimitQu, 25);
    assert.equal(calOther.settings.weeklyLimitQu, 100);
    assert.equal(calOther.settings.otherFiveHourLimitQu, 5);
    assert.equal(calOther.settings.otherWeeklyLimitQu, 5);
    assert.equal(calOther.settings.calibratedFiveHour, false);
    assert.equal(calOther.settings.calibratedOtherFiveHour, true);
    assert.equal(calOther.settings.calibratedOtherWeekly, true);

    // Changing plan preset updates BOTH pools
    const ultra20 = applyCalibration(calOther.settings, { planPreset: 'ultra20x' }, 5, 5, 5, 5, metrics.byPool.other);
    assert.equal(ultra20.settings.fiveHourLimitQu, 500);
    assert.equal(ultra20.settings.weeklyLimitQu, 2000);
    assert.equal(ultra20.settings.otherFiveHourLimitQu, 200);
    assert.equal(ultra20.settings.otherWeeklyLimitQu, 800);

    // MCP stdio check for pool='other', pool='all' summary text, and calibrate_quota pool='other'
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'server', 'server.mjs'), `--data-dir=${dataDir}`],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ANTIGRAVITY_DATA_DIR: agDir },
      }
    );
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pool-test', version: '1.0.0' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open_usage_heatmap', arguments: { pool: 'other' } } });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'calibrate_quota', arguments: { pool: 'other', otherFiveHourLimitQu: 30, otherWeeklyLimitQu: 120 } },
    });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'open_usage_heatmap', arguments: {} } });

    const byId = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('pool MCP test timeout')), 10_000);
      const poll = () => {
        const m = new Map();
        const outLines = stdout.split(/\r?\n/);
        outLines.pop();
        for (const l of outLines) {
          if (!l.trim()) continue;
          const obj = JSON.parse(l);
          if (obj.id) m.set(obj.id, obj);
        }
        if ([1, 2, 3, 4].every((id) => m.has(id))) {
          clearTimeout(timer);
          resolve(m);
          return;
        }
        setTimeout(poll, 20);
      };
      poll();
    });
    child.stdin.end();
    await new Promise((r) => child.on('exit', r));

    assert.equal(byId.get(2).result.structuredContent.filter.pool, 'other');
    assert.equal(byId.get(2).result.structuredContent.totals.steps, 3);
    const calRes = byId.get(3).result.structuredContent.dashboard.settings;
    assert.equal(calRes.fiveHourLimitQu, 25);
    assert.equal(calRes.weeklyLimitQu, 100);
    assert.equal(calRes.otherFiveHourLimitQu, 30);
    assert.equal(calRes.otherWeeklyLimitQu, 120);
    const allSummaryText = byId.get(4).result.content[0].text;
    assert.ok(allSummaryText.includes('Gemini 额度池'), `missing Gemini line: ${allSummaryText}`);
    assert.ok(allSummaryText.includes('其他模型池'), `missing Other line: ${allSummaryText}`);
    assert.ok(allSummaryText.includes('Gemini 周') && allSummaryText.includes('其他 周'), `missing split today line: ${allSummaryText}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
