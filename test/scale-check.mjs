import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanUsageDataAsync } from '../server/parser.mjs';
import { buildDashboardPayload } from '../server/quota.mjs';
import { normalizeSettings } from '../server/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COLD_CONVS = 240;
const HOT_CONVS = 10;
const EVENTS_PER_CONV = 40;
const MODELS = [
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-tiered-high',
  'claude-sonnet-5-5-high',
];

function checkNoReadFileSync() {
  const parserSrc = fs.readFileSync(path.join(ROOT, 'server', 'parser.mjs'), 'utf8');
  assert.ok(!/\breadFileSync\b/.test(parserSrc), 'server/parser.mjs must not use readFileSync');
}

function makeLine(stepIndex, tsMs, model, inputTokens, cacheReadTokens, outputTokens) {
  return JSON.stringify({
    step_index: stepIndex,
    type: 'PLANNER_RESPONSE',
    created_at: new Date(tsMs).toISOString(),
    model,
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    output_tokens: outputTokens,
  });
}

async function runHandshakeCheck(agDir, freshDataDir) {
  const started = performance.now();
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'server', 'server.mjs'), `--data-dir=${freshDataDir}`],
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
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'scale-check', version: '1.0.0' },
    },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

  const toolsResp = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP handshake timed out (>3000ms)')), 3000);
    const poll = () => {
      const lines = stdout.split(/\r?\n/);
      lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        if (obj.id === 2) {
          clearTimeout(timer);
          resolve(obj);
          return;
        }
      }
      setTimeout(poll, 10);
    };
    poll();
  });

  const elapsedMs = Math.round(performance.now() - started);
  child.stdin.end();
  await new Promise((resolve) => child.on('exit', resolve));

  const realStderr = stderr
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.includes('ExperimentalWarning') && !l.includes('--trace-warnings'))
    .join('\n');
  assert.equal(realStderr, '', `unexpected MCP stderr: ${realStderr}`);
  assert.equal(toolsResp.result.tools.length, 6, 'expected 6 MCP tools');
  assert.ok(elapsedMs < 3000, `MCP handshake too slow: ${elapsedMs}ms`);
  return elapsedMs;
}

async function main() {
  checkNoReadFileSync();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-scale-check-'));
  try {
    const agDir = path.join(tmp, 'ag');
    const dataDir = path.join(tmp, 'data');
    const handshakeDataDir = path.join(tmp, 'data-handshake');
    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    let expectedInput = 0;
    let expectedCache = 0;
    let expectedOutput = 0;
    let lastHotLogPath = '';

    for (let c = 0; c < COLD_CONVS + HOT_CONVS; c += 1) {
      const isCold = c < COLD_CONVS;
      const convId = isCold ? `cold-${c}` : `hot-${c - COLD_CONVS}`;
      const logDir = path.join(agDir, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const logPath = path.join(logDir, 'transcript.jsonl');

      const ageDays = isCold ? 15 + (c % 166) : 0;
      const baseTs = isCold
        ? Math.floor((nowMs - ageDays * dayMs) / 300000) * 300000 + 1000
        : nowMs - 2 * 60 * 60 * 1000;

      const lines = [];
      for (let e = 0; e < EVENTS_PER_CONV; e += 1) {
        const model = MODELS[e % 2];
        const tsMs = isCold ? baseTs + e * 5000 : baseTs + e * 10000;
        const inp = 1000 + e * 10;
        const ca = 500 + e * 5;
        const out = 100 + e * 2;
        expectedInput += inp;
        expectedCache += ca;
        expectedOutput += out;
        lines.push(makeLine(e + 1, tsMs, model, inp, ca, out));
      }
      fs.writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');
      if (isCold) {
        const mtime = new Date(baseTs + EVENTS_PER_CONV * 5000);
        fs.utimesSync(logPath, mtime, mtime);
      } else {
        lastHotLogPath = logPath;
      }
    }

    const totalConvs = COLD_CONVS + HOT_CONVS;
    const expectedTotalEvents = totalConvs * EVENTS_PER_CONV;

    // 1) Initial async streaming scan with cold 5-min compaction into SQLite
    const scan1 = await scanUsageDataAsync(dataDir, { antigravityDir: agDir });
    assert.equal(scan1.scan.filesScanned, totalConvs);
    assert.equal(scan1.scan.totalEvents, expectedTotalEvents);
    assert.equal(scan1.scan.cacheBackend, 'sqlite');
    assert.ok(
      scan1.scan.storedRecords < 3000,
      `expected cold compaction < 3000 storedRecords, got ${scan1.scan.storedRecords}`
    );

    // 2) Dashboard exact totals & MCP App 1 MiB payload safety margin (< 512 KiB)
    const dash = buildDashboardPayload(scan1, normalizeSettings({ timezone: 'UTC' }), { nowMs });
    assert.equal(dash.totals.steps, expectedTotalEvents);
    assert.equal(dash.totals.inputTokens, expectedInput);
    assert.equal(dash.totals.cacheReadTokens, expectedCache);
    assert.equal(dash.totals.outputTokens, expectedOutput);
    const payloadBytes = Buffer.byteLength(JSON.stringify(dash), 'utf8');
    assert.ok(
      payloadBytes < 512 * 1024,
      `dashboard payload exceeded 512 KiB margin: ${payloadBytes} bytes`
    );

    // 3) Incremental update hits 249 cached files and parses only the 1 growing file
    const extraLines = [];
    for (let i = 0; i < 5; i += 1) {
      extraLines.push(makeLine(100 + i, nowMs - 1000 + i, MODELS[2], 500, 100, 50));
    }
    fs.appendFileSync(lastHotLogPath, `${extraLines.join('\n')}\n`, 'utf8');
    const scan2 = await scanUsageDataAsync(dataDir, { antigravityDir: agDir });
    assert.equal(scan2.scan.cacheHits, totalConvs - 1);
    assert.equal(scan2.scan.cacheMisses, 1);
    assert.equal(scan2.scan.totalEvents, expectedTotalEvents + 5);

    // 4) Non-blocking MCP handshake against uncached 250-file directory
    const handshakeMs = await runHandshakeCheck(agDir, handshakeDataDir);

    const reductionPct = ((1 - scan1.scan.storedRecords / expectedTotalEvents) * 100).toFixed(1);
    console.log(
      `Scale check passed: files=${totalConvs}, events=${expectedTotalEvents}, stored=${scan1.scan.storedRecords} (-${reductionPct}%), payload=${(payloadBytes / 1024).toFixed(1)} KiB, handshake=${handshakeMs}ms.`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Scale check failed:', err);
  process.exit(1);
});
