import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeFolderUri } from './native-projects.mjs';
import { resolveDataDir } from './project-store.mjs';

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
      const outputs = scanBrainConversationOutputs(id, options);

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
        outputs,
        outputCount: outputs.length,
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

export function getConversationsForProject(project, convData) {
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

  if (project.source === 'native' && projectIds.length === 1) {
    matched.sort((a, b) => (b.lastModifiedTime || '').localeCompare(a.lastModifiedTime || ''));
    return matched;
  }

  // For research_dir and custom projects, also match conversations whose workspacePaths intersect project folders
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
    const allowParentMatch = project.source !== 'research_dir';
    for (const conv of convData.all || []) {
      if (!conv?.id || seen.has(conv.id)) continue;
      const intersects = (conv.workspacePaths || []).some((wp) => {
        const wpCanon = canonicalFolderPath(wp);
        if (!wpCanon) return false;
        return folderPaths.some((fpCanon) =>
          isSameOrSubFolder(wpCanon, fpCanon) ||
          (allowParentMatch && isSameOrSubFolder(fpCanon, wpCanon))
        );
      });
      if (intersects) {
        seen.add(conv.id);
        matched.push(conv);
      }
    }
  }

  matched.sort((a, b) => (b.lastModifiedTime || '').localeCompare(a.lastModifiedTime || ''));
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
