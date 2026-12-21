import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, 'src');
const distDir = path.join(__dirname, 'dist');

async function build() {
  const [template, css] = await Promise.all([
    fs.readFile(path.join(srcDir, 'template.html'), 'utf8'),
    fs.readFile(path.join(srcDir, 'styles.css'), 'utf8'),
  ]);

  const result = await esbuild.build({
    entryPoints: [path.join(srcDir, 'main.js')],
    bundle: true,
    format: 'iife',
    minify: true,
    platform: 'browser',
    target: 'es2020',
    write: false,
    legalComments: 'none',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  const js = result.outputFiles[0].text;
  const safeJs = js.replace(/<\/script/gi, '<\\/script');

  const html = template
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => safeJs);

  if (html.includes('/*__INLINE_CSS__*/') || html.includes('/*__INLINE_JS__*/')) {
    throw new Error('Template placeholders were not replaced cleanly.');
  }

  await fs.mkdir(distDir, { recursive: true });
  const outPath = path.join(distDir, 'app.html');
  await fs.writeFile(outPath, html, 'utf8');

  const stat = await fs.stat(outPath);
  const kb = (stat.size / 1024).toFixed(1);
  console.log(`Built ${outPath} (${stat.size} bytes / ${kb} KiB)`);

  // Check for accidental external URLs in sensitive contexts
  const externalMatches = html.match(/(?:https?:\/\/[^\s"'`)<>]+)/gi) || [];
  const filteredExternal = externalMatches.filter((u) => {
    // Allow harmless XML/SVG namespaces if ever present
    if (u.startsWith('http://www.w3.org/2000/svg') || u.startsWith('http://www.w3.org/1999/xhtml') || u.startsWith('http://www.w3.org/1999/xlink')) {
      return false;
    }
    return true;
  });

  if (filteredExternal.length > 0) {
    console.warn(`WARNING: Found ${filteredExternal.length} non-namespace URL(s):`, [...new Set(filteredExternal)].slice(0, 10));
  }
}

build().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
