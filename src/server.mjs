import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadAutomations, matchAutomationsForProject } from './lib/automations.mjs';
import {
  buildSidecarLinks,
  createConversationViaBridge,
  getBridgeStatus,
  getConversationsForProject,
  getDefaultBrainDir,
  loadConversationsByProject,
} from './lib/conversations.mjs';
import { loadNativeProjects } from './lib/native-projects.mjs';
import { listAvailableModels } from './lib/models.mjs';
import {
  detectPreviewCapabilities,
  generateFilePreview,
  openLocalPath,
} from './lib/preview-engine.mjs';
import {
  addExtraFolder,
  addResearchRoot,
  createCustomProject,
  deleteCustomProject,
  getEffectiveResearchRoots,
  getPreferredModel,
  mergeProjects,
  readProjectStore,
  removeExtraFolder,
  removeResearchRoot,
  resetResearchRoots,
  resolveDataDir,
  setPreferredModel,
  STAGE_LABELS,
  updateProjectMeta,
  VALID_STAGES,
} from './lib/project-store.mjs';
import { scanResearchRootProjects } from './lib/research-roots.mjs';
import {
  assertPathInProject,
  readInstructions,
  readMemory,
  scanProjectOutputs,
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
  const researchRoots = getEffectiveResearchRoots(store);
  const researchDirProjects = scanResearchRootProjects(researchRoots);
  const merged = mergeProjects(nativeProjects, store, { researchDirProjects });
  const visibleMerged = merged.filter((p) => !p.absorbedByResearchId);
  const convData = loadConversationsByProject(cfg);
  const automations = loadAutomations(cfg);

  const enriched = visibleMerged.map((project) => {
    const convs = getConversationsForProject(project, convData);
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
      title: c.title,
      summary: c.preview,
      stepCount: c.stepCount,
      lastModifiedTime: c.lastModifiedTime,
      updatedAt: c.lastModifiedTime,
      outputCount: c.outputCount,
    }));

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
    };
  });

  enriched.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const tA = a.latestActivityTime || '';
    const tB = b.latestActivityTime || '';
    if (tA !== tB) return tB.localeCompare(tA);
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });

  return {
    projects: enriched,
    researchRoots,
    preferredModel: getPreferredModel(store),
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

function buildProjectDetailPayload(projectId, snapshot, bridgeStatus, caps, cfg, outputLimit = 80) {
  const project = findProjectInSnapshot(snapshot, projectId);
  if (!project) {
    return null;
  }

  const conversations = getConversationsForProject(project, snapshot.convData).map((c) => ({
    ...c,
    updatedAt: c.lastModifiedTime,
    summary: c.preview,
  }));

  const brainOutputs = conversations.flatMap((c) => c.outputs || []);
  const scanned = scanProjectOutputs(project.folders, brainOutputs, { limit: outputLimit });
  const outputs = scanned.items.map((item) => ({
    ...item,
    modifiedAt: item.mtimeIso,
    sourceDirName: item.rootFolder ? basename(item.rootFolder) : '',
  }));

  const instructions = readInstructions(project.primaryFolder);
  const memory = readMemory(project.primaryFolder, project.id, cfg);
  const automations = matchAutomationsForProject(project, snapshot.automations);
  const decoratedBridge = decorateBridgeStatus(bridgeStatus);
  const decoratedCaps = decorateCapabilities(caps);

  return {
    ok: true,
    project: {
      ...project,
      outputCount: scanned.totalFound,
    },
    conversations,
    outputs,
    totalOutputsFound: scanned.totalFound,
    outputsTruncated: scanned.truncated,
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
    version: '1.0.0',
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
      description: '返回项目的历史对话、多目录与对话产出文件、AGENTS.md 指令、科研记忆和定时任务。',
      inputSchema: {
        projectId: z.string().min(1),
        outputLimit: z.number().int().min(1).max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ projectId, outputLimit }) => {
      const snapshot = loadMergedProjectSnapshot(cfg);
      const [bridgeStatus, caps] = await Promise.all([
        getBridgeStatus(cfg),
        Promise.resolve(detectPreviewCapabilities(cfg)),
      ]);
      const detail = buildProjectDetailPayload(
        projectId,
        snapshot,
        bridgeStatus,
        caps,
        cfg,
        outputLimit ?? 80
      );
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
        const conversations = getConversationsForProject(project, snapshot.convData);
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
        const conversations = getConversationsForProject(project, snapshot.convData);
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
      description: '通过本地安全桥接在指定原生科研项目中创建新对话，并可附带聚焦文档与 Sidecar Studio 预览胶囊。',
      inputSchema: {
        projectId: z.string().optional(),
        title: z.string().max(200).optional(),
        prompt: z.string().max(20000).optional(),
        model: z.string().max(100).optional(),
        tags: z.array(z.string()).optional(),
        focusFilePath: z.string().optional(),
        focusFile: z.string().optional(),
        withSidecarPreviewHint: z.boolean().optional(),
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

        if (rawFocus) {
          if (project) {
            const conversations = getConversationsForProject(project, snapshot.convData);
            const allowedRoots = getAllowedRootsForProject(project, conversations, cfg);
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
        if (project) {
          if (project.source === 'native') {
            targetNativeProjectId = project.id;
          } else if (project.source === 'research_dir' || project.source === 'custom') {
            targetNativeProjectId =
              project.primaryNativeProjectId ||
              (Array.isArray(project.linkedNativeProjectIds) && project.linkedNativeProjectIds[0]) ||
              null;
          }
        }

        if (project && !targetNativeProjectId) {
          const folderHint = project.primaryFolder ? `（本地目录：${project.primaryFolder}）` : '';
          const label = project.source === 'research_dir' ? '科研课题' : '自定义科研项目';
          const prefix = `[${label}：${project.name}${folderHint}]`;
          finalPrompt = finalPrompt ? `${prefix}\n\n${finalPrompt}` : prefix;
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

        const result = await createConversationViaBridge(bridgePayload, cfg);
        const out = {
          ...result,
          focusFilePath: verifiedFocusPath,
          focusSidecarLink,
          sidecarMarkdownLink: focusSidecarLink,
          fallbackPrompt: finalPrompt,
          composedPrompt: finalPrompt,
          hint: result.error || null,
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
