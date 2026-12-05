import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeFolderUri } from './native-projects.mjs';
import { resolveDataDir } from './project-store.mjs';
import { classifyDeliverable } from './workspace-docs.mjs';

export const PREVIEWABLE_DOC_EXTS = new Set([
  '.docx',
  '.xlsx',
  '.xls',
  '.csv',
  '.pptx',
  '.pdf',
  '.md',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
]);

export function classifyDocCategory(ext) {
  const lower = String(ext || '').toLowerCase();
  if (lower === '.docx') return 'word';
  if (lower === '.xlsx' || lower === '.xls' || lower === '.csv') return 'sheet';
  if (lower === '.pptx') return 'slides';
  if (lower === '.pdf') return 'pdf';
  if (lower === '.md' || lower === '.markdown') return 'markdown';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(lower)) return 'image';
  return 'other';
}

export function getDefaultAppDataDir() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
}

export function getDefaultSummariesDbPath(options = {}) {
  if (options.summariesDbPath) return resolve(options.summariesDbPath);
  return join(getDefaultAppDataDir(), 'conversation_summaries.db');
}

export function getDefaultBrainDir(options = {}) {
  if (options.brainDir) return resolve(options.brainDir);
  return join(getDefaultAppDataDir(), 'brain');
}

function encodePathSegmentStrict(segment) {
  return encodeURIComponent(segment)
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/'/g, '%27')
    .replace(/!/g, '%21')
    .replace(/\*/g, '%2A');
}

export function buildSidecarLinks(absPath) {
  const normalized = String(absPath || '').replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((segment) => (segment === '' ? '' : encodePathSegmentStrict(segment)))
    .join('/');
  const fileName = basename(normalized) || normalized;
  const sidecarUrl = `sidecar://antigravity-sidecar-studio/studio/?file=${encoded}`;
  const sidecarMarkdownLink = `[在 Sidecar Studio 中打开 ${fileName}](${sidecarUrl})`;
  return {
    sidecarUrl,
    sidecarMarkdownLink,
  };
}

function normalizeSqlTimestamp(val) {
  if (!val) return '';
  if (typeof val === 'number') {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const str = String(val).trim();
  if (!str) return '';
  const isoCandidate = str.includes('T') ? str : str.replace(' ', 'T');
  const parsed = Date.parse(isoCandidate);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return str;
}

function parseWorkspaceUris(raw) {
  if (!raw) return [];
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const paths = [];
  const seen = new Set();
  for (const uri of list) {
    const decoded = decodeFolderUri(uri);
    if (decoded && !seen.has(decoded)) {
      seen.add(decoded);
      paths.push(decoded);
    }
  }
  return paths;
}

export function scanBrainConversationOutputs(convId, options = {}) {
  if (!convId || typeof convId !== 'string') return [];
  if (convId.includes('/') || convId.includes('\\') || convId.includes('..')) return [];
  const brainDir = getDefaultBrainDir(options);
  const convDir = join(brainDir, convId);
  if (!existsSync(convDir)) return [];

  let entries;
  try {
    entries = readdirSync(convDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const outputs = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!PREVIEWABLE_DOC_EXTS.has(ext)) continue;

    const absPath = join(convDir, entry.name);
    let st;
    try {
      st = statSync(absPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    outputs.push({
      path: absPath,
      relativePath: entry.name,
      rootFolder: convDir,
      name: entry.name,
      ext,
      category: classifyDocCategory(ext),
      size: st.size,
      mtimeMs: st.mtimeMs,
      mtimeIso: new Date(st.mtimeMs).toISOString(),
      source: 'brain',
      conversationId: convId,
      ...buildSidecarLinks(absPath),
    });
  }

  outputs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return outputs;
}

const DEFAULT_MAX_TRANSCRIPT_BYTES = 512 * 1024;
const DEFAULT_MAX_CONV_DELIVERABLES = 6;
const TRANSCRIPT_CACHE_MAX = 400;
const transcriptPathCache = new Map();
const TRANSCRIPT_CTX_MAX_BYTES = 16 * 1024;
const TRANSCRIPT_CTX_CACHE_MAX = 500;
const transcriptContextCache = new Map();
const PENDING_LINK_TTL_MS = 5 * 60 * 1000;

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'save_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const PATH_ARG_KEYS = [
  'Path',
  'path',
  'TargetFile',
  'targetFile',
  'filePath',
  'file_path',
  'outputPath',
  'output_path',
  'destPath',
  'destination',
  'filename',
];

const FILE_URI_RE = /file:\/\/(\/[^\s"'`<>()[\]{}|*?,;]+)/gi;
const SIDECAR_URI_RE = /sidecar:\/\/antigravity-sidecar-studio\/studio\/\?file=([^\s"'`<>()[\]{}]+)/gi;
const ABS_PREVIEW_PATH_RE =
  /(?:^|[\s"'`([{:;,=])(\/[^\s"'`<>()[\]{}|*?,;\n\r]+?\.(?:docx|xlsx|xls|csv|pptx|pdf|md|png|jpg|jpeg|webp|gif))(?=$|[\s"'`)\]}:;,.\n\r])/gi;

function hasSystemGeneratedSegment(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .includes('.system_generated');
}

function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed.trim();
    } catch {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

function safeDecodePath(raw) {
  let cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  cleaned = cleaned.split('#')[0].split('?')[0];
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // keep raw if malformed percent-encoding
  }
  return cleaned.trim();
}

function extractPathsFromText(text, targetSet) {
  if (typeof text !== 'string' || !text) return;

  FILE_URI_RE.lastIndex = 0;
  let m;
  while ((m = FILE_URI_RE.exec(text)) !== null) {
    const p = safeDecodePath(m[1]);
    if (p && p.startsWith('/')) targetSet.add(p);
  }

  SIDECAR_URI_RE.lastIndex = 0;
  while ((m = SIDECAR_URI_RE.exec(text)) !== null) {
    const p = safeDecodePath(m[1]);
    if (p && p.startsWith('/')) targetSet.add(p);
  }

  ABS_PREVIEW_PATH_RE.lastIndex = 0;
  while ((m = ABS_PREVIEW_PATH_RE.exec(text)) !== null) {
    const p = String(m[1] || '').trim();
    if (p && p.startsWith('/')) targetSet.add(p);
  }
}

function extractPathsFromToolCall(tc, targetSet) {
  if (!tc || typeof tc !== 'object') return;
  const toolName = String(tc.name || tc.toolName || tc.function?.name || '').toLowerCase().trim();
  if (!WRITE_TOOL_NAMES.has(toolName)) return;

  let args = tc.args ?? tc.arguments ?? tc.input ?? tc.function?.arguments ?? null;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = null;
    }
  }
  if (!args || typeof args !== 'object') return;

  for (const key of PATH_ARG_KEYS) {
    if (args[key] !== undefined) {
      const p = unwrapArgString(String(args[key]));
      if (p) targetSet.add(p);
    }
  }
}

function readTranscriptCandidatePaths(transcriptPath, maxBytes = DEFAULT_MAX_TRANSCRIPT_BYTES) {
  let st;
  try {
    st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return [];
  } catch {
    return [];
  }

  const cacheKey = `${transcriptPath}|${st.size}|${st.mtimeMs}|${maxBytes}`;
  const cached = transcriptPathCache.get(cacheKey);
  if (cached) return cached;

  let rawText = '';
  let fd;
  try {
    if (st.size <= maxBytes) {
      rawText = readFileSync(transcriptPath, 'utf8');
    } else {
      fd = openSync(transcriptPath, 'r');
      const offset = Math.max(0, st.size - maxBytes);
      const buf = Buffer.allocUnsafe(st.size - offset);
      const bytesRead = readSync(fd, buf, 0, buf.length, offset);
      rawText = buf.subarray(0, bytesRead).toString('utf8');
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) {
        rawText = rawText.slice(firstNewline + 1);
      }
    }
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }

  const candidates = new Set();
  const lines = rawText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    // 1. Tool calls
    const toolCalls = Array.isArray(obj.tool_calls)
      ? obj.tool_calls
      : Array.isArray(obj.toolCalls)
        ? obj.toolCalls
        : obj.tool_call && typeof obj.tool_call === 'object'
          ? [obj.tool_call]
          : [];
    for (const tc of toolCalls) {
      extractPathsFromToolCall(tc, candidates);
    }
    if (obj.name || obj.toolName) {
      extractPathsFromToolCall(obj, candidates);
    }

    // 2. Assistant / planner response text
    const typeUpper = String(obj.type || '').toUpperCase();
    const roleLower = String(obj.role || obj.source || '').toLowerCase();
    const isAssistantResponse =
      typeUpper === 'PLANNER_RESPONSE' ||
      typeUpper === 'ASSISTANT_MESSAGE' ||
      roleLower === 'assistant' ||
      roleLower === 'model';

    if (isAssistantResponse) {
      if (typeof obj.content === 'string') extractPathsFromText(obj.content, candidates);
      if (typeof obj.response === 'string') extractPathsFromText(obj.response, candidates);
      if (typeof obj.text === 'string') extractPathsFromText(obj.text, candidates);
      if (typeof obj.message?.content === 'string') {
        extractPathsFromText(obj.message.content, candidates);
      }
      if (Array.isArray(obj.content)) {
        for (const part of obj.content) {
          if (typeof part === 'string') extractPathsFromText(part, candidates);
          else if (typeof part?.text === 'string') extractPathsFromText(part.text, candidates);
        }
      }
    }
  }

  const result = Array.from(candidates);
  if (transcriptPathCache.size >= TRANSCRIPT_CACHE_MAX) {
    const firstKey = transcriptPathCache.keys().next().value;
    if (firstKey !== undefined) transcriptPathCache.delete(firstKey);
  }
  transcriptPathCache.set(cacheKey, result);
  return result;
}

function resolveRealRoots(roots = []) {
  const out = [];
  const seen = new Set();
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    try {
      const real = realpathSync(resolve(root.trim()));
      if (!seen.has(real)) {
        seen.add(real);
        out.push(real);
      }
    } catch {
      // skip non-existent roots
    }
  }
  return out;
}

function findMatchingRoot(realFile, realRoots) {
  let best = null;
  for (const root of realRoots) {
    if (isSameOrSubFolder(realFile, root)) {
      if (!best || root.length > best.length) {
        best = root;
      }
    }
  }
  return best;
}

function normalizeOutputsIndexEntries(outputsIndex) {
  if (Array.isArray(outputsIndex)) return outputsIndex;
  if (outputsIndex && Array.isArray(outputsIndex.entries)) return outputsIndex.entries;
  return [];
}

export function extractConversationDeliverables(convId, options = {}) {
  if (!convId || typeof convId !== 'string') {
    return { deliverables: [], deliverableCount: 0 };
  }
  if (convId.includes('/') || convId.includes('\\') || convId.includes('..') || convId.includes('\0')) {
    return { deliverables: [], deliverableCount: 0 };
  }

  const maxItems =
    Number.isInteger(options.maxItems) && options.maxItems > 0
      ? options.maxItems
      : DEFAULT_MAX_CONV_DELIVERABLES;
  const maxTranscriptBytes =
    Number.isInteger(options.maxTranscriptBytes) && options.maxTranscriptBytes > 0
      ? options.maxTranscriptBytes
      : DEFAULT_MAX_TRANSCRIPT_BYTES;
  const conversationTitle =
    typeof options.conversationTitle === 'string' ? options.conversationTitle : '';

  const brainDir = getDefaultBrainDir(options);
  const convBrainDir = join(brainDir, convId);
  let realConvBrainDir = '';
  try {
    realConvBrainDir = realpathSync(resolve(convBrainDir));
  } catch {
    realConvBrainDir = resolve(convBrainDir);
  }
  const allowedList = Array.isArray(options.allowedRoots) ? [...options.allowedRoots] : [];
  allowedList.push(convBrainDir);
  const realAllowedRoots = resolveRealRoots(allowedList);

  const indexEntries = normalizeOutputsIndexEntries(options.outputsIndex);
  const hiddenPaths = new Set();
  const manualByPath = new Map();
  const convIndexEntries = [];

  for (const entry of indexEntries) {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) continue;
    const canon = canonicalFolderPath(entry.path);
    if (entry.hidden) {
      hiddenPaths.add(canon);
      continue;
    }
    if (entry.source === 'manual') {
      manualByPath.set(canon, entry);
    }
    if (entry.conversationId === convId) {
      convIndexEntries.push({ ...entry, path: canon });
    }
  }

  const collectedMap = new Map();

  function addCandidate(rawPath, meta = {}) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    if (rawPath.includes('\0') || hasSystemGeneratedSegment(rawPath)) return;

    let realFile;
    let st;
    try {
      realFile = realpathSync(resolve(rawPath.trim()));
      if (hasSystemGeneratedSegment(realFile)) return;
      st = statSync(realFile);
      if (!st.isFile()) return;
    } catch {
      return;
    }

    if (hiddenPaths.has(realFile)) return;

    const matchedRoot = findMatchingRoot(realFile, realAllowedRoots);
    if (!matchedRoot) return;

    const name = basename(realFile);
    if (!name || name.startsWith('.') || name.startsWith('~$')) return;
    const ext = extname(name).toLowerCase();
    if (!PREVIEWABLE_DOC_EXTS.has(ext)) return;

    const relPath =
      meta.relPath || relative(matchedRoot, realFile).replace(/\\/g, '/') || name;
    const manualEntry = manualByPath.get(realFile) || null;
    const isManual = Boolean(manualEntry) || meta.source === 'manual';
    const cls = classifyDeliverable({ name, relPath, ext, size: st.size });

    if (!isManual && (cls.isNoise || !cls.isDeliverable)) {
      return;
    }

    const source = isManual ? 'manual' : meta.source === 'declared' ? 'declared' : 'observed';
    const mtimeIso = new Date(st.mtimeMs).toISOString();
    const record = {
      path: realFile,
      relPath,
      relativePath: relPath,
      rootFolder: matchedRoot,
      isBrain: matchedRoot === realConvBrainDir,
      name,
      title: manualEntry?.title || meta.title || null,
      ext,
      category: classifyDocCategory(ext),
      size: st.size,
      mtimeMs: st.mtimeMs,
      mtimeIso,
      modifiedAt: mtimeIso,
      source,
      isManual,
      deliveryState: 'verified',
      conversationId: convId,
      provenance: {
        conversationId: convId,
        conversationTitle: conversationTitle || manualEntry?.conversationTitle || '',
        updatedAt: mtimeIso,
      },
      ...buildSidecarLinks(realFile),
    };

    const existing = collectedMap.get(realFile);
    if (!existing) {
      collectedMap.set(realFile, record);
    } else {
      const rank = { manual: 3, declared: 2, observed: 1 };
      if ((rank[record.source] || 0) > (rank[existing.source] || 0)) {
        collectedMap.set(realFile, { ...existing, ...record });
      }
    }
  }

  // 1. Transcript-extracted local deliverable files (tail-throttled)
  const transcriptPath = join(convBrainDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (existsSync(transcriptPath)) {
    const candidatePaths = readTranscriptCandidatePaths(transcriptPath, maxTranscriptBytes);
    for (const candidate of candidatePaths) {
      addCandidate(candidate, { source: 'declared' });
    }
  }

  // 2. Brain top-level non-noise deliverable files
  const brainFiles = scanBrainConversationOutputs(convId, { brainDir });
  for (const bf of brainFiles) {
    addCandidate(bf.path, { relPath: bf.relativePath, source: 'observed' });
  }

  // 3. outputs-index.json entries associated with this convId
  for (const entry of convIndexEntries) {
    if (existsSync(entry.path)) {
      addCandidate(entry.path, {
        relPath: entry.relPath,
        source: entry.source,
        title: entry.title,
      });
    } else if (entry.source === 'manual') {
      const mtimeIso = entry.mtimeMs ? new Date(entry.mtimeMs).toISOString() : entry.updatedAt || null;
      if (!collectedMap.has(entry.path)) {
        collectedMap.set(entry.path, {
          path: entry.path,
          relPath: entry.relPath || entry.name,
          relativePath: entry.relPath || entry.name,
          rootFolder: dirname(entry.path),
          name: entry.name || basename(entry.path),
          title: entry.title || null,
          ext: entry.ext || extname(entry.path).toLowerCase(),
          category: entry.category || classifyDocCategory(entry.ext),
          size: entry.size || 0,
          mtimeMs: entry.mtimeMs || 0,
          mtimeIso,
          modifiedAt: mtimeIso,
          source: 'manual',
          isManual: true,
          deliveryState: 'missing',
          conversationId: convId,
          provenance: {
            conversationId: convId,
            conversationTitle: conversationTitle || entry.conversationTitle || '',
            updatedAt: entry.updatedAt || mtimeIso || '',
          },
          ...buildSidecarLinks(entry.path),
        });
      }
    }
  }

  const rank = { manual: 3, declared: 2, observed: 1 };
  const allDeliverables = Array.from(collectedMap.values()).sort((a, b) => {
    const srDiff = (rank[b.source] || 0) - (rank[a.source] || 0);
    if (srDiff !== 0) return srDiff;
    return (b.mtimeMs || 0) - (a.mtimeMs || 0);
  });

  return {
    deliverables: allDeliverables.slice(0, maxItems),
    deliverableCount: allDeliverables.length,
  };
}

export function enrichConversationsWithDeliverables(conversations = [], options = {}) {
  const list = Array.isArray(conversations) ? conversations : [];
  const maxItems =
    Number.isInteger(options.maxItems) && options.maxItems > 0
      ? options.maxItems
      : DEFAULT_MAX_CONV_DELIVERABLES;
  const maxConversationsToScan =
    Number.isInteger(options.maxConversationsToScan) && options.maxConversationsToScan > 0
      ? options.maxConversationsToScan
      : 40;
  const hasExplicitAllowedRoots = Array.isArray(options.allowedRoots);

  return list.map((conv, idx) => {
    if (!conv || !conv.id) return conv;
    if (idx < maxConversationsToScan) {
      const allowedRoots = hasExplicitAllowedRoots
        ? options.allowedRoots
        : Array.isArray(conv.workspacePaths)
          ? conv.workspacePaths
          : [];
      const extracted = extractConversationDeliverables(conv.id, {
        brainDir: options.brainDir,
        allowedRoots,
        outputsIndex: options.outputsIndex,
        conversationTitle: conv.title || '',
        maxItems,
        maxTranscriptBytes: options.maxTranscriptBytes,
      });
      return {
        ...conv,
        deliverables: extracted.deliverables,
        deliverableCount: extracted.deliverableCount,
      };
    }

    const filteredOutputs = (conv.outputs || [])
      .filter((o) => {
        const cls = classifyDeliverable({
          name: o.name,
          relPath: o.relativePath || o.relPath || o.name,
          ext: o.ext,
          size: o.size,
        });
        return !cls.isNoise && cls.isDeliverable;
      })
      .slice(0, maxItems);
    return {
      ...conv,
      deliverables: Array.isArray(conv.deliverables) ? conv.deliverables.slice(0, maxItems) : filteredOutputs,
      deliverableCount:
        typeof conv.deliverableCount === 'number' ? conv.deliverableCount : filteredOutputs.length,
    };
  });
}

export function loadConversationsByProject(options = {}) {
  const dbPath = getDefaultSummariesDbPath(options);
  const byProject = new Map();
  const all = [];

  if (!existsSync(dbPath)) {
    return {
      byProject,
      all,
      totalCount: 0,
      dbAvailable: false,
      dbError: null,
    };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const colsInfo = db.prepare('PRAGMA table_info(conversation_summaries)').all();
    const availableCols = new Set(colsInfo.map((c) => c.name));
    if (availableCols.size === 0) {
      return {
        byProject,
        all,
        totalCount: 0,
        dbAvailable: true,
        dbError: 'Table conversation_summaries not found',
      };
    }

    const desiredCols = [
      'conversation_id',
      'title',
      'preview',
      'step_count',
      'last_modified_time',
      'workspace_uris',
      'status',
      'source',
      'project_id',
      'agent_name',
      'parent_conversation_id',
      'not_fully_idle',
      'killed',
      'last_user_input_time',
      'group_id',
    ].filter((c) => availableCols.has(c));

    const whereParts = [];
    if (availableCols.has('parent_conversation_id')) {
      whereParts.push("(parent_conversation_id = '' OR parent_conversation_id IS NULL)");
    }
    if (availableCols.has('killed')) {
      whereParts.push('(killed = 0 OR killed IS NULL)');
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const orderClause = availableCols.has('last_modified_time')
      ? 'ORDER BY last_modified_time DESC'
      : '';

    const sql = `SELECT ${desiredCols.join(', ')} FROM conversation_summaries ${whereClause} ${orderClause}`;
    const rows = db.prepare(sql).all();

    for (const row of rows) {
      const id = String(row.conversation_id || '').trim();
      if (!id) continue;
      const projectId = String(row.project_id || '').trim() || '__standalone__';
      const title = String(row.title || row.preview || '(无标题对话)').trim() || '(无标题对话)';
      const preview = String(row.preview || '').trim();
      const lastModifiedTime = normalizeSqlTimestamp(row.last_modified_time);
      const lastUserInputTime = normalizeSqlTimestamp(row.last_user_input_time);
      const workspacePaths = parseWorkspaceUris(row.workspace_uris);
      const inferredWorkspacePaths =
        (projectId === 'outside-of-project' || projectId === '__standalone__') &&
        workspacePaths.length === 0
          ? readTranscriptProjectContext(id, options).folderPaths
          : [];
      const outputs = scanBrainConversationOutputs(id, options);
      let deliverables;
      let deliverableCount;
      if (options.includeTranscriptDeliverables) {
        const extracted = extractConversationDeliverables(id, {
          brainDir: options.brainDir,
          allowedRoots: workspacePaths,
          outputsIndex: options.outputsIndex,
          conversationTitle: title.slice(0, 160),
        });
        deliverables = extracted.deliverables;
        deliverableCount = extracted.deliverableCount;
      } else {
        const matchedDeliverables = outputs
          .filter((o) => {
            const cls = classifyDeliverable({
              name: o.name,
              relPath: o.relativePath || o.name,
              ext: o.ext,
              size: o.size,
            });
            return !cls.isNoise && cls.isDeliverable;
          })
          .map((o) => ({
            ...o,
            relPath: o.relativePath || o.name,
            modifiedAt: o.mtimeIso,
            source: 'observed',
            isManual: false,
            deliveryState: 'verified',
            provenance: {
              conversationId: id,
              conversationTitle: title.slice(0, 160),
              updatedAt: o.mtimeIso || lastModifiedTime,
            },
          }));
        deliverableCount = matchedDeliverables.length;
        deliverables = matchedDeliverables.slice(0, DEFAULT_MAX_CONV_DELIVERABLES);
      }

      const item = {
        id,
        projectId,
        title: title.slice(0, 160),
        preview: preview.slice(0, 240),
        stepCount: Number(row.step_count || 0),
        lastModifiedTime,
        lastUserInputTime,
        status: String(row.status || ''),
        source: String(row.source || ''),
        agentName: String(row.agent_name || ''),
        groupId: String(row.group_id || ''),
        notFullyIdle: Boolean(row.not_fully_idle),
        workspacePaths,
        inferredWorkspacePaths,
        outputs,
        outputCount: outputs.length,
        deliverables,
        deliverableCount,
      };

      all.push(item);
      if (!byProject.has(projectId)) {
        byProject.set(projectId, []);
      }
      byProject.get(projectId).push(item);
    }

    return {
      byProject,
      all,
      totalCount: all.length,
      dbAvailable: true,
      dbError: null,
    };
  } catch (err) {
    return {
      byProject,
      all,
      totalCount: 0,
      dbAvailable: false,
      dbError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function canonicalFolderPath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const abs = resolve(p.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrSubFolder(candidatePath, parentPath) {
  if (!candidatePath || !parentPath) return false;
  if (candidatePath === parentPath) return true;
  const prefix = parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`;
  return candidatePath.startsWith(prefix);
}

function extractUserMessageText(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.message?.content === 'string') return obj.message.content;
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function parseProjectContextFromText(text) {
  if (typeof text !== 'string' || !text) {
    return { folderPaths: [], projectName: '' };
  }
  const folderPaths = [];
  const seen = new Set();
  const addPath = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean.startsWith('/')) return;
    const resolved = resolve(clean);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      folderPaths.push(resolved);
    }
  };

  let projectName = '';
  const ctxIdx = text.indexOf('[项目上下文]');
  if (ctxIdx >= 0) {
    const block = text.slice(ctxIdx);
    const lines = block.split(/\r?\n/);
    let inFolders = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (line.startsWith('</USER_REQUEST>')) break;
      if (i > 0 && line === '') {
        if (inFolders) break;
        continue;
      }
      if (!projectName && line.startsWith('项目名称：')) {
        projectName = line.slice('项目名称：'.length).trim();
        continue;
      }
      if (line === '课题目录：') {
        inFolders = true;
        continue;
      }
      if (inFolders) {
        if (line.startsWith('- /')) {
          addPath(line.slice(2));
        } else if (line.startsWith('- ')) {
          // non-absolute entry
        } else {
          inFolders = false;
        }
      }
    }
  }

  const prefixRe = /\[(?:科研课题|自定义科研项目)：([^\]\r\n]*?)（本地目录：(\/[^\]\r\n]+)）\]/g;
  let m;
  while ((m = prefixRe.exec(text)) !== null) {
    if (!projectName && m[1]) {
      projectName = m[1].trim();
    }
    if (m[2]) {
      addPath(m[2]);
    }
  }

  return { folderPaths, projectName };
}

export function readTranscriptProjectContext(convId, options = {}) {
  const empty = { folderPaths: [], projectName: '' };
  if (!convId || typeof convId !== 'string') return empty;
  if (convId.includes('/') || convId.includes('\\') || convId.includes('..') || convId.includes('\0')) {
    return empty;
  }

  const brainDir = getDefaultBrainDir(options);
  const transcriptPath = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  let st;
  try {
    st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return empty;
  } catch {
    return empty;
  }

  const cacheKey = `${transcriptPath}|${st.size}|${st.mtimeMs}`;
  const cached = transcriptContextCache.get(cacheKey);
  if (cached) return cached;

  let headText = '';
  let fd;
  try {
    const readLen = Math.min(st.size, TRANSCRIPT_CTX_MAX_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    fd = openSync(transcriptPath, 'r');
    const bytesRead = readSync(fd, buf, 0, readLen, 0);
    headText = buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }

  let parsedResult = empty;
  const lines = headText.split(/\r?\n/);
  const limit = Math.min(lines.length, 3);
  for (let i = 0; i < limit; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const typeUpper = String(obj.type || '').toUpperCase();
    const roleLower = String(obj.role || '').toLowerCase();
    if (
      i === 0 ||
      typeUpper === 'USER_INPUT' ||
      roleLower === 'user'
    ) {
      const contentText = extractUserMessageText(obj);
      const ctx = parseProjectContextFromText(contentText);
      if (ctx.folderPaths.length > 0 || ctx.projectName) {
        parsedResult = ctx;
        break;
      }
    }
  }

  if (transcriptContextCache.size >= TRANSCRIPT_CTX_CACHE_MAX) {
    const firstKey = transcriptContextCache.keys().next().value;
    if (firstKey !== undefined) transcriptContextCache.delete(firstKey);
  }
  transcriptContextCache.set(cacheKey, parsedResult);
  return parsedResult;
}

export function getConversationsForProject(project, convData, options = {}) {
  if (!project || !convData) return [];

  const seen = new Set();
  const matched = [];
  const projectIds = [project.id];
  if (Array.isArray(project.linkedNativeProjectIds)) {
    for (const linkedId of project.linkedNativeProjectIds) {
      if (typeof linkedId === 'string' && linkedId.trim() && !projectIds.includes(linkedId.trim())) {
        projectIds.push(linkedId.trim());
      }
    }
  }

  for (const pid of projectIds) {
    const list = convData.byProject.get(pid) || [];
    for (const conv of list) {
      if (!conv?.id || seen.has(conv.id)) continue;
      seen.add(conv.id);
      matched.push(conv);
    }
  }

  const conversationLinks =
    options?.conversationLinks && typeof options.conversationLinks === 'object'
      ? options.conversationLinks
      : {};
  const allById = new Map();
  for (const conv of convData.all || []) {
    if (conv?.id) allById.set(conv.id, conv);
  }

  const nowMs = Date.now();
  for (const [convId, link] of Object.entries(conversationLinks)) {
    if (!convId || !link) continue;
    const linkedProjId = typeof link === 'string' ? link : link.projectId;
    if (linkedProjId !== project.id) continue;
    if (seen.has(convId)) continue;

    const existingConv = allById.get(convId);
    if (existingConv) {
      seen.add(convId);
      matched.push(existingConv);
      continue;
    }

    const createdAt = typeof link === 'object' && link.createdAt ? String(link.createdAt) : '';
    const createdMs = createdAt ? Date.parse(createdAt) : NaN;
    if (Number.isFinite(createdMs) && nowMs - createdMs <= PENDING_LINK_TTL_MS && nowMs - createdMs >= -60_000) {
      const isSeed = typeof link === 'object' && Boolean(link.isSeed);
      const title =
        (typeof link === 'object' && link.title ? String(link.title).trim() : '') ||
        (isSeed ? '课题会话' : '新对话（运行中）');
      seen.add(convId);
      matched.push({
        id: convId,
        projectId: project.id,
        title: title.slice(0, 160),
        preview: '',
        stepCount: 0,
        lastModifiedTime: createdAt,
        lastUserInputTime: createdAt,
        status: isSeed ? 'CASCADE_RUN_STATUS_IDLE' : 'CASCADE_RUN_STATUS_RUNNING',
        source: '',
        agentName: '',
        groupId: '',
        notFullyIdle: !isSeed,
        workspacePaths: [],
        inferredWorkspacePaths: [],
        outputs: [],
        outputCount: 0,
        deliverables: [],
        deliverableCount: 0,
      });
    }
  }

  const folderPaths = [];
  const seenFolders = new Set();
  for (const f of project.folders || []) {
    const canon = canonicalFolderPath(f?.path);
    if (canon && !seenFolders.has(canon)) {
      seenFolders.add(canon);
      folderPaths.push(canon);
    }
  }

  if (folderPaths.length > 0) {
    const matchWorkspacePaths = !(project.source === 'native' && projectIds.length === 1);
    const allowParentMatch = project.source !== 'research_dir';
    for (const conv of convData.all || []) {
      if (!conv?.id || seen.has(conv.id)) continue;

      let isMatch = false;
      if (matchWorkspacePaths && Array.isArray(conv.workspacePaths) && conv.workspacePaths.length > 0) {
        isMatch = conv.workspacePaths.some((wp) => {
          const wpCanon = canonicalFolderPath(wp);
          if (!wpCanon) return false;
          return folderPaths.some(
            (fpCanon) =>
              isSameOrSubFolder(wpCanon, fpCanon) ||
              (allowParentMatch && isSameOrSubFolder(fpCanon, wpCanon))
          );
        });
      }

      if (!isMatch && Array.isArray(conv.inferredWorkspacePaths) && conv.inferredWorkspacePaths.length > 0) {
        isMatch = conv.inferredWorkspacePaths.some((ip) => {
          const ipCanon = canonicalFolderPath(ip);
          if (!ipCanon) return false;
          return folderPaths.some((fpCanon) => ipCanon === fpCanon);
        });
      }

      if (isMatch) {
        seen.add(conv.id);
        matched.push(conv);
      }
    }
  }

  matched.sort((a, b) => (b.lastModifiedTime || '').localeCompare(a.lastModifiedTime || ''));
  if (options?.enrichDeliverables) {
    return enrichConversationsWithDeliverables(matched, {
      brainDir: options.brainDir,
      allowedRoots: options.allowedRoots || folderPaths,
      outputsIndex: options.outputsIndex,
      maxItems: options.maxItems,
      maxConversationsToScan: options.maxConversationsToScan,
    });
  }
  return matched;
}

function readBridgeFile(options = {}) {
  const dataDir = resolveDataDir(options);
  const bridgePath = join(dataDir, 'bridge.json');
  if (!existsSync(bridgePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(bridgePath, 'utf8'));
    if (
      !parsed ||
      typeof parsed.port !== 'number' ||
      parsed.port <= 0 ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.token !== 'string' ||
      !parsed.token
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sanitizeSecrets(message, secrets = []) {
  let text = String(message || '');
  for (const s of secrets) {
    if (s && typeof s === 'string' && s.length >= 6) {
      text = text.split(s).join('[REDACTED]');
    }
  }
  return text;
}

export async function getBridgeStatus(options = {}) {
  const info = readBridgeFile(options);
  if (!info) {
    const directReady = Boolean(
      process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN
    );
    return {
      available: directReady,
      ready: directReady,
      via: directReady ? 'direct' : 'none',
      pid: null,
      port: null,
      startedAt: null,
      reason: directReady ? null : '桥接服务尚未启动（未检测到 bridge.json）',
    };
  }

  if (!isPidAlive(info.pid)) {
    return {
      available: false,
      ready: false,
      via: 'none',
      pid: info.pid,
      port: info.port,
      startedAt: info.startedAt || null,
      reason: '桥接服务进程已退出（stale bridge.json）',
    };
  }

  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${info.token}`,
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return {
        available: false,
        ready: false,
        via: 'bridge',
        pid: info.pid,
        port: info.port,
        startedAt: info.startedAt || null,
        reason: `桥接健康检查失败（HTTP ${res.status}）`,
      };
    }
    const data = await res.json();
    return {
      available: Boolean(data?.ok),
      ready: Boolean(data?.ready),
      via: 'bridge',
      pid: info.pid,
      port: info.port,
      startedAt: data?.startedAt || info.startedAt || null,
      reason: data?.ready
        ? null
        : '桥接进程运行中，但未注入 Antigravity Language Server 凭证',
    };
  } catch (err) {
    return {
      available: false,
      ready: false,
      via: 'bridge',
      pid: info.pid,
      port: info.port,
      startedAt: info.startedAt || null,
      reason: sanitizeSecrets(
        err instanceof Error ? err.message : String(err),
        [info.token, process.env.ANTIGRAVITY_CSRF_TOKEN]
      ),
    };
  }
}

export async function createConversationViaBridge(payload = {}, options = {}) {
  const info = readBridgeFile(options);
  if (info && isPidAlive(info.pid)) {
    try {
      const res = await fetch(`http://127.0.0.1:${info.port}/conversation/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${info.token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { error: text.slice(0, 300) };
      }
      if (!res.ok || !parsed?.ok) {
        return {
          ok: false,
          status: res.status,
          via: 'bridge',
          conversation: null,
          error: sanitizeSecrets(
            parsed?.error || `桥接返回错误（HTTP ${res.status}）`,
            [info.token, process.env.ANTIGRAVITY_CSRF_TOKEN]
          ),
        };
      }
      return {
        ok: true,
        status: res.status,
        via: 'bridge',
        conversation: parsed.conversation || null,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        via: 'bridge',
        conversation: null,
        error: sanitizeSecrets(err instanceof Error ? err.message : String(err), [
          info.token,
          process.env.ANTIGRAVITY_CSRF_TOKEN,
        ]),
      };
    }
  }

  // Optional direct fallback only if MCP server itself has LS env injected
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (lsAddress && csrfToken && !options.bridgeOnly) {
    const body = {};
    if (payload.projectId) body.projectId = payload.projectId;
    if (payload.title) body.title = payload.title;
    if (payload.model) body.model = payload.model;
    if (Array.isArray(payload.tags) && payload.tags.length > 0) body.tags = payload.tags;
    if (typeof payload.prompt === 'string' && payload.prompt.trim()) {
      body.prompt = [{ text: payload.prompt.trim() }];
    } else if (Array.isArray(payload.prompt) && payload.prompt.length > 0) {
      body.prompt = payload.prompt;
    }

    try {
      const res = await fetch(
        `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        }
      );
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { error: text.slice(0, 300) };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          via: 'direct',
          conversation: null,
          error: sanitizeSecrets(parsed?.message || parsed?.error || `HTTP ${res.status}`, [
            csrfToken,
          ]),
        };
      }
      const conv = parsed?.conversation || null;
      return {
        ok: true,
        status: res.status,
        via: 'direct',
        conversation: conv
          ? {
              id: conv.id || '',
              projectId: conv.metadata?.projectId || body.projectId || '',
              title: conv.annotations?.title || conv.state?.summary || body.title || '(新对话)',
              runState: conv.state?.runState || '',
              createTime: conv.metadata?.createTime || new Date().toISOString(),
            }
          : null,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        via: 'direct',
        conversation: null,
        error: sanitizeSecrets(err instanceof Error ? err.message : String(err), [csrfToken]),
      };
    }
  }

  return {
    ok: false,
    status: 503,
    via: 'none',
    conversation: null,
    error: '科研项目对话桥接服务未就绪，请确认插件 Sidecar「科研项目对话桥接」已运行。',
  };
}
