import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const PLUGIN_NAME = 'usage-heatmap';
const STAGE_DIR = path.join(DIST_DIR, PLUGIN_NAME);

const ROOT_FILES = ['plugin.json', 'mcp_config.json', 'package.json', 'LICENSE', 'README.md'];
const COPY_DIRS = ['assets', 'server', 'node_modules'];
const SKIP_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'settings.json', 'transcript-cache.json']);

function shouldSkip(entryName, relPath) {
  if (SKIP_BASENAMES.has(entryName)) return true;
  if (/\.db(-wal|-shm)?$/i.test(entryName)) return true;
  if (relPath === 'data' || relPath.startsWith('data/')) return true;
  return false;
}

function copyFilteredDir(srcDir, dstDir, relBase = '') {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (shouldSkip(entry.name, rel)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, dstPath, rel);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function collectFiles(dir, basePrefix, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = `${basePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFiles(full, rel, out);
    } else if (entry.isFile()) {
      out.push({ full, entryName: rel });
    }
  }
  return out;
}

function writeZip(sourceDir, rootEntryName, outZipPath) {
  const files = collectFiles(sourceDir, rootEntryName);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const raw = fs.readFileSync(f.full);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const crc = zlib.crc32(raw) >>> 0;
    const nameBuf = Buffer.from(f.entryName.replace(/\\/g, '/'), 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x0021, 12); // mod date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outZipPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function smokeTestBundle(bundleDir) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uh-pkg-smoke-'));
  try {
    const emptyAg = path.join(tmp, 'ag');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(emptyAg, { recursive: true });

    const child = spawn(
      process.execPath,
      [path.join(bundleDir, 'server', 'server.mjs'), `--data-dir=${dataDir}`],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ANTIGRAVITY_DATA_DIR: emptyAg },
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
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pkg-smoke', version: '1.0.0' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    send({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://usage-heatmap/app.html' } });

    const responses = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Packaged bundle MCP smoke test timed out')), 10_000);
      const poll = () => {
        const byId = new Map();
        const lines = stdout.split(/\r?\n/);
        lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const obj = JSON.parse(line);
          if (obj.id) byId.set(obj.id, obj);
        }
        if ([1, 2, 3].every((id) => byId.has(id))) {
          clearTimeout(timer);
          resolve(byId);
          return;
        }
        setTimeout(poll, 20);
      };
      poll();
    });

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));

    const realStderr = stderr
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.includes('ExperimentalWarning') && !l.includes('--trace-warnings'))
      .join('\n');
    assert.equal(realStderr, '', `unexpected bundle stderr: ${realStderr}`);
    assert.equal(responses.get(2).result.tools.length, 6, 'expected 6 tools in packaged bundle');
    const content = responses.get(3).result.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text.includes('Antigravity'), 'UI resource HTML missing expected title');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const uiHtmlPath = path.join(ROOT, 'ui', 'dist', 'app.html');
  const nodeModulesPath = path.join(ROOT, 'node_modules');
  assert.ok(fs.existsSync(uiHtmlPath), 'ui/dist/app.html not found — run `npm run build` first');
  assert.ok(fs.existsSync(nodeModulesPath), 'node_modules not found — run `npm ci --omit=dev` or `npm install` first');

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = String(manifest.version || pkg.version || '1.0.0').trim();

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGE_DIR, 'ui', 'dist'), { recursive: true });

  for (const file of ROOT_FILES) {
    fs.copyFileSync(path.join(ROOT, file), path.join(STAGE_DIR, file));
  }
  for (const dir of COPY_DIRS) {
    copyFilteredDir(path.join(ROOT, dir), path.join(STAGE_DIR, dir));
  }
  fs.copyFileSync(uiHtmlPath, path.join(STAGE_DIR, 'ui', 'dist', 'app.html'));

  await smokeTestBundle(STAGE_DIR);

  const baseName = `${PLUGIN_NAME}-v${version}`;
  const zipPath = path.join(DIST_DIR, `${baseName}.zip`);
  const tarPath = path.join(DIST_DIR, `${baseName}.tar.gz`);
  const distHtmlPath = path.join(DIST_DIR, 'app.html');
  const sumsPath = path.join(DIST_DIR, 'SHA256SUMS.txt');

  writeZip(STAGE_DIR, PLUGIN_NAME, zipPath);
  execFileSync('tar', ['-czf', tarPath, '-C', DIST_DIR, PLUGIN_NAME], { stdio: 'inherit' });
  fs.copyFileSync(uiHtmlPath, distHtmlPath);

  const sumLines = [
    `${sha256File(zipPath)}  ${path.basename(zipPath)}`,
    `${sha256File(tarPath)}  ${path.basename(tarPath)}`,
    `${sha256File(distHtmlPath)}  app.html`,
  ];
  fs.writeFileSync(sumsPath, `${sumLines.join('\n')}\n`, 'utf8');

  const zipMB = (fs.statSync(zipPath).size / 1024 / 1024).toFixed(2);
  const tarMB = (fs.statSync(tarPath).size / 1024 / 1024).toFixed(2);
  console.log(`Packaged ${baseName}: zip=${zipMB} MiB, tar.gz=${tarMB} MiB, smoke=OK`);
}

main().catch((err) => {
  console.error('Packaging failed:', err);
  process.exit(1);
});
