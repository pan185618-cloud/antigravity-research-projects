import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = dirname(__dirname);

const ENTRY_JS = join(ROOT, 'src', 'ui', 'app.js');
const ENTRY_CSS = join(ROOT, 'src', 'ui', 'styles.css');
const OUT_DIR = join(ROOT, 'dist');
const OUT_HTML = join(OUT_DIR, 'app.html');
const MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

function escapeInlineScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

function formatSize(bytes) {
  const kb = (bytes / 1024).toFixed(2);
  const mb = (bytes / (1024 * 1024)).toFixed(2);
  return `${bytes} bytes (${kb} KB / ${mb} MB)`;
}

async function main() {
  if (!existsSync(ENTRY_JS)) {
    throw new Error(`找不到前端入口文件: ${ENTRY_JS}`);
  }
  if (!existsSync(ENTRY_CSS)) {
    throw new Error(`找不到样式文件: ${ENTRY_CSS}`);
  }

  const jsResult = await build({
    entryPoints: [ENTRY_JS],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
    logLevel: 'silent',
  });

  if (!jsResult.outputFiles || jsResult.outputFiles.length === 0) {
    throw new Error('esbuild 未生成 JS 输出');
  }

  const rawJs = jsResult.outputFiles[0].text;
  const safeJs = escapeInlineScript(rawJs);

  const rawCss = readFileSync(ENTRY_CSS, 'utf8');
  const cssResult = await transform(rawCss, {
    loader: 'css',
    minify: true,
  });
  const safeCss = escapeInlineStyle(cssResult.code);

  // 严格兼容 MCP Apps 最严默认 CSP（default-src 'none'）：零外链、零 CDN、仅内联 style 与 script
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<title>科研项目 · Antigravity Research Projects</title>',
    `<style>${safeCss}</style>`,
    '</head>',
    '<body>',
    '<div id="app"></div>',
    `<script>${safeJs}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');

  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength >= MAX_BYTES) {
    throw new Error(
      `构建产物超过 10 MiB 上限: ${formatSize(byteLength)} >= ${MAX_BYTES} bytes`
    );
  }

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT_HTML, html, 'utf8');

  console.log(`Built ${OUT_HTML}`);
  console.log(`Size: ${formatSize(byteLength)}`);
}

main().catch((err) => {
  console.error('[build] 失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
