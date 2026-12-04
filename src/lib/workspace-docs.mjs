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
import {
  computeFileSha256,
  groupOutputsWithVersions,
  readOutputsIndex,
  syncObservedOutputs,
} from './outputs-index.mjs';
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

const CORE_DELIVERABLE_EXTS = new Set(['.docx', '.pptx', '.pdf', '.xlsx', '.xls']);

const DELIVERABLE_DIR_NAMES = new Set([
  'outputs',
  'reports',
  'figures_final',
  '人工审核_最终输出',
  'manuscript',
]);

// Substring noise patterns (safe from biomedical false positives)
const NOISE_SUBSTRING_RE =
  /(?:handoff|交接|中间|调试|backup|debug|cache|scratch|edit_log|99_audit|_validation|node_modules)/i;

// Delimited ASCII noise tokens (avoids false positives like ophthalmology/threshold/template)
const NOISE_TOKEN_RE = /(?:^|[^a-z])(drafts?|tmp|temp|old|logs?|bak)(?:$|[^a-z])/i;

// Core deliverable filename keywords
const DELIVERABLE_KEYWORD_RE =
  /(?:申报书|标书|论文|manuscript|报告|report|汇报|slides|proposal|figure|table|codebook|数据字典|终稿|final|定稿|审稿|reply|response)/i;

export function classifyDeliverable({ name, relPath, ext, size } = {}) {
  const normalizedRel = String(relPath || name || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const fileName = String(name || basename(normalizedRel) || '').trim();
  const normalizedExt = String(ext || extname(fileName) || '').toLowerCase();
  const segments = normalizedRel.split('/').filter(Boolean);
  const allTargets = segments.length > 0 ? segments : fileName ? [fileName] : [];

  for (const seg of allTargets) {
    const lowerSeg = seg.toLowerCase();
    if (
      seg.startsWith('~$') ||
      lowerSeg === '.ds_store' ||
      NOISE_SUBSTRING_RE.test(seg) ||
      NOISE_TOKEN_RE.test(seg)
    ) {
      return {
        isNoise: true,
        isDeliverable: false,
        tier: 'noise',
        reason: 'noise_pattern',
      };
    }
  }

  if (fileName) {
    const lowerName = fileName.toLowerCase();
    if (
      fileName.startsWith('~$') ||
      lowerName === '.ds_store' ||
      NOISE_SUBSTRING_RE.test(fileName) ||
      NOISE_TOKEN_RE.test(fileName)
    ) {
      return {
        isNoise: true,
        isDeliverable: false,
        tier: 'noise',
        reason: 'noise_pattern',
      };
    }
  }

  const isPreviewable = !normalizedExt || PREVIEWABLE_DOC_EXTS.has(normalizedExt);

  if (CORE_DELIVERABLE_EXTS.has(normalizedExt)) {
    return {
      isNoise: false,
      isDeliverable: true,
      tier: 'deliverable',
      reason: 'office_or_pdf',
    };
  }

  if (isPreviewable && fileName && DELIVERABLE_KEYWORD_RE.test(fileName)) {
    return {
      isNoise: false,
      isDeliverable: true,
      tier: 'deliverable',
      reason: 'deliverable_keyword',
    };
  }

  const dirSegments = segments.length > 1 ? segments.slice(0, -1) : [];
  const inDeliverableDir = dirSegments.some((seg) => DELIVERABLE_DIR_NAMES.has(seg.toLowerCase()));
  if (isPreviewable && inDeliverableDir) {
    return {
      isNoise: false,
      isDeliverable: true,
      tier: 'deliverable',
      reason: 'deliverable_dir',
    };
  }

  return {
    isNoise: false,
    isDeliverable: false,
    tier: 'reference',
    reason: typeof size === 'number' && size === 0 ? 'empty_reference' : 'reference',
  };
}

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

function canonicalPathSafe(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const abs = resolve(rawPath.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function normalizeRelPathValue(relPath, fallbackName = '') {
  const cleaned = String(relPath || fallbackName || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
  return cleaned || basename(fallbackName || '') || '';
}

function makeProvenance(conv) {
  if (!conv || !conv.id) return null;
  return {
    conversationId: String(conv.id),
    conversationTitle: String(conv.title || ''),
    updatedAt: String(conv.lastModifiedTime || conv.updatedAt || ''),
  };
}

function pickNewerProvenance(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) > 0 ? b : a;
}

export function buildProjectOutputsView({
  dataDir,
  projectId,
  folders = [],
  conversations = [],
  limit = 80,
  allFilesLimit = 120,
  includeAllFiles = true,
  persistIndex = true,
} = {}) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 80;
  const safeAllLimit = Number.isInteger(allFilesLimit) && allFilesLimit > 0 ? allFilesLimit : 120;

  const persistedIndex =
    dataDir && projectId
      ? readOutputsIndex(dataDir, projectId)
      : { version: 1, projectId: projectId || '', updatedAt: null, entries: [] };

  const hiddenPaths = new Set();
  const manualByPath = new Map();
  const persistedByPath = new Map();

  for (const entry of persistedIndex.entries || []) {
    if (!entry?.path) continue;
    const canon = canonicalPathSafe(entry.path);
    if (entry.hidden) {
      hiddenPaths.add(canon);
    }
    if (entry.source === 'manual' && !entry.hidden) {
      manualByPath.set(canon, entry);
    }
    const existing = persistedByPath.get(canon);
    if (!existing || (entry.mtimeMs || 0) >= (existing.mtimeMs || 0)) {
      persistedByPath.set(canon, entry);
    }
  }

  // 1. Scan workspace folders with generous upper bound before filtering noise
  const scanBudget = Math.max(safeAllLimit * 5, 1000);
  const workspaceScan = scanProjectOutputs(folders, [], { limit: scanBudget });

  const allMap = new Map();
  for (const item of workspaceScan.items) {
    const canon = canonicalPathSafe(item.path);
    if (!canon) continue;
    const relPath = normalizeRelPathValue(item.relativePath || item.relPath || item.name, item.name);
    allMap.set(canon, {
      ...item,
      path: canon,
      relPath,
      relativePath: relPath,
      sourceDirName: item.rootFolder ? basename(item.rootFolder) : '',
      modifiedAt: item.mtimeIso || (item.mtimeMs ? new Date(item.mtimeMs).toISOString() : null),
      deliveryState: 'verified',
      source: 'observed',
      provenance: null,
      fromConversationDeliverable: false,
    });
  }

  // 2. Merge conversation deliverables (P0-2) and brain outputs
  for (const conv of Array.isArray(conversations) ? conversations : []) {
    if (!conv || !conv.id) continue;
    const prov = makeProvenance(conv);
    const convItems = [
      ...(Array.isArray(conv.deliverables)
        ? conv.deliverables.map((d) => ({ item: d, declared: true }))
        : []),
      ...(Array.isArray(conv.outputs)
        ? conv.outputs.map((o) => ({ item: o, declared: false }))
        : []),
    ];

    for (const { item, declared } of convItems) {
      if (!item || !item.path) continue;
      const canon = canonicalPathSafe(item.path);
      if (!canon) continue;
      const existing = allMap.get(canon);
      if (existing) {
        existing.provenance = pickNewerProvenance(existing.provenance, prov);
        existing.conversationId = existing.provenance?.conversationId || existing.conversationId;
        if (declared) {
          existing.fromConversationDeliverable = true;
          if (existing.source !== 'manual') {
            existing.source = 'declared';
          }
        }
      } else {
        let st = null;
        try {
          st = statSync(canon);
        } catch {
          st = null;
        }
        const exists = Boolean(st && st.isFile());
        const name = item.name || basename(canon);
        const ext = (item.ext || extname(name)).toLowerCase();
        const relPath = normalizeRelPathValue(item.relPath || item.relativePath || name, name);
        const mtimeMs = exists ? st.mtimeMs : item.mtimeMs || 0;
        const mtimeIso = mtimeMs ? new Date(mtimeMs).toISOString() : item.mtimeIso || null;
        const links = item.sidecarUrl ? {} : buildSidecarLinks(canon);

        allMap.set(canon, {
          ...item,
          path: canon,
          relPath,
          relativePath: relPath,
          rootFolder: item.rootFolder || dirname(canon),
          sourceDirName: item.rootFolder ? basename(item.rootFolder) : basename(dirname(canon)),
          isBrain: Boolean(item.isBrain || item.source === 'brain'),
          name,
          ext,
          category: item.category || classifyDocCategory(ext),
          size: exists ? st.size : item.size || 0,
          mtimeMs,
          mtimeIso,
          modifiedAt: mtimeIso,
          deliveryState: exists ? 'verified' : 'missing',
          source: declared ? 'declared' : 'observed',
          conversationId: prov?.conversationId || null,
          provenance: prov,
          fromConversationDeliverable: declared,
          ...links,
        });
      }
    }
  }

  // 3. Ensure active manual entries from outputs-index.json are always included
  for (const [canon, manualEntry] of manualByPath.entries()) {
    const existing = allMap.get(canon);
    if (existing) {
      existing.source = 'manual';
      existing.title = manualEntry.title || existing.title || null;
      if (!existing.provenance && manualEntry.conversationId) {
        existing.provenance = {
          conversationId: manualEntry.conversationId,
          conversationTitle: manualEntry.conversationTitle || '',
          updatedAt: manualEntry.updatedAt || existing.modifiedAt || '',
        };
        existing.conversationId = manualEntry.conversationId;
      }
    } else {
      let st = null;
      try {
        st = statSync(canon);
      } catch {
        st = null;
      }
      const exists = Boolean(st && st.isFile());
      const name = manualEntry.name || basename(canon);
      const ext = (manualEntry.ext || extname(name)).toLowerCase();
      const mtimeMs = exists ? st.mtimeMs : manualEntry.mtimeMs || 0;
      const mtimeIso = mtimeMs ? new Date(mtimeMs).toISOString() : manualEntry.updatedAt || null;
      const relPath = normalizeRelPathValue(manualEntry.relPath || name, name);
      allMap.set(canon, {
        id: manualEntry.id,
        path: canon,
        relPath,
        relativePath: relPath,
        rootFolder: dirname(canon),
        sourceDirName: basename(dirname(canon)),
        name,
        title: manualEntry.title || null,
        ext,
        category: manualEntry.category || classifyDocCategory(ext),
        size: exists ? st.size : manualEntry.size || 0,
        mtimeMs,
        mtimeIso,
        modifiedAt: mtimeIso,
        sha256: manualEntry.sha256 || '',
        deliveryState: exists ? 'verified' : 'missing',
        source: 'manual',
        conversationId: manualEntry.conversationId || null,
        provenance: manualEntry.conversationId
          ? {
              conversationId: manualEntry.conversationId,
              conversationTitle: manualEntry.conversationTitle || '',
              updatedAt: manualEntry.updatedAt || mtimeIso || '',
            }
          : null,
        fromConversationDeliverable: false,
        ...buildSidecarLinks(canon),
      });
    }
  }

  // 4. Classify items & gather deliverable candidates
  const deliverableCandidates = [];
  const allBaseItems = [];

  for (const item of allMap.values()) {
    const isHidden = hiddenPaths.has(item.path);
    const manualEntry = !isHidden ? manualByPath.get(item.path) || null : null;
    const persisted = persistedByPath.get(item.path) || null;
    const cls = classifyDeliverable({
      name: item.name,
      relPath: item.relPath,
      ext: item.ext,
      size: item.size,
    });

    const isManual = Boolean(manualEntry);
    const effectiveSource = isManual
      ? 'manual'
      : item.source === 'declared' ||
          item.fromConversationDeliverable ||
          persisted?.source === 'declared'
        ? 'declared'
        : 'observed';

    const isDeliverable = !isHidden && (isManual || (cls.isDeliverable && !cls.isNoise));
    const provenance =
      item.provenance ||
      (persisted?.conversationId
        ? {
            conversationId: persisted.conversationId,
            conversationTitle: persisted.conversationTitle || '',
            updatedAt: persisted.updatedAt || item.modifiedAt || '',
          }
        : null);

    let sha256 = item.sha256 || '';
    if (
      !sha256 &&
      persisted?.sha256 &&
      persisted.size === item.size &&
      persisted.mtimeMs === item.mtimeMs
    ) {
      sha256 = persisted.sha256;
    }
    if (!sha256 && isDeliverable && item.deliveryState !== 'missing') {
      sha256 = computeFileSha256(item.path);
    }

    const decorated = {
      id: item.id || persisted?.id || null,
      path: item.path,
      relPath: item.relPath,
      relativePath: item.relPath,
      rootFolder: item.rootFolder || dirname(item.path),
      sourceDirName: item.sourceDirName || basename(item.rootFolder || dirname(item.path)),
      isBrain: Boolean(item.isBrain),
      name: item.name,
      title: item.title || manualEntry?.title || persisted?.title || null,
      ext: item.ext,
      category: item.category || classifyDocCategory(item.ext),
      size: item.size || 0,
      mtimeMs: item.mtimeMs || 0,
      mtimeIso: item.mtimeIso || (item.mtimeMs ? new Date(item.mtimeMs).toISOString() : null),
      modifiedAt: item.modifiedAt || item.mtimeIso || null,
      sha256,
      source: effectiveSource,
      isManual,
      isDeliverable,
      isNoise: cls.isNoise,
      hidden: isHidden,
      deliveryState: item.deliveryState === 'missing' ? 'missing' : 'verified',
      conversationId: provenance?.conversationId || null,
      conversationTitle: provenance?.conversationTitle || null,
      provenance,
      versionCount: 1,
      previousVersions: [],
      sidecarUrl: item.sidecarUrl || buildSidecarLinks(item.path).sidecarUrl,
      sidecarMarkdownLink:
        item.sidecarMarkdownLink || buildSidecarLinks(item.path).sidecarMarkdownLink,
    };

    allBaseItems.push(decorated);
    if (isDeliverable) {
      deliverableCandidates.push(decorated);
    }
  }

  // 5. Persist observed/declared deliverables into outputs-index.json (best effort)
  let syncedIndex = persistedIndex;
  if (persistIndex !== false && dataDir && projectId && deliverableCandidates.length > 0) {
    try {
      syncedIndex = syncObservedOutputs(dataDir, projectId, deliverableCandidates);
    } catch {
      syncedIndex = persistedIndex;
    }
  }

  // 6. Include historical snapshots from outputs-index.json matching active deliverable relPaths
  const activeRelPaths = new Set(
    deliverableCandidates.map((d) => normalizeRelPathValue(d.relPath, d.name).toLowerCase())
  );
  const groupingPool = [...deliverableCandidates];
  const candidateKeys = new Set(
    deliverableCandidates.map((d) => `${d.path}|${d.sha256 || ''}`)
  );

  for (const entry of syncedIndex.entries || []) {
    if (!entry || entry.hidden) continue;
    const relKey = normalizeRelPathValue(entry.relPath, entry.name).toLowerCase();
    if (!activeRelPaths.has(relKey)) continue;
    const key = `${canonicalPathSafe(entry.path)}|${entry.sha256 || ''}`;
    if (candidateKeys.has(key)) continue;
    groupingPool.push(entry);
  }

  const allGroupedDeliverables = groupOutputsWithVersions(groupingPool, {
    maxItems: Math.max(safeLimit, 96),
  });

  // Backfill version info onto allBaseItems for consistent UI badges in "All Files" view
  const groupedByPath = new Map();
  for (const g of allGroupedDeliverables) {
    groupedByPath.set(g.path, g);
  }

  const allDecoratedFiles = allBaseItems
    .map((item) => {
      const grouped = groupedByPath.get(item.path);
      if (!grouped) return item;
      return {
        ...item,
        id: grouped.id || item.id,
        sha256: grouped.sha256 || item.sha256,
        source: grouped.source || item.source,
        isManual: Boolean(grouped.isManual),
        title: grouped.title || item.title,
        provenance: grouped.provenance || item.provenance,
        versionCount: grouped.versionCount || 1,
        previousVersions: grouped.previousVersions || [],
      };
    })
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));

  const totalFound = allDecoratedFiles.length;
  const deliverableCount = allGroupedDeliverables.length;
  const filteredCount = Math.max(0, totalFound - deliverableCount);
  const manualCount = allGroupedDeliverables.filter((d) => d.isManual).length;

  return {
    deliverables: allGroupedDeliverables.slice(0, safeLimit),
    allFiles: includeAllFiles !== false ? allDecoratedFiles.slice(0, safeAllLimit) : [],
    outputsMeta: {
      totalFound,
      deliverableCount,
      filteredCount,
      manualCount,
    },
    truncated: deliverableCount > safeLimit,
    allFilesTruncated: totalFound > safeAllLimit,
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
