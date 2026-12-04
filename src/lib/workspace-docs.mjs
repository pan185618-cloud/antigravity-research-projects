import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import {
  buildSidecarLinks,
  classifyDocCategory,
  PREVIEWABLE_DOC_EXTS,
} from './conversations.mjs';
import { resolveDataDir } from './project-store.mjs';

export const IGNORED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.cache',
  '.DS_Store',
  '.system_generated',
  '.idea',
  '.vscode',
  '.next',
  '.nuxt',
  '.agents',
]);

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_ENTRIES_PER_DIR = 2500;
const MEMORY_LINE_RE = /^-\s+\[(\d{4}-\d{2}-\d{2})\](?:\s+\[([^\]]+)\])?\s+(.+)$/;

function isPathInside(realTarget, realRoot) {
  if (realTarget === realRoot) return true;
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return realTarget.startsWith(prefix);
}

function hasSystemGeneratedSegment(filePath) {
  const parts = String(filePath || '')
    .replace(/\\/g, '/')
    .split('/');
  return parts.includes('.system_generated');
}

export function assertPathInProject(targetPath, allowedRoots = []) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    const err = new Error('文件路径不能为空。');
    err.code = 'EINVAL';
    throw err;
  }
  const raw = targetPath.trim();
  if (raw.includes('\0')) {
    const err = new Error('文件路径包含非法字符。');
    err.code = 'EACCES_OUT_OF_SCOPE';
    throw err;
  }
  if (hasSystemGeneratedSegment(raw)) {
    const err = new Error('禁止访问 .system_generated 内部目录。');
    err.code = 'EACCES_OUT_OF_SCOPE';
    throw err;
  }

  let realTarget;
  try {
    realTarget = realpathSync(resolve(raw));
  } catch {
    const err = new Error(`目标文件不存在或无法访问：${raw}`);
    err.code = 'ENOENT';
    throw err;
  }

  if (hasSystemGeneratedSegment(realTarget)) {
    const err = new Error('禁止访问 .system_generated 内部目录。');
    err.code = 'EACCES_OUT_OF_SCOPE';
    throw err;
  }

  const realRoots = [];
  for (const root of allowedRoots || []) {
    if (typeof root !== 'string' || !root.trim()) continue;
    try {
      realRoots.push(realpathSync(resolve(root)));
    } catch {
      // Skip non-existent roots
    }
  }

  if (realRoots.length === 0) {
    const err = new Error('当前项目没有可用的授权目录。');
    err.code = 'EACCES_OUT_OF_SCOPE';
    throw err;
  }

  const allowed = realRoots.some((root) => isPathInside(realTarget, root));
  if (!allowed) {
    const err = new Error('访问被拒绝：目标路径越界，不在当前项目授权目录或关联对话目录内。');
    err.code = 'EACCES_OUT_OF_SCOPE';
    throw err;
  }

  return realTarget;
}

export function scanProjectOutputs(folders = [], brainOutputs = [], options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 80;
  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : DEFAULT_MAX_DEPTH;
  const maxEntriesPerDir =
    Number.isInteger(options.maxEntriesPerDir) && options.maxEntriesPerDir > 0
      ? options.maxEntriesPerDir
      : DEFAULT_MAX_ENTRIES_PER_DIR;

  const dedupMap = new Map();
  const visitedDirs = new Set();

  for (const folder of folders || []) {
    const folderPath = typeof folder === 'string' ? folder : folder?.path;
    if (!folderPath || !existsSync(folderPath)) continue;

    let realRoot;
    try {
      realRoot = realpathSync(folderPath);
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }

    const queue = [{ dir: realRoot, depth: 0 }];
    let scannedCount = 0;

    while (queue.length > 0 && scannedCount < maxEntriesPerDir) {
      const { dir, depth } = queue.shift();
      if (visitedDirs.has(dir)) continue;
      visitedDirs.add(dir);

      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (scannedCount >= maxEntriesPerDir) break;
        scannedCount += 1;

        const name = entry.name;
        if (!name || name === '.DS_Store' || name.startsWith('~$')) continue;

        const fullPath = join(dir, name);
        if (entry.isDirectory()) {
          if (IGNORED_DIR_NAMES.has(name) || name.startsWith('.')) continue;
          if (depth < maxDepth) {
            try {
              const realSub = realpathSync(fullPath);
              if (!visitedDirs.has(realSub)) {
                queue.push({ dir: realSub, depth: depth + 1 });
              }
            } catch {
              // ignore unreadable dir
            }
          }
          continue;
        }

        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (name.startsWith('.')) continue;

        const ext = extname(name).toLowerCase();
        if (!PREVIEWABLE_DOC_EXTS.has(ext)) continue;

        let realFile;
        let st;
        try {
          realFile = realpathSync(fullPath);
          if (!isPathInside(realFile, realRoot)) continue;
          st = statSync(realFile);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }

        if (!dedupMap.has(realFile)) {
          dedupMap.set(realFile, {
            path: realFile,
            relativePath: relative(realRoot, realFile).replace(/\\/g, '/'),
            rootFolder: realRoot,
            name,
            ext,
            category: classifyDocCategory(ext),
            size: st.size,
            mtimeMs: st.mtimeMs,
            mtimeIso: new Date(st.mtimeMs).toISOString(),
            source: 'workspace',
            conversationId: null,
            ...buildSidecarLinks(realFile),
          });
        }
      }
    }
  }

  for (const item of brainOutputs || []) {
    if (!item || !item.path) continue;
    let key;
    try {
      key = realpathSync(item.path);
    } catch {
      key = resolve(item.path);
    }
    if (!dedupMap.has(key)) {
      dedupMap.set(key, {
        ...item,
        path: key,
        ...(item.sidecarUrl ? {} : buildSidecarLinks(key)),
      });
    }
  }

  const allItems = Array.from(dedupMap.values()).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  const truncated = allItems.length > limit;
  const items = allItems.slice(0, limit);

  return {
    items,
    totalFound: allItems.length,
    truncated,
  };
}

function atomicWriteText(targetPath, content) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, targetPath);
}

function assertWritableFileInDir(rootDir, targetFilePath) {
  const realRoot = realpathSync(resolve(rootDir));
  const parentDir = dirname(targetFilePath);
  if (existsSync(parentDir)) {
    const realParent = realpathSync(parentDir);
    if (!isPathInside(realParent, realRoot)) {
      const err = new Error('目标写入目录越界，已阻止写入。');
      err.code = 'EACCES_OUT_OF_SCOPE';
      throw err;
    }
  }
  if (existsSync(targetFilePath)) {
    const lst = lstatSync(targetFilePath);
    if (lst.isSymbolicLink()) {
      const realTarget = realpathSync(targetFilePath);
      if (!isPathInside(realTarget, realRoot)) {
        const err = new Error('目标文件是指向项目外的软链接，已阻止写入。');
        err.code = 'EACCES_OUT_OF_SCOPE';
        throw err;
      }
    }
  }
}

export function readInstructions(primaryFolder) {
  if (!primaryFolder || typeof primaryFolder !== 'string' || !existsSync(primaryFolder)) {
    return {
      exists: false,
      path: null,
      content: '',
      geminiMdExists: false,
      geminiMdPath: null,
      writable: false,
    };
  }
  const realRoot = realpathSync(resolve(primaryFolder));
  const agentsPath = join(realRoot, 'AGENTS.md');
  const geminiPath = join(realRoot, 'GEMINI.md');
  const exists = existsSync(agentsPath);
  const geminiMdExists = existsSync(geminiPath);
  let content = '';
  if (exists) {
    try {
      content = readFileSync(agentsPath, 'utf8');
    } catch {
      content = '';
    }
  }
  return {
    exists,
    path: agentsPath,
    content,
    geminiMdExists,
    geminiMdPath: geminiMdExists ? geminiPath : null,
    writable: true,
  };
}

export function writeInstructions(primaryFolder, content) {
  if (!primaryFolder || typeof primaryFolder !== 'string' || !existsSync(primaryFolder)) {
    throw new Error('当前项目没有有效的本地主目录，无法保存 AGENTS.md。');
  }
  const realRoot = realpathSync(resolve(primaryFolder));
  if (!statSync(realRoot).isDirectory()) {
    throw new Error('项目主目录不是有效文件夹。');
  }
  const agentsPath = join(realRoot, 'AGENTS.md');
  assertWritableFileInDir(realRoot, agentsPath);
  const normalizedContent = typeof content === 'string' ? content : String(content ?? '');
  atomicWriteText(agentsPath, normalizedContent);
  return readInstructions(realRoot);
}

function sanitizeProjectIdForFile(projectId) {
  const safe = String(projectId || 'unknown')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  return safe || 'unknown';
}

function resolveMemoryLocation(primaryFolder, projectId, options = {}) {
  if (primaryFolder && typeof primaryFolder === 'string' && existsSync(primaryFolder)) {
    try {
      const realRoot = realpathSync(resolve(primaryFolder));
      if (statSync(realRoot).isDirectory()) {
        return {
          rootDir: realRoot,
          filePath: join(realRoot, '.agents', 'research-memory.md'),
          location: 'workspace',
        };
      }
    } catch {
      // fall through
    }
  }
  const dataDir = resolveDataDir(options);
  const memDir = join(dataDir, 'memories');
  return {
    rootDir: dataDir,
    filePath: join(memDir, `${sanitizeProjectIdForFile(projectId)}.md`),
    location: 'plugin_data',
  };
}

function makeEntryId(lineIndex, date, tag, text) {
  return createHash('sha1')
    .update(`${lineIndex}|${date}|${tag}|${text}`)
    .digest('hex')
    .slice(0, 12);
}

export function parseMemoryEntries(rawContent = '') {
  const lines = String(rawContent || '').split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(MEMORY_LINE_RE);
    if (!match) continue;
    const [, date, rawTag, text] = match;
    const tag = (rawTag || 'note').trim();
    const cleanText = text.trim();
    entries.push({
      id: makeEntryId(i, date, tag, cleanText),
      date,
      tag,
      text: cleanText,
      lineIndex: i,
    });
  }
  return entries;
}

export function readMemory(primaryFolder, projectId, options = {}) {
  const { filePath, location } = resolveMemoryLocation(primaryFolder, projectId, options);
  const exists = existsSync(filePath);
  let rawContent = '';
  if (exists) {
    try {
      rawContent = readFileSync(filePath, 'utf8');
    } catch {
      rawContent = '';
    }
  }
  return {
    path: filePath,
    location,
    exists,
    rawContent,
    entries: parseMemoryEntries(rawContent),
  };
}

export function updateMemory(primaryFolder, projectId, payload = {}, options = {}) {
  const { rootDir, filePath } = resolveMemoryLocation(primaryFolder, projectId, options);
  mkdirSync(dirname(filePath), { recursive: true });
  assertWritableFileInDir(rootDir, filePath);

  const action = payload?.action || 'save_raw';

  if (action === 'save_raw' || action === 'replace') {
    const nextContent =
      typeof payload.rawContent === 'string'
        ? payload.rawContent
        : typeof payload.content === 'string'
          ? payload.content
          : '';
    atomicWriteText(filePath, nextContent);
    return readMemory(primaryFolder, projectId, options);
  }

  const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';

  if (action === 'add') {
    const text = typeof payload.text === 'string' ? payload.text.trim().replace(/\r?\n+/g, ' ') : '';
    if (!text) {
      throw new Error('记忆条目内容不能为空。');
    }
    const tag =
      typeof payload.tag === 'string' && payload.tag.trim()
        ? payload.tag.trim().replace(/[\[\]\r\n]/g, '').slice(0, 40)
        : 'note';
    const date = new Date().toISOString().slice(0, 10);
    const line = `- [${date}] [${tag}] ${text}`;

    let nextContent;
    if (!current.trim()) {
      nextContent = `# 项目科研记忆\n\n${line}\n`;
    } else {
      const suffix = current.endsWith('\n') ? '' : '\n';
      nextContent = `${current}${suffix}${line}\n`;
    }
    atomicWriteText(filePath, nextContent);
    return readMemory(primaryFolder, projectId, options);
  }

  if (action === 'remove' || action === 'delete') {
    const entries = parseMemoryEntries(current);
    let targetLine = -1;
    if (typeof payload.entryId === 'string' && payload.entryId.trim()) {
      const found = entries.find((e) => e.id === payload.entryId.trim());
      if (found) targetLine = found.lineIndex;
    } else if (Number.isInteger(payload.lineIndex)) {
      const found = entries.find((e) => e.lineIndex === payload.lineIndex);
      if (found) targetLine = found.lineIndex;
    }

    if (targetLine < 0) {
      throw new Error('未找到要删除的记忆条目。');
    }

    const lines = current.split(/\r?\n/);
    lines.splice(targetLine, 1);
    atomicWriteText(filePath, lines.join('\n'));
    return readMemory(primaryFolder, projectId, options);
  }

  throw new Error(`不支持的记忆操作类型：${action}`);
}
