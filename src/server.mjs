import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadAutomations, matchAutomationsForProject } from './lib/automations.mjs';
import {
  buildSidecarLinks,
  createConversationViaBridge,
  enrichConversationsWithDeliverables,
  getBridgeStatus,
  getConversationsForProject,
  getDefaultBrainDir,
  loadConversationsByProject,
} from './lib/conversations.mjs';
import { ensureNativeProjectForFolder, loadNativeProjects } from './lib/native-projects.mjs';
import { listAvailableModels } from './lib/models.mjs';
import {
  markOutputManual,
  readOutputsIndex,
  unmarkOutput,
} from './lib/outputs-index.mjs';
import {
  detectPreviewCapabilities,
  generateFilePreview,
  openLocalPath,
} from './lib/preview-engine.mjs';
import {
  addExtraFolder,
  addResearchRoot,
  compareProjectsWithPinnedOrder,
  createCustomProject,
  DEFAULT_OVERVIEW_SORT,
  deleteCustomProject,
  getConversationLinks,
  getEffectiveResearchRoots,
  getPreferredModel,
  getUiState,
  linkConversationToProject,
  mergeProjects,
  readProjectStore,
  removeExtraFolder,
  removeResearchRoot,
  resetResearchRoots,
  resolveDataDir,
  setPreferredModel,
  STAGE_LABELS,
  updateProjectMeta,
  updateUiState,
  VALID_OVERVIEW_SORTS,
  VALID_STAGES,
} from './lib/project-store.mjs';
import {
  readProjectProgress,
  readProjectProgressSummary,
  updateProjectProgress,
} from './lib/progress.mjs';
import { scanResearchRootProjects } from './lib/research-roots.mjs';
import {
  assertPathInProject,
  buildProjectOutputsView,
  readInstructions,
  readMemory,
  updateMemory,
  writeInstructions,
} from './lib/workspace-docs.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = dirname(__dirname);
const DEFAULT_HTML_PATH = join(PLUGIN_ROOT, 'dist', 'app.html');
export const APP_URI = 'ui://antigravity-research-projects/app.html';

const APP_ONLY_META = {
  ui: {
    visibility: ['app'],
  },
};

const OPEN_VIEW_META = {
  ui: {
    resourceUri: APP_URI,
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'global', title: '科研项目' },
      { type: 'aux_pane', title: '科研项目' },
    ],
  },
};

const STAGE_ENUM = z.enum(VALID_STAGES);
const OVERVIEW_SORT_ENUM = z.enum(VALID_OVERVIEW_SORTS);

function resolveRuntimeConfig(overrides = {}) {
  return {
    dataDir: overrides.dataDir || resolveDataDir(),
    projectsDir:
      overrides.projectsDir || process.env.RESEARCH_PROJECTS_PROJECTS_DIR || undefined,
    summariesDbPath:
      overrides.summariesDbPath || process.env.RESEARCH_PROJECTS_SUMMARIES_DB || undefined,
    brainDir: overrides.brainDir || process.env.RESEARCH_PROJECTS_BRAIN_DIR || undefined,
    sidecarsDir:
      overrides.sidecarsDir || process.env.RESEARCH_PROJECTS_SIDECARS_DIR || undefined,
    configJsonPath:
      overrides.configJsonPath || process.env.RESEARCH_PROJECTS_CONFIG_JSON || undefined,
    pluginsDir:
      overrides.pluginsDir || process.env.RESEARCH_PROJECTS_PLUGINS_DIR || undefined,
    htmlPath:
      overrides.htmlPath || process.env.RESEARCH_PROJECTS_APP_HTML || DEFAULT_HTML_PATH,
    openDryRun:
      overrides.openDryRun !== undefined
        ? Boolean(overrides.openDryRun)
        : process.env.RESEARCH_PROJECTS_OPEN_DRY_RUN === '1',
    bridgeOnly: Boolean(overrides.bridgeOnly),
  };
}

function decorateFolderForClient(folder, idx) {
  return {
    ...folder,
    isNative: folder.source === 'native',
    isResearchDir: folder.source === 'research_dir',
    gitBranch: folder.defaultBranch || '',
    isPrimary: idx === 0,
  };
}

function decorateBridgeStatus(status) {
  const connected = Boolean(status?.available && status?.ready);
  return {
    ...status,
    connected,
    hint: connected
      ? 'Sidecar 桥接已连接，可直接创建项目对话'
      : status?.reason || 'Sidecar 桥接未连接，新建对话将生成可复制提示词',
  };
}

function decorateCapabilities(caps) {
  return {
    soffice: Boolean(caps.soffice),
    pdftoppm: Boolean(caps.pdftoppm),
    pdfinfo: Boolean(caps.pdfinfo),
    sidecarStudioInstalled: Boolean(caps.sidecarStudioInstalled),
  };
}

function findProjectInSnapshot(snapshot, projectId) {
  if (!projectId || !snapshot?.projects) return null;
  const direct = snapshot.projects.find((p) => p.id === projectId);
  if (direct) return direct;
  return (
    snapshot.projects.find(
      (p) => Array.isArray(p.linkedNativeProjectIds) && p.linkedNativeProjectIds.includes(projectId)
    ) || null
  );
}

function loadMergedProjectSnapshot(cfg) {
  const nativeProjects = loadNativeProjects(cfg);
  const store = readProjectStore(cfg);
  const uiState = getUiState(store);
  const conversationLinks = getConversationLinks(store);
  const researchRoots = getEffectiveResearchRoots(store);
  const researchDirProjects = scanResearchRootProjects(researchRoots);
  const merged = mergeProjects(nativeProjects, store, { researchDirProjects });
  const visibleMerged = merged.filter((p) => !p.absorbedByResearchId);
  const convData = loadConversationsByProject(cfg);
  const automations = loadAutomations(cfg);

  const enriched = visibleMerged.map((project) => {
    const convs = getConversationsForProject(project, convData, { conversationLinks });
    const matchedAutomations = matchAutomationsForProject(project, automations);
    const latestConv = convs[0] || null;
    const convMs = latestConv?.lastModifiedTime ? Date.parse(latestConv.lastModifiedTime) : NaN;
    const dirMs =
      typeof project.dirMtimeMs === 'number' && Number.isFinite(project.dirMtimeMs)
        ? project.dirMtimeMs
        : NaN;
    const activityCandidates = [convMs, dirMs].filter((n) => Number.isFinite(n) && n > 0);
    const latestActivityTime =
      activityCandidates.length > 0
        ? new Date(Math.max(...activityCandidates)).toISOString()
        : project.updatedAt || project.createdAt || null;

    const folders = (project.folders || []).map((f, idx) => decorateFolderForClient(f, idx));
    const hasAgentsMd = Boolean(
      project.primaryFolder && existsSync(join(project.primaryFolder, 'AGENTS.md'))
    );
    const hasResearchMemory = Boolean(
      (project.primaryFolder &&
        existsSync(join(project.primaryFolder, '.agents', 'research-memory.md'))) ||
        readMemory(project.primaryFolder, project.id, cfg).exists
    );

    const recentConversations = convs.slice(0, 4).map((c) => ({
      id: c.id,
      projectId: c.projectId,
      title: c.title,
      summary: c.preview,
      stepCount: c.stepCount,
      lastModifiedTime: c.lastModifiedTime,
      updatedAt: c.lastModifiedTime,
      status: c.status,
      notFullyIdle: c.notFullyIdle,
      outputCount: c.outputCount,
    }));

    const progressSummary = readProjectProgressSummary({
      primaryFolder: project.primaryFolder,
      dataDir: cfg.dataDir,
      projectId: project.id,
      conversations: convs,
      brainDir: cfg.brainDir,
    });

    return {
      ...project,
      folders,
      isNative: project.source === 'native',
      isCustom: project.source === 'custom',
      isResearchDir: project.source === 'research_dir',
      hidden: Boolean(project.isSystemProject),
      isSystem: Boolean(project.isSystemProject),
      conversationCount: convs.length,
      recentConversations,
      latestConversationTitle: latestConv?.title || '',
      latestSummary: latestConv?.title || project.description || '',
      latestActivityTime,
      updatedAt: latestActivityTime,
      hasAgentsMd,
      hasResearchMemory,
      automationCount: matchedAutomations.length,
      progressSummary,
    };
  });

  enriched.sort((a, b) => {
    const pinDiff = compareProjectsWithPinnedOrder(a, b, uiState.pinnedOrder);
    if (pinDiff !== 0) return pinDiff;
    const tA = a.latestActivityTime || '';
    const tB = b.latestActivityTime || '';
    if (tA !== tB) return tB.localeCompare(tA);
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });

  return {
    projects: enriched,
    researchRoots,
    preferredModel: getPreferredModel(store),
    pinnedOrder: uiState.pinnedOrder,
    expandedProjectIds: uiState.expandedProjectIds,
    projectOrder: uiState.projectOrder,
    overviewSort: uiState.overviewSort,
    conversationLinks,
    convData,
    automations,
  };
}

function getAllowedRootsForProject(project, conversations, cfg) {
  const roots = [];
  for (const f of project.folders || []) {
    if (f?.path) roots.push(f.path);
  }
  const brainDir = getDefaultBrainDir(cfg);
  for (const conv of conversations || []) {
    if (conv?.id) {
      roots.push(join(brainDir, conv.id));
    }
  }
  return roots;
}

function buildBootstrapPayload(snapshot, bridgeStatus, caps, options = {}) {
  const includeSystem = Boolean(options.includeSystemProjects || options.includeHidden);
  const includeAuxiliary = Boolean(options.includeAuxiliary);
  const includeArchived = options.includeArchived !== false;
  const requestedScope =
    options.scope === 'research' || options.scope === 'native_other' ? options.scope : 'all';

  const counts = {
    research: snapshot.projects.filter((p) => p.scope === 'research' && !p.isAuxiliaryDir).length,
    auxiliary: snapshot.projects.filter((p) => p.isAuxiliaryDir).length,
    nativeOther: snapshot.projects.filter((p) => p.scope === 'native_other').length,
    system: snapshot.projects.filter((p) => p.isSystemProject || p.scope === 'system').length,
  };
  const systemProjectCount = counts.system;

  const filtered = snapshot.projects.filter((p) => {
    if (!includeSystem && p.isSystemProject) return false;
    if (!includeAuxiliary && p.isAuxiliaryDir) return false;
    if (!includeArchived && p.archived) return false;
    if (requestedScope !== 'all' && p.scope !== requestedScope) return false;
    return true;
  });

  const decoratedBridge = decorateBridgeStatus(bridgeStatus);
  const decoratedCaps = decorateCapabilities(caps);

  return {
    checkedAt: new Date().toISOString(),
    researchRoots: snapshot.researchRoots || [],
    availableModels: Array.isArray(options.availableModels) ? options.availableModels : [],
    preferredModel: typeof snapshot.preferredModel === 'string' ? snapshot.preferredModel : '',
    pinnedOrder: Array.isArray(snapshot.pinnedOrder) ? snapshot.pinnedOrder : [],
    expandedProjectIds: Array.isArray(snapshot.expandedProjectIds)
      ? snapshot.expandedProjectIds
      : [],
    projectOrder: Array.isArray(snapshot.projectOrder) ? snapshot.projectOrder : [],
    overviewSort:
      typeof snapshot.overviewSort === 'string' &&
      VALID_OVERVIEW_SORTS.includes(snapshot.overviewSort)
        ? snapshot.overviewSort
        : DEFAULT_OVERVIEW_SORT,
    counts,
    projects: filtered,
    totalProjectCount: snapshot.projects.length,
    visibleProjectCount: filtered.length,
    systemProjectCount,
    hiddenSystemCount: systemProjectCount,
    totalConversationCount: snapshot.convData.totalCount,
    dbAvailable: snapshot.convData.dbAvailable,
    capabilities: decoratedCaps,
    bridgeStatus: decoratedBridge,
    bridge: decoratedBridge,
    stages: VALID_STAGES.map((id) => ({ id, label: STAGE_LABELS[id] })),
  };
}

function getProjectFolderPaths(project) {
  return (project?.folders || []).map((f) => f?.path).filter((p) => typeof p === 'string' && p.trim());
}

function computeRelPathInProject(verifiedPath, project) {
  let bestRel = null;
  for (const folder of project?.folders || []) {
    if (!folder?.path) continue;
    try {
      const realRoot = realpathSync(resolve(folder.path));
      const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
      if (verifiedPath === realRoot || verifiedPath.startsWith(prefix)) {
        const rel = relative(realRoot, verifiedPath).replace(/\\/g, '/');
        if (rel && (!bestRel || rel.length < bestRel.length)) {
          bestRel = rel;
        }
      }
    } catch {
      // ignore invalid folder
    }
  }
  return bestRel || basename(verifiedPath);
}

function buildProjectContextSummary(project, instructions, memory, automations, progress = null) {
  const instructionsText = typeof instructions?.content === 'string' ? instructions.content.trim() : '';
  const stats = progress?.stats || null;
  return {
    folderCount: Array.isArray(project?.folders) ? project.folders.length : 0,
    hasInstructions: Boolean(instructions?.exists && instructionsText.length > 0),
    instructionsChars: instructionsText.length,
    memoryCount: Array.isArray(memory?.entries) ? memory.entries.length : 0,
    automationCount: Array.isArray(automations) ? automations.length : 0,
    progressDone: typeof stats?.done === 'number' ? stats.done : 0,
    progressTotal: typeof stats?.total === 'number' ? stats.total : 0,
    currentStepTitle: typeof stats?.currentStepTitle === 'string' ? stats.currentStepTitle : '',
  };
}

function buildProjectContextBlock(project, instructions, memory, progress = null) {
  const lines = ['[项目上下文]', `项目名称：${project.name}`];
  const folderPaths = getProjectFolderPaths(project);
  if (folderPaths.length > 0) {
    lines.push('课题目录：');
    for (const fp of folderPaths) {
      lines.push(`- ${fp}`);
    }
  }
  const stats = progress?.stats;
  if (stats && stats.total > 0) {
    const currentLabel = stats.currentStepTitle || '全部完成';
    lines.push(`- 当前推进进度：已完成 ${stats.done}/${stats.total} 步（当前：${currentLabel}）`);
  }
  const rawIns = typeof instructions?.content === 'string' ? instructions.content.trim() : '';
  if (instructions?.exists && rawIns.length > 0) {
    const excerpt = rawIns.length > 800 ? `${rawIns.slice(0, 800)}…` : rawIns;
    lines.push('项目指令摘要（AGENTS.md）：');
    lines.push(excerpt);
  }
  const entries = Array.isArray(memory?.entries) ? memory.entries : [];
  if (entries.length > 0) {
    const recent = entries.slice(-8);
    lines.push(`近期科研记忆（最近 ${recent.length} 条）：`);
    for (const entry of recent) {
      const dateStr = entry.date ? `[${entry.date}] ` : '';
      const tagStr = entry.tag ? `[${entry.tag}] ` : '';
      lines.push(`- ${dateStr}${tagStr}${entry.text}`);
    }
  }
  return lines.join('\n');
}

function formatConversationForClient(conv) {
  const deliverables = Array.isArray(conv?.deliverables) ? conv.deliverables : [];
  return {
    ...conv,
    updatedAt: conv.lastModifiedTime,
    summary: conv.preview,
    deliverables,
    deliverableCount:
      typeof conv?.deliverableCount === 'number' ? conv.deliverableCount : deliverables.length,
  };
}

function buildProjectDetailPayload(
  projectId,
  snapshot,
  bridgeStatus,
  caps,
  cfg,
  options = {}
) {
  const project = findProjectInSnapshot(snapshot, projectId);
  if (!project) {
    return null;
  }

  const normalizedOptions =
    typeof options === 'number' ? { outputLimit: options, includeAllFiles: true } : options || {};
  const outputLimit =
    Number.isInteger(normalizedOptions.outputLimit) && normalizedOptions.outputLimit > 0
      ? normalizedOptions.outputLimit
      : 80;
  const includeAllFiles = normalizedOptions.includeAllFiles !== false;

  const outputsIndex = readOutputsIndex(cfg.dataDir, project.id);
  const folderRoots = getProjectFolderPaths(project);
  const conversations = getConversationsForProject(project, snapshot.convData, {
    enrichDeliverables: true,
    brainDir: cfg.brainDir,
    allowedRoots: folderRoots,
    outputsIndex,
    conversationLinks: snapshot.conversationLinks,
    maxItems: 6,
  }).map(formatConversationForClient);

  const outputsView = buildProjectOutputsView({
    dataDir: cfg.dataDir,
    projectId: project.id,
    folders: project.folders,
    conversations,
    limit: outputLimit,
    allFilesLimit: 120,
    includeAllFiles,
  });

  const instructions = readInstructions(project.primaryFolder);
  const memory = readMemory(project.primaryFolder, project.id, cfg);
  const automations = matchAutomationsForProject(project, snapshot.automations);
  const progress = readProjectProgress({
    primaryFolder: project.primaryFolder,
    dataDir: cfg.dataDir,
    projectId: project.id,
    conversations,
    brainDir: cfg.brainDir,
  });
  const contextSummary = buildProjectContextSummary(
    project,
    instructions,
    memory,
    automations,
    progress
  );
  const decoratedBridge = decorateBridgeStatus(bridgeStatus);
  const decoratedCaps = decorateCapabilities(caps);

  return {
    ok: true,
    project: {
      ...project,
      outputCount: outputsView.outputsMeta.deliverableCount,
      totalFileCount: outputsView.outputsMeta.totalFound,
      progressSummary: progress.stats,
    },
    conversations,
    outputs: outputsView.deliverables,
    allFiles: outputsView.allFiles,
    outputsMeta: outputsView.outputsMeta,
    totalOutputsFound: outputsView.outputsMeta.totalFound,
    outputsTruncated: outputsView.truncated,
    allFilesTruncated: outputsView.allFilesTruncated,
    progress,
    contextSummary,
    instructions,
    memory,
    automations,
    capabilities: decoratedCaps,
    bridgeStatus: decoratedBridge,
    bridge: decoratedBridge,
  };
}

function toolErrorResult(message, code = 'ERROR') {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      ok: false,
      code,
      error: message,
    },
  };
}

export function createResearchProjectsServer(configOverrides = {}) {
  const cfg = resolveRuntimeConfig(configOverrides);
  const server = new McpServer({
    name: 'antigravity-research-projects',
    version: '1.1.0',
  });

  server.registerResource(
    'research-projects-app',
    APP_URI,
    {
      title: '科研项目工作台 UI',
      description: 'Antigravity 科研项目管理全宽工作台（MCP App）',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = existsSync(cfg.htmlPath)
        ? readFileSync(cfg.htmlPath, 'utf8')
        : '<!doctype html><html lang="zh-CN"><body><h1>dist/app.html 尚未构建，请运行 npm run build</h1></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
          },
        ],
      };
    }
  );

  // 1. open_research_projects (visible to model + app, global & aux_pane entrypoints)
  server.registerTool(
    'open_research_projects',
    {
      title: '科研项目',
      description:
        '打开科研项目管理全宽工作台（自动导入原生 Antigravity Projects，聚合多目录文档产物、对话记录、项目指令与记忆，并与 Sidecar Studio 联动）。',
      inputSchema: {
        projectId: z.string().optional(),
        filterStage: z.string().optional(),
      },
      _meta: OPEN_VIEW_META,
    },
    async ({ projectId, filterStage } = {}) => {
      const snapshot = loadMergedProjectSnapshot(cfg);
      const [bridgeStatus, caps, availableModels] = await Promise.all([
        getBridgeStatus(cfg),
        Promise.resolve(detectPreviewCapabilities(cfg)),
        Promise.resolve(listAvailableModels()),
      ]);
      const payload = buildBootstrapPayload(snapshot, bridgeStatus, caps, {
        includeSystemProjects: false,
        includeAuxiliary: false,
        includeArchived: true,
        availableModels,
      });
      const resolvedInitial = projectId ? findProjectInSnapshot(snapshot, projectId) : null;
      const compactPayload = {
        ...payload,
        initialProjectId: resolvedInitial?.id || projectId || null,
        filterStage: filterStage || null,
      };
      const activeCount = payload.projects.filter((p) => !p.archived).length;
      const summary = `科研项目工作台已打开：共载入 ${payload.visibleProjectCount} 个科研项目（进行中 ${activeCount} 个），关联 ${payload.totalConversationCount} 条历史对话。`;
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: compactPayload,
      };
    }
  );

  // 2. rp_bootstrap
  server.registerTool(
    'rp_bootstrap',
    {
      title: '加载科研项目总览数据',
      description: '读取科研课题目录、原生与自定义项目列表、对话统计、预览能力及桥接状态。',
      inputSchema: {
        includeSystemProjects: z.boolean().optional(),
        includeHidden: z.boolean().optional(),
        includeArchived: z.boolean().optional(),
        includeAuxiliary: z.boolean().optional(),
        scope: z.enum(['research', 'native_other', 'all']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      const snapshot = loadMergedProjectSnapshot(cfg);
      const [bridgeStatus, caps, availableModels] = await Promise.all([
        getBridgeStatus(cfg),
        Promise.resolve(detectPreviewCapabilities(cfg)),
        Promise.resolve(listAvailableModels()),
      ]);
      const payload = buildBootstrapPayload(snapshot, bridgeStatus, caps, {
        ...args,
        availableModels,
      });
      return {
        content: [{ type: 'text', text: 'OK' }],
        structuredContent: payload,
      };
    }
  );

  // 3. rp_get_project_detail
  server.registerTool(
    'rp_get_project_detail',
    {
      title: '读取单个科研项目详情',
      description: '返回项目的历史对话（含精准交付胶囊）、核心交付物与全部文件、AGENTS.md 指令、科研记忆、上下文摘要和定时任务。',
      inputSchema: {
        projectId: z.string().min(1),
        outputLimit: z.number().int().min(1).max(300).optional(),
        includeAllFiles: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, outputLimit, includeAllFiles }) => {
      const snapshot = loadMergedProjectSnapshot(cfg);
      const [bridgeStatus, caps] = await Promise.all([
        getBridgeStatus(cfg),
        Promise.resolve(detectPreviewCapabilities(cfg)),
      ]);
      const detail = buildProjectDetailPayload(projectId, snapshot, bridgeStatus, caps, cfg, {
        outputLimit: outputLimit ?? 80,
        includeAllFiles: includeAllFiles !== false,
      });
      if (!detail) {
        return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
      }
      return {
        content: [{ type: 'text', text: 'OK' }],
        structuredContent: detail,
      };
    }
  );

  // 4. rp_create_project
  server.registerTool(
    'rp_create_project',
    {
      title: '新建自定义科研项目',
      description: '在插件数据目录中创建一个新的自定义科研项目，可选在科研根目录下新建文件夹。',
      inputSchema: {
        name: z.string().min(1).max(200),
        description: z.string().max(2000).optional(),
        stage: STAGE_ENUM.optional(),
        tags: z.array(z.string()).optional(),
        folders: z.array(z.string()).optional(),
        folderPath: z.string().optional(),
        pinned: z.boolean().optional(),
        createDirInRoot: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const folderList = Array.isArray(args.folders) ? [...args.folders] : [];
        if (typeof args.folderPath === 'string' && args.folderPath.trim()) {
          folderList.push(args.folderPath.trim());
        }
        const created = createCustomProject(
          {
            name: args.name,
            description: args.description,
            stage: args.stage,
            tags: args.tags,
            folders: folderList,
            pinned: args.pinned,
            createDirInRoot: Boolean(args.createDirInRoot),
          },
          cfg
        );
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = snapshot.projects.find((p) => p.id === created.id) || created;
        return {
          content: [{ type: 'text', text: `已创建项目：${project.name}` }],
          structuredContent: {
            ok: true,
            project,
          },
        };
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 5. rp_update_project
  server.registerTool(
    'rp_update_project',
    {
      title: '更新科研项目元数据',
      description: '更新项目的阶段、置顶、归档、简介、标签或自定义显示名（不修改原生配置）。',
      inputSchema: {
        projectId: z.string().min(1),
        customName: z.string().max(200).optional(),
        name: z.string().max(200).optional(),
        description: z.string().max(2000).optional(),
        stage: STAGE_ENUM.optional(),
        tags: z.array(z.string()).optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, ...patch }) => {
      try {
        const beforeSnapshot = loadMergedProjectSnapshot(cfg);
        const existing = findProjectInSnapshot(beforeSnapshot, projectId);
        if (!existing) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        updateProjectMeta(existing.id, patch, cfg);
        const afterSnapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(afterSnapshot, existing.id);
        return {
          content: [{ type: 'text', text: `已更新项目：${project?.name || projectId}` }],
          structuredContent: {
            ok: true,
            project,
          },
        };
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 6. rp_delete_custom_project
  server.registerTool(
    'rp_delete_custom_project',
    {
      title: '删除自定义科研项目',
      description: '仅允许删除通过本工作台创建的自定义项目，不触碰原生 Antigravity 项目。',
      inputSchema: {
        projectId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId }) => {
      try {
        const result = deleteCustomProject(projectId, cfg);
        return {
          content: [{ type: 'text', text: `已删除自定义项目：${result.deletedId}` }],
          structuredContent: {
            ok: true,
            deletedId: result.deletedId,
          },
        };
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 7. rp_manage_folder
  server.registerTool(
    'rp_manage_folder',
    {
      title: '管理项目额外目录',
      description: '为项目添加或移除额外本地参考目录（原生绑定目录只读保护）。',
      inputSchema: {
        projectId: z.string().min(1),
        action: z.enum(['add', 'remove']),
        folderPath: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, action, folderPath, path: altPath }) => {
      try {
        const targetFolder = (folderPath || altPath || '').trim();
        if (!targetFolder) {
          return toolErrorResult('folderPath 不能为空。', 'EINVAL');
        }
        const beforeSnapshot = loadMergedProjectSnapshot(cfg);
        const existing = findProjectInSnapshot(beforeSnapshot, projectId);
        if (!existing) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        if (action === 'add') {
          addExtraFolder(existing.id, targetFolder, cfg);
        } else {
          removeExtraFolder(existing.id, targetFolder, cfg);
        }
        const afterSnapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(afterSnapshot, existing.id);
        return {
          content: [{ type: 'text', text: action === 'add' ? '已添加目录' : '已移除目录' }],
          structuredContent: {
            ok: true,
            action,
            project,
            folders: project?.folders || [],
          },
        };
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 8. rp_save_instructions
  server.registerTool(
    'rp_save_instructions',
    {
      title: '保存项目 AGENTS.md 指令',
      description: '原子保存项目主目录下的 AGENTS.md 科研指令文件。',
      inputSchema: {
        projectId: z.string().min(1),
        content: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, content }) => {
      try {
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const instructions = writeInstructions(project.primaryFolder, content);
        return {
          content: [{ type: 'text', text: `已保存 ${instructions.path}` }],
          structuredContent: {
            ok: true,
            instructions,
          },
        };
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 9. rp_manage_memory
  server.registerTool(
    'rp_manage_memory',
    {
      title: '管理项目科研记忆',
      description: '增删结构化科研记忆条目或直接保存项目 research-memory.md 原文。',
      inputSchema: {
        projectId: z.string().min(1),
        action: z.enum(['add', 'remove', 'delete', 'save_raw', 'replace']),
        text: z.string().optional(),
        content: z.string().optional(),
        tag: z.string().optional(),
        entryId: z.string().optional(),
        lineIndex: z.number().int().optional(),
        rawContent: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, ...payload }) => {
      try {
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const memory = updateMemory(project.primaryFolder, project.id, payload, cfg);
        return {
          content: [{ type: 'text', text: '项目科研记忆已更新' }],
          structuredContent: {
            ok: true,
            memory,
          },
        };
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 10. rp_preview_file
  server.registerTool(
    'rp_preview_file',
    {
      title: '离线高保真预览项目文件',
      description: '严格校验文件路径在项目授权范围内，生成 Markdown/Word/Excel/PDF/PPTX/图片/代码离线预览数据。',
      inputSchema: {
        projectId: z.string().min(1),
        filePath: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        maxPages: z.number().int().min(1).max(20).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, filePath, path: altPath, maxPages }) => {
      try {
        const targetPath = (filePath || altPath || '').trim();
        if (!targetPath) {
          return toolErrorResult('filePath 不能为空。', 'EINVAL');
        }
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const conversations = getConversationsForProject(project, snapshot.convData, {
          conversationLinks: snapshot.conversationLinks,
        });
        const allowedRoots = getAllowedRootsForProject(project, conversations, cfg);
        const verifiedPath = assertPathInProject(targetPath, allowedRoots);
        const preview = await generateFilePreview(verifiedPath, {
          dataDir: cfg.dataDir,
          pluginsDir: cfg.pluginsDir,
          maxPages: maxPages ?? 8,
        });
        const enrichedPreview = {
          ...preview,
          modifiedAt: preview.mtimeIso,
          file: {
            path: preview.path,
            name: preview.name,
            ext: preview.ext,
            size: preview.size,
            modifiedAt: preview.mtimeIso,
            sidecarUrl: preview.sidecarUrl,
            sidecarMarkdownLink: preview.sidecarMarkdownLink,
          },
        };
        return {
          content: [{ type: 'text', text: `预览就绪：${preview.name}` }],
          structuredContent: enrichedPreview,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'PREVIEW_ERROR'
        );
      }
    }
  );

  // 11. rp_open_local
  server.registerTool(
    'rp_open_local',
    {
      title: '用本机软件或 Finder 打开项目文件',
      description: '校验路径归属并拦截可执行脚本与安装包类型，调用系统打开文档或在 Finder 中定位。',
      inputSchema: {
        projectId: z.string().min(1),
        filePath: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        revealInFinder: z.boolean().optional(),
        reveal: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, filePath, path: altPath, revealInFinder, reveal }) => {
      try {
        const targetPath = (filePath || altPath || '').trim();
        if (!targetPath) {
          return toolErrorResult('filePath 不能为空。', 'EINVAL');
        }
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const conversations = getConversationsForProject(project, snapshot.convData, {
          conversationLinks: snapshot.conversationLinks,
        });
        const allowedRoots = getAllowedRootsForProject(project, conversations, cfg);
        const verifiedPath = assertPathInProject(targetPath, allowedRoots);
        const opened = openLocalPath(verifiedPath, {
          revealInFinder: Boolean(revealInFinder ?? reveal),
          dryRun: cfg.openDryRun,
        });
        return {
          content: [
            {
              type: 'text',
              text: opened.revealInFinder
                ? `已在 Finder 中显示：${opened.openedPath}`
                : `已调用本机软件打开：${opened.openedPath}`,
            },
          ],
          structuredContent: opened,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'OPEN_ERROR'
        );
      }
    }
  );

  // 12. rp_create_conversation
  server.registerTool(
    'rp_create_conversation',
    {
      title: '在指定科研项目中新建对话',
      description: '通过本地安全桥接在指定原生科研项目中创建新对话，默认自动注入项目目录、AGENTS.md 指令摘要与近期科研记忆，并可附带聚焦文档与 Sidecar Studio 预览胶囊。',
      inputSchema: {
        projectId: z.string().optional(),
        title: z.string().max(200).optional(),
        prompt: z.string().max(20000).optional(),
        model: z.string().max(100).optional(),
        tags: z.array(z.string()).optional(),
        focusFilePath: z.string().optional(),
        focusFile: z.string().optional(),
        withSidecarPreviewHint: z.boolean().optional(),
        injectProjectContext: z.boolean().optional(),
        autoRegisterNativeProject: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      projectId,
      title,
      prompt,
      model,
      tags,
      focusFilePath,
      focusFile,
      withSidecarPreviewHint,
      injectProjectContext,
      autoRegisterNativeProject,
    }) => {
      try {
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = projectId ? findProjectInSnapshot(snapshot, projectId) : null;
        if (projectId && !project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }

        let finalPrompt = typeof prompt === 'string' ? prompt.trim() : '';
        let verifiedFocusPath = null;
        let focusSidecarLink = null;
        const rawFocus = (focusFilePath || focusFile || '').trim();

        const projectConversations = project
          ? getConversationsForProject(project, snapshot.convData, {
              conversationLinks: snapshot.conversationLinks,
            })
          : [];

        if (rawFocus) {
          if (project) {
            const allowedRoots = getAllowedRootsForProject(project, projectConversations, cfg);
            verifiedFocusPath = assertPathInProject(rawFocus, allowedRoots);
          } else {
            verifiedFocusPath = resolve(rawFocus);
          }
          const links = buildSidecarLinks(verifiedFocusPath);
          focusSidecarLink = links.sidecarMarkdownLink;
          const attachmentHint =
            withSidecarPreviewHint === false
              ? `参考文档：${verifiedFocusPath}`
              : `参考文档：${verifiedFocusPath}\nSidecar Studio 预览：${links.sidecarMarkdownLink}`;
          if (!finalPrompt) {
            finalPrompt = `请查看以下科研项目文档并协助分析：\n${attachmentHint}`;
          } else if (!finalPrompt.includes(links.sidecarUrl)) {
            finalPrompt = `${finalPrompt}\n\n${attachmentHint}`;
          }
        }

        let targetNativeProjectId = null;
        let nativeProjectRegistered = false;
        let nativeProjectPendingReload = false;
        if (project) {
          if (project.source === 'native') {
            targetNativeProjectId = project.id;
          } else if (project.source === 'research_dir' || project.source === 'custom') {
            targetNativeProjectId =
              project.primaryNativeProjectId ||
              (Array.isArray(project.linkedNativeProjectIds) && project.linkedNativeProjectIds[0]) ||
              null;
          }

          if (!targetNativeProjectId && project.primaryFolder && autoRegisterNativeProject !== false) {
            try {
              const ensured = ensureNativeProjectForFolder({
                name: project.name,
                folderPath: project.primaryFolder,
                projectsDir: cfg.projectsDir,
              });
              if (ensured?.project?.id) {
                targetNativeProjectId = ensured.project.id;
                nativeProjectRegistered = Boolean(ensured.created);
              }
            } catch (regErr) {
              // 仅降级不阻断对话创建
              console.error('[rp_create_conversation] autoRegisterNativeProject warning:', regErr);
            }
          }
        }

        let contextSummary = null;
        let contextInjected = false;
        if (project) {
          const instructions = readInstructions(project.primaryFolder);
          const memory = readMemory(project.primaryFolder, project.id, cfg);
          const automations = matchAutomationsForProject(project, snapshot.automations);
          const progress = readProjectProgress({
            primaryFolder: project.primaryFolder,
            dataDir: cfg.dataDir,
            projectId: project.id,
            conversations: projectConversations,
            brainDir: cfg.brainDir,
          });
          contextSummary = buildProjectContextSummary(
            project,
            instructions,
            memory,
            automations,
            progress
          );

          if (injectProjectContext !== false) {
            if (!finalPrompt.includes('[项目上下文]')) {
              const contextBlock = buildProjectContextBlock(
                project,
                instructions,
                memory,
                progress
              );
              finalPrompt = finalPrompt ? `${contextBlock}\n\n${finalPrompt}` : contextBlock;
              contextInjected = true;
            }
          } else if (!targetNativeProjectId) {
            const folderHint = project.primaryFolder ? `（本地目录：${project.primaryFolder}）` : '';
            const label = project.source === 'research_dir' ? '科研课题' : '自定义科研项目';
            const prefix = `[${label}：${project.name}${folderHint}]`;
            finalPrompt = finalPrompt ? `${prefix}\n\n${finalPrompt}` : prefix;
          }
        }

        const cleanTitle = typeof title === 'string' ? title.trim() : '';
        const cleanModel = typeof model === 'string' ? model.trim() : '';
        if (model !== undefined) {
          setPreferredModel(cfg.dataDir, String(model).trim());
        }

        const bridgePayload = {
          tags: Array.isArray(tags) && tags.length > 0 ? tags : ['research-projects'],
        };
        if (cleanTitle) {
          bridgePayload.title = cleanTitle;
        }
        if (cleanModel) {
          bridgePayload.model = cleanModel;
        }
        if (finalPrompt) {
          bridgePayload.prompt = finalPrompt;
        }
        if (targetNativeProjectId) {
          bridgePayload.projectId = targetNativeProjectId;
        }

        let result = await createConversationViaBridge(bridgePayload, cfg);
        if (!result.ok && nativeProjectRegistered && bridgePayload.projectId) {
          const retryPayload = { ...bridgePayload };
          delete retryPayload.projectId;
          const retryResult = await createConversationViaBridge(retryPayload, cfg);
          if (retryResult.ok) {
            result = retryResult;
            nativeProjectPendingReload = true;
          }
        }
        if (
          result.ok &&
          targetNativeProjectId &&
          !nativeProjectPendingReload &&
          result.conversation?.projectId &&
          result.conversation.projectId !== targetNativeProjectId
        ) {
          nativeProjectPendingReload = true;
        }

        if (result.ok && result.conversation?.id && project) {
          try {
            linkConversationToProject(cfg, result.conversation.id, project.id, {
              title: result.conversation.title || cleanTitle || '',
            });
          } catch (linkErr) {
            console.error('[rp_create_conversation] linkConversationToProject warning:', linkErr);
          }
        }

        let openHint;
        if (!result.ok) {
          openHint = 'Sidecar 桥接未就绪，请复制下方提示词并在左侧原生项目栏新建对话';
        } else if (nativeProjectPendingReload && project) {
          openHint = `已为「${project.name}」登记原生项目（刷新或重启 Antigravity 后将显示在左侧项目栏）；本次对话暂建在左侧栏底部 Conversations，工作台内已自动关联`;
        } else if (targetNativeProjectId && nativeProjectRegistered && project) {
          openHint = `已自动将该课题登记为原生项目「${project.name}」并创建对话，请在左侧原生项目栏展开「${project.name}」查看`;
        } else if (targetNativeProjectId && project) {
          openHint = `已创建项目对话，请在左侧原生项目栏展开「${project.name}」查看`;
        } else {
          openHint = '已创建对话（位于左侧栏底部 Conversations，工作台内已自动归入本项目）';
        }

        const out = {
          ...result,
          conversationId: result.conversation?.id || null,
          nativeProjectId: targetNativeProjectId || null,
          nativeProjectRegistered,
          nativeProjectPendingReload,
          focusFilePath: verifiedFocusPath,
          focusSidecarLink,
          sidecarMarkdownLink: focusSidecarLink,
          fallbackPrompt: finalPrompt,
          composedPrompt: finalPrompt,
          contextSummary,
          contextInjected,
          openHint,
          hint: result.error || openHint,
        };
        if (!result.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: `新建对话失败：${result.error}` }],
            structuredContent: out,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: `已创建新对话：${result.conversation?.title || result.conversation?.id || ''}`,
            },
          ],
          structuredContent: out,
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'CREATE_CONVERSATION_ERROR'
        );
      }
    }
  );

  // 13. rp_manage_roots
  server.registerTool(
    'rp_manage_roots',
    {
      title: '管理科研课题根目录',
      description: '查看、添加、移除或重置科研课题根目录列表（用于自动扫描一级科研课题文件夹）。',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove', 'reset']),
        rootPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, rootPath }) => {
      try {
        if (action === 'list') {
          const store = readProjectStore(cfg);
          const researchRoots = getEffectiveResearchRoots(store);
          return {
            content: [{ type: 'text', text: `当前共有 ${researchRoots.length} 个科研课题根目录` }],
            structuredContent: {
              ok: true,
              researchRoots,
            },
          };
        }
        if (action === 'add') {
          if (!rootPath || !rootPath.trim()) {
            return toolErrorResult('rootPath 不能为空。', 'EINVAL');
          }
          const res = addResearchRoot(cfg, rootPath);
          return {
            content: [{ type: 'text', text: `已添加科研课题根目录：${res.rootPath}` }],
            structuredContent: {
              ok: true,
              researchRoots: res.researchRoots,
            },
          };
        }
        if (action === 'remove') {
          if (!rootPath || !rootPath.trim()) {
            return toolErrorResult('rootPath 不能为空。', 'EINVAL');
          }
          const res = removeResearchRoot(cfg, rootPath);
          return {
            content: [{ type: 'text', text: `已移除科研课题根目录：${res.rootPath}` }],
            structuredContent: {
              ok: true,
              researchRoots: res.researchRoots,
            },
          };
        }
        if (action === 'reset') {
          const res = resetResearchRoots(cfg);
          return {
            content: [{ type: 'text', text: '已恢复默认科研课题根目录设置' }],
            structuredContent: {
              ok: true,
              researchRoots: res.researchRoots,
            },
          };
        }
        return toolErrorResult(`不支持的操作类型：${action}`, 'EINVAL');
      } catch (err) {
        return toolErrorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 14. rp_mark_output
  server.registerTool(
    'rp_mark_output',
    {
      title: '标记或取消核心科研产出',
      description: '严格校验文件路径归属项目后，手动标为或取消标为核心产出文档，并返回刷新后的产出视图。',
      inputSchema: {
        projectId: z.string().min(1),
        filePath: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        action: z.enum(['mark', 'unmark']),
        title: z.string().max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, filePath, path: altPath, action, title }) => {
      try {
        const targetPath = (filePath || altPath || '').trim();
        if (!targetPath) {
          return toolErrorResult('filePath 不能为空。', 'EINVAL');
        }
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const rawConversations = getConversationsForProject(project, snapshot.convData, {
          conversationLinks: snapshot.conversationLinks,
        });
        const allowedRoots = getAllowedRootsForProject(project, rawConversations, cfg);
        const verifiedPath = assertPathInProject(targetPath, allowedRoots);

        if (action === 'mark') {
          const relPath = computeRelPathInProject(verifiedPath, project);
          markOutputManual(
            cfg.dataDir,
            project.id,
            { path: verifiedPath, relPath },
            { title }
          );
        } else {
          unmarkOutput(cfg.dataDir, project.id, verifiedPath);
        }

        const outputsIndex = readOutputsIndex(cfg.dataDir, project.id);
        const folderRoots = getProjectFolderPaths(project);
        const conversations = getConversationsForProject(project, snapshot.convData, {
          enrichDeliverables: true,
          brainDir: cfg.brainDir,
          allowedRoots: folderRoots,
          outputsIndex,
          conversationLinks: snapshot.conversationLinks,
          maxItems: 6,
        }).map(formatConversationForClient);

        const outputsView = buildProjectOutputsView({
          dataDir: cfg.dataDir,
          projectId: project.id,
          folders: project.folders,
          conversations,
          limit: 120,
          allFilesLimit: 120,
          includeAllFiles: true,
        });

        return {
          content: [
            {
              type: 'text',
              text: action === 'mark' ? '已标为核心产出' : '已取消核心产出标记',
            },
          ],
          structuredContent: {
            ok: true,
            action,
            filePath: verifiedPath,
            outputs: outputsView.deliverables,
            allFiles: outputsView.allFiles,
            outputsMeta: outputsView.outputsMeta,
          },
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'MARK_OUTPUT_ERROR'
        );
      }
    }
  );

  // 15. rp_list_project_convs
  server.registerTool(
    'rp_list_project_convs',
    {
      title: '分页读取项目关联对话',
      description: '供侧栏置顶项目展开时按需分页懒加载旗下关联对话与精准交付胶囊。',
      inputSchema: {
        projectId: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, limit = 10, offset = 0 }) => {
      try {
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10;
        const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;

        const allConvs = getConversationsForProject(project, snapshot.convData, {
          conversationLinks: snapshot.conversationLinks,
        });
        const total = allConvs.length;
        const pageSlice = allConvs.slice(safeOffset, safeOffset + safeLimit);
        const outputsIndex = readOutputsIndex(cfg.dataDir, project.id);
        const folderRoots = getProjectFolderPaths(project);
        const enrichedPage = enrichConversationsWithDeliverables(pageSlice, {
          brainDir: cfg.brainDir,
          allowedRoots: folderRoots,
          outputsIndex,
          maxItems: 6,
          maxConversationsToScan: safeLimit,
        }).map(formatConversationForClient);

        const hasMore = safeOffset + enrichedPage.length < total;
        return {
          content: [{ type: 'text', text: `已加载 ${enrichedPage.length} / ${total} 条项目对话` }],
          structuredContent: {
            ok: true,
            projectId: project.id,
            conversations: enrichedPage,
            total,
            limit: safeLimit,
            offset: safeOffset,
            hasMore,
          },
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'LIST_CONVS_ERROR'
        );
      }
    }
  );

  // 16. rp_update_ui_state
  server.registerTool(
    'rp_update_ui_state',
    {
      title: '持久化侧栏与总览视图排序状态',
      description:
        '保存侧栏置顶项目拖拽排序（pinnedOrder）、展开状态（expandedProjectIds）、总览卡片自定义排序（projectOrder）及排序模式（overviewSort）。',
      inputSchema: {
        pinnedOrder: z.array(z.string()).optional(),
        expandedProjectIds: z.array(z.string()).optional(),
        projectOrder: z.array(z.string()).max(500).optional(),
        overviewSort: OVERVIEW_SORT_ENUM.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ pinnedOrder, expandedProjectIds, projectOrder, overviewSort } = {}) => {
      try {
        const uiState = updateUiState(cfg.dataDir, {
          pinnedOrder,
          expandedProjectIds,
          projectOrder,
          overviewSort,
        });
        return {
          content: [{ type: 'text', text: '已保存视图状态' }],
          structuredContent: {
            ok: true,
            pinnedOrder: uiState.pinnedOrder,
            expandedProjectIds: uiState.expandedProjectIds,
            projectOrder: uiState.projectOrder,
            overviewSort: uiState.overviewSort,
          },
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'UPDATE_UI_STATE_ERROR'
        );
      }
    }
  );

  // 17. rp_manage_progress
  server.registerTool(
    'rp_manage_progress',
    {
      title: '管理项目推进进度清单',
      description: '读取、增删改排序、切换状态、套用科研模板或从近期对话 update_steps 同步项目推进进度。',
      inputSchema: {
        projectId: z.string().min(1),
        action: z.enum([
          'get',
          'add',
          'toggle',
          'set_status',
          'edit',
          'delete',
          'move',
          'apply_template',
          'sync_from_conversation',
          'clear',
        ]),
        stepId: z.string().optional(),
        title: z.string().max(200).optional(),
        status: z.string().optional(),
        direction: z.enum(['up', 'down']).optional(),
        templateId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, action, stepId, title, status, direction, templateId }) => {
      try {
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }
        const conversations = getConversationsForProject(project, snapshot.convData, {
          conversationLinks: snapshot.conversationLinks,
        });
        const progress = updateProjectProgress(
          {
            primaryFolder: project.primaryFolder,
            dataDir: cfg.dataDir,
            projectId: project.id,
            conversations,
            brainDir: cfg.brainDir,
          },
          { action, stepId, title, status, direction, templateId }
        );
        return {
          content: [{ type: 'text', text: '项目推进进度已更新' }],
          structuredContent: {
            ok: true,
            progress,
          },
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'MANAGE_PROGRESS_ERROR'
        );
      }
    }
  );

  // 18. rp_bind_native_project
  server.registerTool(
    'rp_bind_native_project',
    {
      title: '将科研课题登记为 Antigravity 原生项目',
      description: '将尚未在 Antigravity 原生左侧栏建组的科研课题主目录安全登记为标准原生项目 JSON，并按需创建零消耗空闲占位对话以在左侧栏立即显示项目分组。',
      inputSchema: {
        projectId: z.string().min(1),
        initEmptyConversation: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, initEmptyConversation }) => {
      try {
        const snapshot = loadMergedProjectSnapshot(cfg);
        const project = findProjectInSnapshot(snapshot, projectId);
        if (!project) {
          return toolErrorResult(`未找到项目：${projectId}`, 'NOT_FOUND');
        }

        let created = false;
        let alreadyLinked = true;
        let filePath = null;
        let ensuredProjectId = null;

        if (project.source === 'native') {
          ensuredProjectId = project.id;
        } else {
          if (!project.primaryFolder || !existsSync(project.primaryFolder)) {
            return toolErrorResult('该项目尚未绑定存在的本地目录，无法登记为原生项目。', 'EINVAL');
          }
          const ensured = ensureNativeProjectForFolder({
            name: project.name,
            folderPath: project.primaryFolder,
            projectsDir: cfg.projectsDir,
          });
          created = Boolean(ensured.created);
          alreadyLinked = !created;
          filePath = ensured.filePath || null;
          ensuredProjectId = ensured?.project?.id || null;
        }

        const afterSnapshot = loadMergedProjectSnapshot(cfg);
        const updatedProject = findProjectInSnapshot(afterSnapshot, project.id) || project;
        const nativeProjectId =
          ensuredProjectId || updatedProject.primaryNativeProjectId || null;

        const nativeConvs = nativeProjectId
          ? afterSnapshot.convData.byProject.get(nativeProjectId) || []
          : [];
        const hasExistingSeedLink = Object.values(afterSnapshot.conversationLinks || {}).some(
          (link) =>
            link &&
            typeof link === 'object' &&
            link.projectId === updatedProject.id &&
            link.isSeed === true
        );

        let sidebarInitialized = false;
        let sidebarPendingReload = false;
        let seedConversation = null;
        let seedError = null;

        if (
          initEmptyConversation !== false &&
          nativeProjectId &&
          nativeConvs.length === 0 &&
          !hasExistingSeedLink
        ) {
          const seedTitle = `${updatedProject.name} · 课题会话`;
          const seedRes = await createConversationViaBridge(
            {
              projectId: nativeProjectId,
              title: seedTitle,
              tags: ['research-projects'],
            },
            cfg
          );
          if (seedRes.ok && seedRes.conversation?.id) {
            const returnedProjId = seedRes.conversation.projectId || '';
            if (!returnedProjId || returnedProjId === nativeProjectId) {
              try {
                linkConversationToProject(cfg, seedRes.conversation.id, updatedProject.id, {
                  title: seedRes.conversation.title || seedTitle,
                  isSeed: true,
                });
              } catch (linkErr) {
                console.error('[rp_bind_native_project] linkConversationToProject warning:', linkErr);
              }
              sidebarInitialized = true;
              seedConversation = seedRes.conversation;
            } else {
              sidebarPendingReload = true;
            }
          } else {
            sidebarPendingReload = true;
            seedError = seedRes.error || null;
          }
        }

        const effectiveInitialized = Boolean(sidebarInitialized || nativeConvs.length > 0);
        let hint;
        if (sidebarInitialized) {
          hint = `已登记「${updatedProject.name}」为原生项目并初始化空闲会话，现可在 Antigravity 左侧项目栏直接展开使用`;
        } else if (nativeConvs.length > 0) {
          hint = `项目「${updatedProject.name}」已关联原生项目且已有对话，可在 Antigravity 左侧项目栏直接查看`;
        } else if (sidebarPendingReload) {
          hint = `已登记「${updatedProject.name}」为原生项目，但当前运行中的 Antigravity 尚未热加载新项目配置；请重启 Antigravity 后再发消息或点此按钮初始化左侧栏分组`;
        } else {
          hint = '已登记为 Antigravity 原生项目，发送首条消息后将出现在左侧项目栏';
        }

        return {
          content: [{ type: 'text', text: hint }],
          structuredContent: {
            ok: true,
            alreadyLinked,
            created,
            nativeProjectId,
            filePath,
            project: updatedProject,
            sidebarInitialized: effectiveInitialized,
            sidebarPendingReload,
            seedConversation,
            seedError,
            hint,
          },
        };
      } catch (err) {
        return toolErrorResult(
          err instanceof Error ? err.message : String(err),
          err?.code || 'BIND_NATIVE_PROJECT_ERROR'
        );
      }
    }
  );

  return server;
}

function isSameModulePath(argvPath, moduleUrl) {
  if (!argvPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(resolve(argvPath)) === realpathSync(selfPath);
  } catch {
    return resolve(argvPath) === resolve(selfPath);
  }
}

const isMainModule = isSameModulePath(process.argv[1], import.meta.url);

if (isMainModule) {
  const server = createResearchProjectsServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
