import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { getDefaultBrainDir } from './conversations.mjs';
import { sanitizeProjectId } from './outputs-index.mjs';
import { atomicWriteJson, resolveDataDir } from './project-store.mjs';

const MAX_CONVERSATIONS_TO_SCAN = 8;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 1024 * 1024;
const SUMMARY_MAX_TRANSCRIPT_BYTES = 256 * 1024;
const MAX_STEPS = 100;
const TRANSCRIPT_STEPS_CACHE_MAX = 400;

const VALID_RAW_STATUSES = new Set(['done', 'in_progress', 'pending', 'skipped', 'failed']);
const VALID_NORMALIZED_STATUSES = new Set(['done', 'in_progress', 'pending']);

const transcriptStepsCache = new Map();

export const PROGRESS_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'research_paper',
    name: '科研论文',
    label: '科研论文 7步',
    steps: Object.freeze([
      '文献调研与选题口径',
      '数据清洗与基线 Table 1',
      '主分析与敏感性验证',
      '图表制作与统计质检',
      '论文初稿撰写',
      '内审修订与学术润色',
      '投稿材料与参考文献核验',
    ]),
  }),
  Object.freeze({
    id: 'grant_proposal',
    name: '基金/申报书',
    label: '基金申报 7步',
    steps: Object.freeze([
      '梳理申报指南与评分口径',
      '凝练立项依据与科学假设',
      '研究方案与技术路线设计',
      '前期基础与可行性论证',
      '撰写申报书正文与创新点',
      '附件图表与经费预算汇总',
      '格式排版与终稿核验',
    ]),
  }),
  Object.freeze({
    id: 'data_analysis',
    name: '数据分析',
    label: '数据分析 5步',
    steps: Object.freeze([
      '明确研究设计与变量口径',
      '队列纳入排除与缺失处理',
      '主效应模型与亚组分析',
      '敏感性检验与图表输出',
      '统计结果报告与复核',
    ]),
  }),
]);

function cloneTemplates() {
  return PROGRESS_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    name: tpl.name,
    label: tpl.label,
    steps: [...tpl.steps],
  }));
}

function normalizeStepStatus(rawStatus) {
  if (typeof rawStatus !== 'string') return null;
  const clean = rawStatus.trim().toLowerCase();
  if (!VALID_RAW_STATUSES.has(clean)) return null;
  if (clean === 'done' || clean === 'skipped') return 'done';
  if (clean === 'in_progress') return 'in_progress';
  return 'pending';
}

function makeDeterministicStepId(index, title, usedIds) {
  const digest = createHash('sha1')
    .update(`${index}|${title}`)
    .digest('hex')
    .slice(0, 10);
  let candidate = `step-${digest}`;
  let suffix = 1;
  while (usedIds.has(candidate)) {
    candidate = `step-${digest}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function makeRandomStepId(usedIds) {
  let candidate = `step-${randomBytes(5).toString('hex')}`;
  while (usedIds.has(candidate)) {
    candidate = `step-${randomBytes(5).toString('hex')}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function normalizeStepsList(rawSteps, { strictStatus = true } = {}) {
  if (!Array.isArray(rawSteps)) return [];
  const usedIds = new Set();
  const out = [];

  for (let i = 0; i < rawSteps.length && out.length < MAX_STEPS; i += 1) {
    const item = rawSteps[i];
    if (!item || typeof item !== 'object') continue;
    const rawTitle = typeof item.title === 'string' ? item.title.trim().replace(/\r?\n+/g, ' ') : '';
    const title = rawTitle.slice(0, 200);
    if (!title) continue;

    const normalizedStatus = normalizeStepStatus(item.status);
    if (!normalizedStatus) {
      if (strictStatus) continue;
    }
    const status = normalizedStatus || 'pending';

    let id = typeof item.id === 'string' ? item.id.trim().slice(0, 80) : '';
    if (!id || usedIds.has(id)) {
      id = makeDeterministicStepId(out.length, title, usedIds);
    } else {
      usedIds.add(id);
    }

    out.push({ id, title, status });
  }

  return out;
}

function isPathInsideRoot(rootPath, targetPath) {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  return targetPath === rootPath || targetPath.startsWith(prefix);
}

function isWorkspaceProgressWritable(primaryFolder) {
  if (!primaryFolder || typeof primaryFolder !== 'string' || !primaryFolder.trim()) {
    return null;
  }
  if (!existsSync(primaryFolder)) {
    return null;
  }
  try {
    const realRoot = realpathSync(resolve(primaryFolder));
    if (!statSync(realRoot).isDirectory()) {
      return null;
    }

    const agentsDir = join(realRoot, '.agents');
    const filePath = join(agentsDir, 'research-progress.json');

    if (existsSync(agentsDir)) {
      const lst = lstatSync(agentsDir);
      const realAgents = realpathSync(agentsDir);
      if (!isPathInsideRoot(realRoot, realAgents) || !statSync(realAgents).isDirectory()) {
        return null;
      }
      if (lst.isSymbolicLink() && !isPathInsideRoot(realRoot, realAgents)) {
        return null;
      }
      accessSync(realAgents, fsConstants.W_OK);

      if (existsSync(filePath)) {
        const realFile = realpathSync(filePath);
        if (!isPathInsideRoot(realRoot, realFile) || !statSync(realFile).isFile()) {
          return null;
        }
        accessSync(realFile, fsConstants.W_OK);
      }
    } else {
      accessSync(realRoot, fsConstants.W_OK);
    }

    return {
      filePath,
      location: 'workspace',
      rootDir: realRoot,
    };
  } catch {
    return null;
  }
}

export function resolveProgressLocation({ primaryFolder, dataDir, projectId } = {}) {
  const ws = isWorkspaceProgressWritable(primaryFolder);
  if (ws) {
    return ws;
  }
  const resolvedDataDir = resolveDataDir(
    typeof dataDir === 'string' && dataDir.trim() ? { dataDir: dataDir.trim() } : {}
  );
  const safeId = sanitizeProjectId(projectId);
  return {
    filePath: join(resolvedDataDir, 'projects', safeId, 'progress.json'),
    location: 'plugin_data',
    rootDir: resolvedDataDir,
  };
}

function readPersistedProgressFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return {
      exists: false,
      cleared: false,
      updatedAt: null,
      steps: [],
    };
  }
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { exists: true, cleared: false, updatedAt: null, steps: [] };
    }
    const steps = normalizeStepsList(parsed.steps, { strictStatus: true });
    return {
      exists: true,
      cleared: Boolean(parsed.cleared) && steps.length === 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      steps,
    };
  } catch {
    return {
      exists: false,
      cleared: false,
      updatedAt: null,
      steps: [],
    };
  }
}

function parseStepsArg(rawSteps) {
  let current = rawSteps;
  for (let depth = 0; depth < 2 && typeof current === 'string'; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed) return null;
    try {
      current = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(current)) return null;
  const steps = normalizeStepsList(current, { strictStatus: true });
  return steps.length > 0 ? steps : null;
}

function extractStepsFromToolCall(tc) {
  if (!tc || typeof tc !== 'object') return null;
  const toolName = String(tc.name || tc.toolName || tc.function?.name || '').trim();
  if (toolName !== 'update_steps') return null;

  let args = tc.args ?? tc.arguments ?? tc.input ?? tc.function?.arguments ?? null;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== 'object') return null;
  return parseStepsArg(args.steps);
}

function readLatestStepsFromTranscript(transcriptPath, maxBytes = DEFAULT_MAX_TRANSCRIPT_BYTES) {
  let st;
  try {
    st = statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return null;
  } catch {
    return null;
  }

  const cacheKey = `${transcriptPath}|${st.size}|${st.mtimeMs}|${maxBytes}`;
  if (transcriptStepsCache.has(cacheKey)) {
    return transcriptStepsCache.get(cacheKey);
  }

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
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }

  let found = null;
  if (rawText.includes('update_steps')) {
    const lines = rawText.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes('update_steps')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;

      const toolCalls = Array.isArray(obj.tool_calls)
        ? obj.tool_calls
        : Array.isArray(obj.toolCalls)
          ? obj.toolCalls
          : obj.tool_call && typeof obj.tool_call === 'object'
            ? [obj.tool_call]
            : [];

      let steps = null;
      for (let j = toolCalls.length - 1; j >= 0; j -= 1) {
        steps = extractStepsFromToolCall(toolCalls[j]);
        if (steps) break;
      }
      if (!steps && (obj.name === 'update_steps' || obj.toolName === 'update_steps')) {
        steps = extractStepsFromToolCall(obj);
      }

      if (steps && steps.length > 0) {
        const recordTime =
          (typeof obj.timestamp === 'string' && obj.timestamp) ||
          (typeof obj.createdAt === 'string' && obj.createdAt) ||
          (typeof obj.time === 'string' && obj.time) ||
          new Date(st.mtimeMs).toISOString();
        found = {
          steps,
          updatedAt: recordTime,
        };
        break;
      }
    }
  }

  if (transcriptStepsCache.size >= TRANSCRIPT_STEPS_CACHE_MAX) {
    const oldestKey = transcriptStepsCache.keys().next().value;
    if (oldestKey !== undefined) {
      transcriptStepsCache.delete(oldestKey);
    }
  }
  transcriptStepsCache.set(cacheKey, found);
  return found;
}

function cloneSyncedConversation(synced) {
  if (!synced) return null;
  return {
    conversationId: synced.conversationId,
    conversationTitle: synced.conversationTitle,
    updatedAt: synced.updatedAt,
    steps: synced.steps.map((s) => ({ ...s })),
  };
}

export function extractLatestConversationSteps(
  conversations = [],
  {
    brainDir,
    maxConversations = MAX_CONVERSATIONS_TO_SCAN,
    maxTranscriptBytes = DEFAULT_MAX_TRANSCRIPT_BYTES,
  } = {}
) {
  if (!Array.isArray(conversations) || conversations.length === 0) {
    return null;
  }

  const resolvedBrainDir = getDefaultBrainDir(brainDir ? { brainDir } : {});
  const limit = Math.max(1, Math.min(Number(maxConversations) || MAX_CONVERSATIONS_TO_SCAN, MAX_CONVERSATIONS_TO_SCAN));

  let checked = 0;
  for (const conv of conversations) {
    if (checked >= limit) break;
    const convId = typeof conv?.id === 'string' ? conv.id.trim() : '';
    if (!convId || convId.includes('/') || convId.includes('\\') || convId.includes('..')) {
      continue;
    }
    checked += 1;

    const transcriptPath = join(resolvedBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    const extracted = readLatestStepsFromTranscript(transcriptPath, maxTranscriptBytes);
    if (extracted && extracted.steps.length > 0) {
      return {
        conversationId: convId,
        conversationTitle: typeof conv?.title === 'string' ? conv.title : '',
        updatedAt:
          extracted.updatedAt ||
          (typeof conv?.lastModifiedTime === 'string' && conv.lastModifiedTime) ||
          (typeof conv?.updatedAt === 'string' && conv.updatedAt) ||
          '',
        steps: extracted.steps.map((s) => ({ ...s })),
      };
    }
  }

  return null;
}

export function computeProgressStats(steps = []) {
  const list = Array.isArray(steps) ? steps : [];
  const total = list.length;
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let firstInProgress = '';
  let firstPending = '';

  for (const step of list) {
    const status = step?.status;
    const title = typeof step?.title === 'string' ? step.title : '';
    if (status === 'done') {
      done += 1;
    } else if (status === 'in_progress') {
      inProgress += 1;
      if (!firstInProgress && title) firstInProgress = title;
    } else {
      pending += 1;
      if (!firstPending && title) firstPending = title;
    }
  }

  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  const currentStepTitle = firstInProgress || firstPending || '';

  return {
    total,
    done,
    inProgress,
    pending,
    percent,
    currentStepTitle,
  };
}

export function readProjectProgress({
  primaryFolder,
  dataDir,
  projectId,
  conversations = [],
  brainDir,
} = {}) {
  const { filePath } = resolveProgressLocation({ primaryFolder, dataDir, projectId });
  const persisted = readPersistedProgressFile(filePath);
  const syncedConversation = extractLatestConversationSteps(conversations, { brainDir });
  const templates = cloneTemplates();

  if (persisted.exists && persisted.steps.length > 0) {
    const steps = persisted.steps.map((s) => ({ ...s }));
    return {
      source: 'manual',
      filePath,
      steps,
      stats: computeProgressStats(steps),
      syncedConversation: cloneSyncedConversation(syncedConversation),
      templates,
    };
  }

  if (persisted.cleared) {
    return {
      source: 'empty',
      filePath,
      steps: [],
      stats: computeProgressStats([]),
      syncedConversation: cloneSyncedConversation(syncedConversation),
      templates,
    };
  }

  if (syncedConversation && syncedConversation.steps.length > 0) {
    const steps = syncedConversation.steps.map((s) => ({ ...s }));
    return {
      source: 'conversation',
      filePath,
      steps,
      stats: computeProgressStats(steps),
      syncedConversation: cloneSyncedConversation(syncedConversation),
      templates,
    };
  }

  return {
    source: 'empty',
    filePath,
    steps: [],
    stats: computeProgressStats([]),
    syncedConversation: null,
    templates,
  };
}

export function readProjectProgressSummary({
  primaryFolder,
  dataDir,
  projectId,
  conversations = [],
  brainDir,
} = {}) {
  const { filePath } = resolveProgressLocation({ primaryFolder, dataDir, projectId });
  const persisted = readPersistedProgressFile(filePath);

  if (persisted.exists && persisted.steps.length > 0) {
    return computeProgressStats(persisted.steps);
  }
  if (persisted.cleared) {
    return computeProgressStats([]);
  }

  if (Array.isArray(conversations) && conversations.length > 0) {
    const latest = extractLatestConversationSteps(conversations.slice(0, 1), {
      brainDir,
      maxConversations: 1,
      maxTranscriptBytes: SUMMARY_MAX_TRANSCRIPT_BYTES,
    });
    if (latest && latest.steps.length > 0) {
      return computeProgressStats(latest.steps);
    }
  }

  return computeProgressStats([]);
}

function writePersistedProgress(filePath, { projectId, steps, cleared = false, syncedFromConversationId = null }) {
  const payload = {
    version: 1,
    projectId: String(projectId || ''),
    updatedAt: new Date().toISOString(),
    cleared: Boolean(cleared) && steps.length === 0,
    ...(syncedFromConversationId ? { syncedFromConversationId } : {}),
    steps: steps.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
    })),
  };
  atomicWriteJson(filePath, payload);
}

function toggleStepStatus(status) {
  if (status === 'pending') return 'in_progress';
  if (status === 'in_progress') return 'done';
  return 'pending';
}

export function updateProjectProgress(
  { primaryFolder, dataDir, projectId, conversations = [], brainDir } = {},
  params = {}
) {
  const action = typeof params?.action === 'string' ? params.action.trim() : '';
  const ctx = { primaryFolder, dataDir, projectId, conversations, brainDir };

  if (action === 'get') {
    return readProjectProgress(ctx);
  }

  const { filePath } = resolveProgressLocation({ primaryFolder, dataDir, projectId });

  if (action === 'apply_template') {
    const templateId = typeof params.templateId === 'string' ? params.templateId.trim() : '';
    const tpl = PROGRESS_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) {
      throw new Error(`未找到进度模板：${templateId || '(空)'}`);
    }
    const usedIds = new Set();
    const steps = tpl.steps.map((title, idx) => ({
      id: makeDeterministicStepId(idx, title, usedIds),
      title,
      status: 'pending',
    }));
    writePersistedProgress(filePath, { projectId, steps, cleared: false });
    return readProjectProgress(ctx);
  }

  if (action === 'sync_from_conversation') {
    const synced = extractLatestConversationSteps(conversations, { brainDir });
    if (!synced || synced.steps.length === 0) {
      throw new Error('当前项目近期对话中未找到可同步的步骤进度（update_steps）。');
    }
    writePersistedProgress(filePath, {
      projectId,
      steps: synced.steps,
      cleared: false,
      syncedFromConversationId: synced.conversationId,
    });
    return readProjectProgress(ctx);
  }

  if (action === 'clear') {
    writePersistedProgress(filePath, { projectId, steps: [], cleared: true });
    return readProjectProgress(ctx);
  }

  // Materialize current view (including seamless takeover from source === 'conversation') before mutating
  const current = readProjectProgress(ctx);
  const steps = current.steps.map((s) => ({ ...s }));
  const usedIds = new Set(steps.map((s) => s.id));

  if (action === 'add') {
    const title = typeof params.title === 'string' ? params.title.trim().replace(/\r?\n+/g, ' ').slice(0, 200) : '';
    if (!title) {
      throw new Error('步骤标题不能为空。');
    }
    let status = 'pending';
    if (params.status !== undefined && params.status !== null && String(params.status).trim() !== '') {
      const normalized = normalizeStepStatus(String(params.status));
      if (!normalized) {
        throw new Error(`无效的步骤状态：${params.status}`);
      }
      status = normalized;
    }
    if (steps.length >= MAX_STEPS) {
      throw new Error(`单项目进度步骤数量已达上限（${MAX_STEPS}）。`);
    }
    steps.push({
      id: makeRandomStepId(usedIds),
      title,
      status,
    });
    writePersistedProgress(filePath, { projectId, steps, cleared: false });
    return readProjectProgress(ctx);
  }

  const targetId = typeof params.stepId === 'string' ? params.stepId.trim() : '';

  if (action === 'toggle') {
    const step = steps.find((s) => s.id === targetId);
    if (!step) {
      throw new Error(`未找到进度步骤：${targetId || '(空)'}`);
    }
    step.status = toggleStepStatus(step.status);
    writePersistedProgress(filePath, { projectId, steps, cleared: false });
    return readProjectProgress(ctx);
  }

  if (action === 'set_status') {
    const step = steps.find((s) => s.id === targetId);
    if (!step) {
      throw new Error(`未找到进度步骤：${targetId || '(空)'}`);
    }
    const normalized = normalizeStepStatus(params.status);
    if (!normalized || !VALID_NORMALIZED_STATUSES.has(normalized)) {
      throw new Error(`无效的步骤状态：${params.status || '(空)'}`);
    }
    step.status = normalized;
    writePersistedProgress(filePath, { projectId, steps, cleared: false });
    return readProjectProgress(ctx);
  }

  if (action === 'edit') {
    const step = steps.find((s) => s.id === targetId);
    if (!step) {
      throw new Error(`未找到进度步骤：${targetId || '(空)'}`);
    }
    const title = typeof params.title === 'string' ? params.title.trim().replace(/\r?\n+/g, ' ').slice(0, 200) : '';
    if (!title) {
      throw new Error('步骤标题不能为空。');
    }
    step.title = title;
    writePersistedProgress(filePath, { projectId, steps, cleared: false });
    return readProjectProgress(ctx);
  }

  if (action === 'delete') {
    const idx = steps.findIndex((s) => s.id === targetId);
    if (idx < 0) {
      throw new Error(`未找到进度步骤：${targetId || '(空)'}`);
    }
    steps.splice(idx, 1);
    writePersistedProgress(filePath, {
      projectId,
      steps,
      cleared: steps.length === 0,
    });
    return readProjectProgress(ctx);
  }

  if (action === 'move') {
    const idx = steps.findIndex((s) => s.id === targetId);
    if (idx < 0) {
      throw new Error(`未找到进度步骤：${targetId || '(空)'}`);
    }
    const direction = params.direction;
    if (direction !== 'up' && direction !== 'down') {
      throw new Error(`无效的移动方向：${direction || '(空)'}`);
    }
    if (direction === 'up' && idx > 0) {
      const tmp = steps[idx - 1];
      steps[idx - 1] = steps[idx];
      steps[idx] = tmp;
    } else if (direction === 'down' && idx < steps.length - 1) {
      const tmp = steps[idx + 1];
      steps[idx + 1] = steps[idx];
      steps[idx] = tmp;
    }
    writePersistedProgress(filePath, { projectId, steps, cleared: false });
    return readProjectProgress(ctx);
  }

  throw new Error(`不支持的进度操作类型：${action || '(空)'}`);
}
