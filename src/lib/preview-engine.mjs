import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import mammoth from 'mammoth';
import { marked } from 'marked';
import * as XLSX from 'xlsx';
import { buildSidecarLinks } from './conversations.mjs';
import { resolveDataDir } from './project-store.mjs';

const execFileAsync = promisify(execFile);

const MAX_MD_BYTES = 2 * 1024 * 1024;
const MAX_OFFICE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_CODE_BYTES = 256 * 1024;
const MAX_PDF_BASE64_BUDGET = 6 * 1024 * 1024;
const MAX_SHEETS = 8;
const MAX_SHEET_ROWS = 200;
const MAX_SHEET_COLS = 40;

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const CODE_LANG_MAP = {
  '.r': 'r',
  '.rmd': 'markdown',
  '.qmd': 'markdown',
  '.py': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.jsx': 'jsx',
  '.json': 'json',
  '.txt': 'plaintext',
  '.tex': 'latex',
  '.bib': 'bibtex',
  '.sql': 'sql',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.html': 'html',
  '.css': 'css',
  '.log': 'plaintext',
  '.ini': 'ini',
  '.conf': 'plaintext',
};

export const BLOCKED_OPEN_EXTS = new Set([
  '.app',
  '.dmg',
  '.pkg',
  '.command',
  '.sh',
  '.zsh',
  '.bash',
  '.csh',
  '.ksh',
  '.exe',
  '.bat',
  '.cmd',
  '.vbs',
  '.vbe',
  '.js',
  '.mjs',
  '.cjs',
  '.jse',
  '.wsf',
  '.wsh',
  '.ps1',
  '.msi',
  '.scr',
  '.com',
  '.jar',
  '.workflow',
  '.action',
  '.scpt',
  '.applescript',
  '.osascript',
  '.terminal',
  '.inetloc',
  '.webloc',
]);

let cachedCapabilities = null;

function findExecutable(candidates, cmdName) {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const out = execFileSync('which', [cmdName], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out && existsSync(out)) return out;
  } catch {
    // not found
  }
  return null;
}

export function detectPreviewCapabilities(options = {}) {
  if (cachedCapabilities && !options.refresh && !options.pluginsDir) {
    return cachedCapabilities;
  }
  const pluginsDir = options.pluginsDir || join(homedir(), '.gemini', 'config', 'plugins');
  const sofficePath = findExecutable(
    [
      '/opt/homebrew/bin/soffice',
      '/usr/local/bin/soffice',
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    ],
    'soffice'
  );
  const pdftoppmPath = findExecutable(
    ['/opt/homebrew/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/usr/bin/pdftoppm'],
    'pdftoppm'
  );
  const pdfinfoPath = findExecutable(
    ['/opt/homebrew/bin/pdfinfo', '/usr/local/bin/pdfinfo', '/usr/bin/pdfinfo'],
    'pdfinfo'
  );
  const sidecarStudioInstalled = existsSync(
    join(pluginsDir, 'antigravity-sidecar-studio', 'plugin.json')
  );

  const result = {
    soffice: Boolean(sofficePath),
    sofficePath,
    pdftoppm: Boolean(pdftoppmPath),
    pdftoppmPath,
    pdfinfo: Boolean(pdfinfoPath),
    pdfinfoPath,
    sidecarStudioInstalled,
  };

  if (!options.pluginsDir) {
    cachedCapabilities = result;
  }
  return result;
}

function readHeadUtf8(absPath, maxBytes) {
  const fd = openSync(absPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

async function getPdfTotalPages(pdfPath, pdfinfoPath) {
  if (!pdfinfoPath) return null;
  try {
    const { stdout } = await execFileAsync(pdfinfoPath, [pdfPath], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    const match = stdout.match(/^Pages:\s*(\d+)/m);
    return match ? Number.parseInt(match[1], 10) : null;
  } catch {
    return null;
  }
}

function extractPageNumber(fileName) {
  const match = fileName.match(/-(\d+)\.png$/);
  return match ? Number.parseInt(match[1], 10) : 0;
}

async function renderPdfPages(pdfPath, caps, maxPages) {
  if (!caps.pdftoppmPath) {
    return {
      ok: true,
      kind: 'unsupported',
      reason: '未检测到 pdftoppm，无法在工作台内离线渲染 PDF 页面。建议使用 Sidecar Studio 或本机软件打开。',
    };
  }

  const totalPages = await getPdfTotalPages(pdfPath, caps.pdfinfoPath);
  const safeMaxPages = Math.max(1, Math.min(20, Number(maxPages) || 8));
  const outDir = mkdtempSync(join(tmpdir(), 'rp-pdf-preview-'));
  try {
    const prefix = join(outDir, 'page');
    await execFileAsync(
      caps.pdftoppmPath,
      ['-png', '-r', '130', '-f', '1', '-l', String(safeMaxPages), pdfPath, prefix],
      {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      }
    );

    const pngFiles = readdirSync(outDir)
      .filter((f) => f.endsWith('.png'))
      .sort((a, b) => extractPageNumber(a) - extractPageNumber(b));

    const pages = [];
    let totalBase64Bytes = 0;
    let truncatedBySize = false;

    for (let idx = 0; idx < pngFiles.length; idx += 1) {
      const pngPath = join(outDir, pngFiles[idx]);
      const buf = readFileSync(pngPath);
      const dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      if (pages.length > 0 && totalBase64Bytes + dataUrl.length > MAX_PDF_BASE64_BUDGET) {
        truncatedBySize = true;
        break;
      }
      totalBase64Bytes += dataUrl.length;
      pages.push({
        page: extractPageNumber(pngFiles[idx]) || idx + 1,
        dataUrl,
      });
    }

    const effectiveTotal = totalPages || pngFiles.length;
    const truncatedPages =
      (typeof totalPages === 'number' && totalPages > pages.length) ||
      truncatedBySize ||
      (totalPages === null && pngFiles.length >= safeMaxPages);

    return {
      ok: true,
      kind: 'pdf_pages',
      pages,
      renderedPages: pages.length,
      totalPages: effectiveTotal,
      truncatedPages,
      truncatedBySize,
    };
  } finally {
    try {
      rmSync(outDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

async function convertPptxToCachedPdf(pptxPath, st, caps, dataDir) {
  const cacheDir = join(dataDir, 'cache', 'office-pdf');
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const cacheKey = createHash('sha256')
    .update(`${pptxPath}|${st.size}|${st.mtimeMs}`)
    .digest('hex');
  const cachedPdfPath = join(cacheDir, `${cacheKey}.pdf`);
  if (existsSync(cachedPdfPath)) {
    return cachedPdfPath;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'rp-soffice-'));
  const profileDir = join(workDir, 'profile');
  const outDir = join(workDir, 'out');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  try {
    await execFileAsync(
      caps.sofficePath,
      [
        '--headless',
        '--norestore',
        '--nolockcheck',
        `-env:UserInstallation=file://${profileDir}`,
        '--convert-to',
        'pdf',
        '--outdir',
        outDir,
        pptxPath,
      ],
      {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      }
    );

    const produced = readdirSync(outDir).find((f) => f.toLowerCase().endsWith('.pdf'));
    if (!produced) {
      throw new Error('LibreOffice 转换完成但未生成 PDF 文件。');
    }
    const producedPath = join(outDir, produced);
    const tmpCache = join(cacheDir, `.${cacheKey}.${process.pid}.tmp.pdf`);
    const buf = readFileSync(producedPath);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(tmpCache, buf);
    renameSync(tmpCache, cachedPdfPath);
    return cachedPdfPath;
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function cellToString(val) {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? '' : val.toISOString().slice(0, 19).replace('T', ' ');
  }
  return String(val);
}

export async function generateFilePreview(absPath, options = {}) {
  const resolvedPath = resolve(absPath);
  const st = statSync(resolvedPath);
  if (!st.isFile()) {
    throw new Error('目标路径不是常规文件，无法预览。');
  }

  const ext = extname(resolvedPath).toLowerCase();
  const name = basename(resolvedPath);
  const dataDir = resolveDataDir(options);
  const caps = detectPreviewCapabilities(options);
  const sidecarLinks = buildSidecarLinks(resolvedPath);
  const baseMeta = {
    path: resolvedPath,
    name,
    ext,
    size: st.size,
    mtimeMs: st.mtimeMs,
    mtimeIso: new Date(st.mtimeMs).toISOString(),
    ...sidecarLinks,
  };

  if (ext === '.md' || ext === '.markdown') {
    if (st.size > MAX_MD_BYTES) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: `Markdown 文件过大（${(st.size / 1024 / 1024).toFixed(1)} MB > 2 MB 上限），请使用 Sidecar Studio 或本地编辑器打开。`,
      };
    }
    const text = readFileSync(resolvedPath, 'utf8');
    const html = await marked.parse(text);
    return {
      ...baseMeta,
      ok: true,
      kind: 'html',
      html,
      rawTextLength: text.length,
    };
  }

  if (ext === '.docx') {
    if (st.size > MAX_OFFICE_BYTES) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: 'Word 文件超过 25 MB 预览上限，请使用 Sidecar Studio 或本机软件打开。',
      };
    }
    const result = await mammoth.convertToHtml({ path: resolvedPath });
    return {
      ...baseMeta,
      ok: true,
      kind: 'html',
      html: result.value || '',
      warnings: Array.isArray(result.messages)
        ? result.messages.map((m) => m.message).slice(0, 20)
        : [],
    };
  }

  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
    if (st.size > MAX_OFFICE_BYTES) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: '表格文件超过 25 MB 预览上限，请使用 Sidecar Studio 或本机软件打开。',
      };
    }
    const workbook =
      ext === '.csv'
        ? XLSX.read(readFileSync(resolvedPath, 'utf8'), { type: 'string', cellDates: true })
        : XLSX.read(readFileSync(resolvedPath), { type: 'buffer', cellDates: true });

    const allSheetNames = workbook.SheetNames || [];
    const targetNames = allSheetNames.slice(0, MAX_SHEETS);
    const sheets = targetNames.map((sheetName) => {
      const sheet = workbook.Sheets[sheetName];
      const matrix = XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        defval: '',
        blankrows: false,
      });
      const totalRows = matrix.length;
      const totalCols = matrix.reduce(
        (max, row) => Math.max(max, Array.isArray(row) ? row.length : 0),
        0
      );
      const rows = matrix.slice(0, MAX_SHEET_ROWS).map((row) => {
        const arr = Array.isArray(row) ? row : [];
        return arr.slice(0, MAX_SHEET_COLS).map(cellToString);
      });
      return {
        name: sheetName,
        rows,
        totalRows,
        totalCols,
        truncatedRows: totalRows > MAX_SHEET_ROWS,
        truncatedCols: totalCols > MAX_SHEET_COLS,
        truncated: totalRows > MAX_SHEET_ROWS || totalCols > MAX_SHEET_COLS,
      };
    });

    return {
      ...baseMeta,
      ok: true,
      kind: 'sheets',
      sheets,
      totalSheets: allSheetNames.length,
      truncatedSheets: allSheetNames.length > MAX_SHEETS,
    };
  }

  if (ext === '.pdf') {
    const rendered = await renderPdfPages(resolvedPath, caps, options.maxPages ?? 8);
    return {
      ...baseMeta,
      ...rendered,
    };
  }

  if (ext === '.pptx') {
    if (st.size > MAX_OFFICE_BYTES) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: 'PPTX 文件超过 25 MB 预览上限，请使用 Sidecar Studio 或本机软件打开。',
      };
    }
    if (!caps.sofficePath || !caps.pdftoppmPath) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: '本机未检测到 LibreOffice (soffice) 或 pdftoppm，无法在线转换 PPTX。请使用 Sidecar Studio 或本机 PowerPoint/Keynote 打开。',
      };
    }
    try {
      const pdfPath = await convertPptxToCachedPdf(resolvedPath, st, caps, dataDir);
      const rendered = await renderPdfPages(pdfPath, caps, options.maxPages ?? 8);
      return {
        ...baseMeta,
        ...rendered,
        convertedFrom: 'pptx',
      };
    } catch (err) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: `PPTX 转 PDF 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (IMAGE_MIME_MAP[ext]) {
    if (st.size > MAX_IMAGE_BYTES) {
      return {
        ...baseMeta,
        ok: true,
        kind: 'unsupported',
        reason: `图片文件过大（${(st.size / 1024 / 1024).toFixed(1)} MB > 6 MB 预览上限），请使用 Sidecar Studio 或本机预览。`,
      };
    }
    const buf = readFileSync(resolvedPath);
    return {
      ...baseMeta,
      ok: true,
      kind: 'image',
      mimeType: IMAGE_MIME_MAP[ext],
      dataUrl: `data:${IMAGE_MIME_MAP[ext]};base64,${buf.toString('base64')}`,
    };
  }

  if (CODE_LANG_MAP[ext]) {
    const code = readHeadUtf8(resolvedPath, MAX_CODE_BYTES);
    return {
      ...baseMeta,
      ok: true,
      kind: 'code',
      language: CODE_LANG_MAP[ext],
      code,
      truncated: st.size > MAX_CODE_BYTES,
    };
  }

  return {
    ...baseMeta,
    ok: true,
    kind: 'unsupported',
    reason: `暂不支持在工作台内直接预览 ${ext || '该类型'} 文件，请使用本机软件或 Finder 打开。`,
  };
}

export function isBlockedExecutablePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  const ext = extname(normalized);
  if (BLOCKED_OPEN_EXTS.has(ext)) {
    return { blocked: true, ext };
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg.endsWith('.app') || seg.endsWith('.workflow') || seg.endsWith('.action')) {
      return { blocked: true, ext: extname(seg) };
    }
  }
  return { blocked: false, ext };
}

export function openLocalPath(absPath, options = {}) {
  const resolvedPath = resolve(absPath);
  const check = isBlockedExecutablePath(resolvedPath);
  if (check.blocked) {
    const err = new Error(`安全策略已拦截：禁止通过工作台打开可执行或脚本类型文件（${check.ext}）。`);
    err.code = 'EACCES_BLOCKED_TYPE';
    throw err;
  }

  const revealInFinder = Boolean(options.revealInFinder);
  if (options.dryRun) {
    return {
      ok: true,
      openedPath: resolvedPath,
      revealInFinder,
      dryRun: true,
    };
  }

  const args = revealInFinder ? ['-R', resolvedPath] : [resolvedPath];
  const spawner = options.spawner || spawn;
  const child = spawner('open', args, {
    detached: true,
    stdio: 'ignore',
  });
  if (typeof child?.unref === 'function') {
    child.unref();
  }

  return {
    ok: true,
    openedPath: resolvedPath,
    revealInFinder,
  };
}
