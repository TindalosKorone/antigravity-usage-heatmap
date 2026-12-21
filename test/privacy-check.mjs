import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_PATHS = [
  /(^|\/)settings\.json$/,
  /(^|\/)transcript-cache\.json$/,
  /(^|\/)data(\/|$)/,
  /\.db(-wal|-shm)?$/i,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)ui\/dist(\/|$)/,
  /(^|\/)dist(\/|$)/,
];

const FORBIDDEN_CONTENT = [
  {
    name: 'Windows user path',
    re: /[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+/,
  },
  {
    name: 'Unix user home path',
    re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//,
  },
  {
    name: 'GitHub token',
    re: /\bgh[opsu]_[A-Za-z0-9]{20,}\b/,
  },
  {
    name: 'Hardcoded CSRF token',
    re: /x-codeium-csrf-token['"]?\s*[:=]\s*['"][^'"]+['"]/i,
  },
];

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function listRepoFiles() {
  try {
    const out = execFileSync('git', ['ls-files'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tracked = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tracked.length > 0) return tracked;
  } catch {
    // Fallback to recursive walk when not inside a git repo
  }

  const results = [];
  const skipDirs = new Set(['.git', 'node_modules', 'dist']);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (entry.name === 'dist' && (rel === 'ui/dist' || rel === 'dist')) continue;
        if (skipDirs.has(entry.name) && entry.name !== 'dist') continue;
        walk(full);
      } else {
        results.push(rel);
      }
    }
  };
  walk(ROOT);
  return results;
}

const files = listRepoFiles();
const findings = [];

for (const rel of files) {
  const normalized = rel.replace(/\\/g, '/');
  for (const re of FORBIDDEN_PATHS) {
    if (re.test(normalized)) {
      findings.push(`${normalized}: forbidden path (${re})`);
    }
  }

  if (
    normalized === 'test/privacy-check.mjs' ||
    normalized.endsWith('package-lock.json') ||
    normalized.endsWith('.png') ||
    normalized.endsWith('.jpg') ||
    normalized.endsWith('.webp')
  ) {
    continue;
  }

  const fullPath = path.join(ROOT, rel);
  if (!fs.existsSync(fullPath)) continue;
  const content = fs.readFileSync(fullPath, 'utf8');

  for (const rule of FORBIDDEN_CONTENT) {
    const match = rule.re.exec(content);
    if (match) {
      findings.push(`${normalized}: matched ${rule.name} (${match[0].slice(0, 60)})`);
    }
  }

  const emails = content.match(EMAIL_RE) || [];
  for (const email of emails) {
    const lower = email.toLowerCase();
    if (!lower.endsWith('@users.noreply.github.com') && !lower.endsWith('@example.com')) {
      findings.push(`${normalized}: possible personal email (${email})`);
    }
  }
}

if (findings.length > 0) {
  console.error('Privacy check failed:');
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`Privacy check passed (${files.length} files scanned).`);
