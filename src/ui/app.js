import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  basename,
  copyToClipboard,
  escapeHtml,
  getSidecarMarkdownLink,
  normalizeConversation,
  normalizeOutputFile,
  normalizeProject,
  svgIcon,
} from './utils.js';
import { renderSidebarTree } from './components/sidebar-tree.js';
import {
  renderCreateProjectModal,
  renderOverviewGrid,
  renderRootsModal,
} from './components/overview-grid.js';
import { renderEditProjectModal, renderProjectDetail } from './components/project-detail.js';
import { renderManualCopyModal, renderPreviewDrawer } from './components/preview-drawer.js';

const DEFAULT_CREATE_FORM = (researchRoots = []) => ({
  name: '',
  stage: 'analysis',
  description: '',
  folders: '',
  tags: '',
  pinned: true,
  createDirInRoot: Array.isArray(researchRoots) && researchRoots.length > 0,
});

const DEFAULT_PREVIEW = () => ({
  open: false,
  wide: false,
  loading: false,
  file: null,
  data: null,
  error: '',
  creatingConv: false,
  sendingChat: false,
  bridgeFallback: null,
});

const state = {
  connected: false,
  hostCapabilities: {},
  hostContext: {},
  sidebarCollapsed: false,
  mobileSidebarOpen: false,
  sidebarAllExpanded: false,
  pinnedOrder: [],
  projectOrder: [],
  expandedProjectIds: [],
  justDraggedUntil: 0,
  sidebarConvsByProject: {},
  view: 'overview',
  loadingBootstrap: true,
  syncing: false,
  includeHidden: false,
  includeAuxiliary: false,
  hiddenSystemCount: 0,
  researchRoots: [],
  counts: { research: 0, auxiliary: 0, nativeOther: 0, system: 0 },
  bridge: { connected: false, hint: '' },
  capabilities: {},
  availableModels: [{ id: '', label: '默认（跟随 Antigravity 设置）', group: '默认', isDefault: true }],
  composerModelTouched: false,
  projects: [],
  overviewScope: 'research',
  overviewSearch: '',
  overviewStage: 'all',
  overviewSort: 'recent',
  createModalOpen: false,
  createForm: DEFAULT_CREATE_FORM(),
  createSubmitting: false,
  rootsModalOpen: false,
  newRootPath: '',
  savingRoots: false,

  activeProjectId: null,
  loadingDetail: false,
  activeDetail: null,
  composer: {
    prompt: '',
    model: '',
    withSidecarPreviewHint: true,
    injectProjectContext: true,
  },
  composerSubmitting: false,
  composerBridgeFallback: null,
  bindingNativeProject: false,
  optimisticConv: null,
  outputTab: 'deliverables',
  outputFilter: 'all',
  outputViewMode: 'strip',
  markingOutputPath: null,
  convSearch: '',
  highlightConvId: null,

  editingInstructions: false,
  instructionsDraft: '',
  savingInstructions: false,

  memoryRawMode: false,
  memoryRawDraft: '',
  savingMemory: false,
  confirmDeleteMemoryId: null,
  addingMemory: false,
  memoryNewTag: '',
  memoryNewText: '',

  addingFolder: false,
  newFolderPath: '',
  savingFolder: false,

  progressCollapsed: false,
  addingProgressStep: false,
  progressNewTitle: '',
  savingProgress: false,

  confirmDeleteProject: false,
  editModalOpen: false,
  editForm: { name: '', stage: 'analysis', description: '', tags: '' },
  editSubmitting: false,

  preview: DEFAULT_PREVIEW(),
  previewSheetIdx: 0,
  previewZoom: 'fit',
  manualCopyText: '',
  toasts: [],
};

let appInstance = null;
let toastSeq = 0;
let pendingInitialProjectId = null;
let detailRequestToken = 0;
let previewRequestToken = 0;
let draggingPinnedId = null;
let draggingCardId = null;

const VALID_OVERVIEW_SORTS = new Set(['recent', 'name', 'conversations', 'manual']);

function getRootEl() {
  return document.getElementById('app');
}

function getActiveProject() {
  if (state.activeDetail?.project && state.activeDetail.project.id === state.activeProjectId) {
    return state.activeDetail.project;
  }
  return (state.projects || []).find((p) => p.id === state.activeProjectId) || null;
}

function showToast(kind, text, durationMs = 3400) {
  if (!text) return;
  const id = ++toastSeq;
  state.toasts = [...state.toasts.slice(-3), { id, kind: kind || 'info', text: String(text) }];
  render();
  const timeout = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : 3400;
  setTimeout(() => {
    const next = state.toasts.filter((t) => t.id !== id);
    if (next.length !== state.toasts.length) {
      state.toasts = next;
      render();
    }
  }, timeout);
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  state.hostContext = { ...state.hostContext, ...ctx };
  if (ctx.theme) {
    try {
      applyDocumentTheme(ctx.theme);
    } catch {
      // ignore invalid theme values
    }
  }
  if (ctx.styles?.variables) {
    try {
      applyHostStyleVariables(ctx.styles.variables);
    } catch {
      // ignore style injection failure
    }
  }
  if (ctx.styles?.css?.fonts) {
    try {
      applyHostFonts(ctx.styles.css.fonts);
    } catch {
      // ignore font injection failure
    }
  }
}

function renderCompactBar() {
  const project = state.view === 'detail' ? getActiveProject() : null;
  const title = project ? project.name : 'Projects';
  const rightAction = state.view === 'detail'
    ? `<button type="button" class="rp-btn rp-btn-xs rp-btn-ghost" data-action="go-overview">返回总览</button>`
    : `<button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="open-create-modal">${svgIcon('plus', 13)}<span>新建</span></button>`;

  return `
    <div class="rp-compact-bar">
      <div class="rp-compact-bar-left">
        <button type="button" class="rp-icon-btn" data-action="toggle-sidebar" title="展开项目树" aria-label="展开项目树">
          ${svgIcon('sidebar', 15)}
        </button>
        <span style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
          ${escapeHtml(title)}
        </span>
      </div>
      ${rightAction}
    </div>
  `;
}

function render() {
  const root = getRootEl();
  if (!root) return;

  const shellClasses = [
    'rp-shell',
    state.sidebarCollapsed ? 'sidebar-collapsed' : '',
    state.mobileSidebarOpen ? 'mobile-sidebar-open' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const mainContent = state.view === 'detail' && state.activeProjectId
    ? renderProjectDetail(state)
    : renderOverviewGrid(state);

  const toastsHtml = state.toasts
    .map((t) => `<div class="rp-toast ${escapeHtml(t.kind)}">${escapeHtml(t.text)}</div>`)
    .join('');

  root.innerHTML = `
    <div class="${shellClasses}">
      ${renderSidebarTree(state)}
      <main class="rp-main">
        ${renderCompactBar()}
        <button type="button" class="rp-sidebar-expand-fab" data-action="toggle-sidebar" title="展开左侧项目树" aria-label="展开左侧项目树">
          ${svgIcon('sidebar', 16)}
        </button>
        <div class="rp-main-scroll">
          ${mainContent}
        </div>
      </main>
      ${renderPreviewDrawer(state)}
      ${renderCreateProjectModal(state)}
      ${renderRootsModal(state)}
      ${renderEditProjectModal(state)}
      ${renderManualCopyModal(state)}
      <div class="rp-toast-stack" aria-live="polite">${toastsHtml}</div>
    </div>
  `;
}

function renderAndRestoreInputFocus(dataInputName, selectionStart, selectionEnd) {
  render();
  const root = getRootEl();
  const el = root?.querySelector(`[data-input="${dataInputName}"]`);
  if (!el) return;
  el.focus();
  if (typeof selectionStart === 'number' && typeof el.setSelectionRange === 'function') {
    try {
      el.setSelectionRange(selectionStart, selectionEnd ?? selectionStart);
    } catch {
      // ignore non-selectable inputs
    }
  }
}

async function callTool(name, args = {}) {
  if (!appInstance) {
    return { ok: false, structured: null, text: '尚未连接到 MCP 宿主' };
  }
  try {
    const res = await appInstance.callServerTool({ name, arguments: args });
    const structured = res?.structuredContent ?? null;
    const text = Array.isArray(res?.content)
      ? res.content.map((c) => c?.text || '').filter(Boolean).join('\n')
      : '';
    return {
      ok: !res?.isError,
      structured,
      text,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      structured: { ok: false, error: message },
      text: message,
    };
  }
}

function upsertProjectInList(rawProject) {
  const normalized = normalizeProject(rawProject);
  if (!normalized || !normalized.id) return null;
  const idx = state.projects.findIndex((p) => p.id === normalized.id);
  if (idx >= 0) {
    const next = [...state.projects];
    next[idx] = { ...next[idx], ...normalized };
    state.projects = next;
  } else {
    state.projects = [normalized, ...state.projects];
  }
  if (state.activeDetail?.project?.id === normalized.id) {
    state.activeDetail = {
      ...state.activeDetail,
      project: { ...state.activeDetail.project, ...normalized },
    };
  }
  return normalized;
}

function applyBootstrapData(data) {
  if (!data || typeof data !== 'object') return;
  state.projects = (data.projects || []).map(normalizeProject).filter(Boolean);
  if (Array.isArray(data.pinnedOrder)) {
    state.pinnedOrder = data.pinnedOrder.filter((id) => typeof id === 'string' && id);
  }
  if (Array.isArray(data.projectOrder)) {
    state.projectOrder = data.projectOrder.filter((id) => typeof id === 'string' && id);
  }
  if (typeof data.overviewSort === 'string' && VALID_OVERVIEW_SORTS.has(data.overviewSort)) {
    state.overviewSort = data.overviewSort;
  }
  if (Array.isArray(data.expandedProjectIds)) {
    state.expandedProjectIds = data.expandedProjectIds.filter((id) => typeof id === 'string' && id);
  }
  if (Array.isArray(data.researchRoots)) {
    state.researchRoots = data.researchRoots;
  }
  if (data.counts && typeof data.counts === 'object') {
    state.counts = {
      research: Number(data.counts.research ?? 0),
      auxiliary: Number(data.counts.auxiliary ?? 0),
      nativeOther: Number(data.counts.nativeOther ?? 0),
      system: Number(data.counts.system ?? 0),
    };
  } else {
    state.counts = {
      research: state.projects.filter((p) => p.scope === 'research' && !p.isAuxiliaryDir).length,
      auxiliary: state.projects.filter((p) => p.scope === 'research' && p.isAuxiliaryDir).length,
      nativeOther: state.projects.filter((p) => p.scope === 'native_other').length,
      system: Number(data.hiddenSystemCount ?? data.systemProjectCount ?? 0),
    };
  }
  state.hiddenSystemCount = data.counts?.system ?? data.hiddenSystemCount ?? data.systemProjectCount ?? 0;
  state.bridge = data.bridge || data.bridgeStatus || { connected: false, hint: '' };
  if (data.capabilities) {
    state.capabilities = data.capabilities;
  }
  if (Array.isArray(data.availableModels) && data.availableModels.length > 0) {
    state.availableModels = data.availableModels;
  }
  if (!state.composerModelTouched && typeof data.preferredModel === 'string') {
    state.composer = {
      ...state.composer,
      model: data.preferredModel,
    };
  }
  state.loadingBootstrap = false;

  if (state.activeProjectId && state.activeDetail?.project) {
    const updated = state.projects.find((p) => p.id === state.activeProjectId);
    if (updated) {
      state.activeDetail = {
        ...state.activeDetail,
        project: { ...state.activeDetail.project, ...updated },
      };
    }
  }
}

async function loadSidebarProjectConvs(projectId, { limit = 5, offset = 0, append = false } = {}) {
  if (!projectId) return;
  const prev = state.sidebarConvsByProject[projectId] || {
    items: [],
    total: 0,
    hasMore: false,
    loading: false,
    loadingMore: false,
    loaded: false,
    error: '',
  };
  if ((append && prev.loadingMore) || (!append && prev.loading)) return;

  state.sidebarConvsByProject = {
    ...state.sidebarConvsByProject,
    [projectId]: {
      ...prev,
      loading: !append,
      loadingMore: append,
      error: '',
    },
  };
  render();

  const res = await callTool('rp_list_project_convs', {
    projectId,
    limit,
    offset,
  });

  const current = state.sidebarConvsByProject[projectId] || prev;
  if (!res.ok || !res.structured) {
    state.sidebarConvsByProject = {
      ...state.sidebarConvsByProject,
      [projectId]: {
        ...current,
        loading: false,
        loadingMore: false,
        error: res.structured?.error || res.text || '加载对话失败',
      },
    };
    render();
    return;
  }

  const incoming = (res.structured.conversations || []).map(normalizeConversation).filter(Boolean);
  let mergedItems = incoming;
  if (append && Array.isArray(current.items)) {
    const seen = new Set(current.items.map((c) => c.id).filter(Boolean));
    mergedItems = [...current.items];
    for (const c of incoming) {
      if (!c.id || !seen.has(c.id)) {
        if (c.id) seen.add(c.id);
        mergedItems.push(c);
      }
    }
  }

  const total = Number.isFinite(Number(res.structured.total))
    ? Number(res.structured.total)
    : mergedItems.length;
  const hasMore = typeof res.structured.hasMore === 'boolean'
    ? res.structured.hasMore
    : mergedItems.length < total;

  state.sidebarConvsByProject = {
    ...state.sidebarConvsByProject,
    [projectId]: {
      items: mergedItems,
      total,
      hasMore,
      loading: false,
      loadingMore: false,
      loaded: true,
      error: '',
    },
  };
  render();
}

function ensureExpandedPinnedConvsLoaded() {
  if (!state.connected) return;
  const pinnedSet = new Set((state.projects || []).filter((p) => p.pinned).map((p) => p.id));
  for (const pid of state.expandedProjectIds || []) {
    if (!pinnedSet.has(pid)) continue;
    const cache = state.sidebarConvsByProject[pid];
    if (!cache || (!cache.loaded && !cache.loading)) {
      loadSidebarProjectConvs(pid, { limit: 5, offset: 0, append: false });
    }
  }
}

async function persistUiState(patch) {
  const res = await callTool('rp_update_ui_state', patch);
  if (res.ok && res.structured) {
    if (Array.isArray(res.structured.pinnedOrder)) {
      state.pinnedOrder = res.structured.pinnedOrder.filter((id) => typeof id === 'string' && id);
    }
    if (Array.isArray(res.structured.expandedProjectIds)) {
      state.expandedProjectIds = res.structured.expandedProjectIds.filter((id) => typeof id === 'string' && id);
    }
    if (Array.isArray(res.structured.projectOrder)) {
      state.projectOrder = res.structured.projectOrder.filter((id) => typeof id === 'string' && id);
    }
    if (
      typeof res.structured.overviewSort === 'string'
      && VALID_OVERVIEW_SORTS.has(res.structured.overviewSort)
    ) {
      state.overviewSort = res.structured.overviewSort;
    }
  }
  return res;
}

async function loadBootstrap({ silent = false } = {}) {
  if (!silent) {
    state.syncing = true;
    render();
  }
  const res = await callTool('rp_bootstrap', {
    includeHidden: state.includeHidden,
    includeSystemProjects: state.includeHidden,
    includeAuxiliary: state.includeAuxiliary,
    includeArchived: true,
  });
  state.syncing = false;
  state.loadingBootstrap = false;

  if (res.ok && res.structured) {
    applyBootstrapData(res.structured);
    render();
    ensureExpandedPinnedConvsLoaded();
    if (pendingInitialProjectId) {
      const targetId = pendingInitialProjectId;
      pendingInitialProjectId = null;
      await selectProject(targetId);
    } else if (!silent) {
      showToast('success', '已同步本地科研项目与对话索引');
    }
  } else {
    render();
    if (!silent) {
      showToast('error', res.structured?.error || res.text || '同步科研项目失败');
    }
  }
}

function resetDetailEditingState() {
  state.editingInstructions = false;
  state.instructionsDraft = '';
  state.savingInstructions = false;
  state.memoryRawMode = false;
  state.memoryRawDraft = '';
  state.savingMemory = false;
  state.confirmDeleteMemoryId = null;
  state.addingMemory = false;
  state.memoryNewTag = '';
  state.memoryNewText = '';
  state.addingFolder = false;
  state.newFolderPath = '';
  state.savingFolder = false;
  state.addingProgressStep = false;
  state.progressNewTitle = '';
  state.savingProgress = false;
  state.confirmDeleteProject = false;
  state.composerBridgeFallback = null;
}

function syncComposerSendButton() {
  const root = getRootEl();
  const btn = root?.querySelector('button[data-action="submit-composer"]');
  if (!btn) return;
  const hasPrompt = Boolean((state.composer.prompt || '').trim());
  const canSend = hasPrompt && !state.composerSubmitting;
  btn.disabled = !canSend;
  btn.classList.toggle('is-active', canSend);
  btn.classList.toggle('is-submitting', Boolean(state.composerSubmitting));
}

function buildProgressSummary(progress) {
  const stats = progress?.stats;
  if (!stats || typeof stats !== 'object') return null;
  return {
    total: Number(stats.total || 0),
    done: Number(stats.done || 0),
    inProgress: Number(stats.inProgress || 0),
    percent: Number(stats.percent || 0),
    currentStepTitle: String(stats.currentStepTitle || ''),
  };
}

function applyProgressUpdate(projectId, nextProgress) {
  if (!projectId || !nextProgress || typeof nextProgress !== 'object') return;
  const summary = buildProgressSummary(nextProgress);

  if (state.activeDetail && state.activeProjectId === projectId) {
    const nextContextSummary = state.activeDetail.contextSummary
      ? {
          ...state.activeDetail.contextSummary,
          progressDone: summary?.done ?? 0,
          progressTotal: summary?.total ?? 0,
          currentStepTitle: summary?.currentStepTitle ?? '',
        }
      : null;

    state.activeDetail = {
      ...state.activeDetail,
      progress: nextProgress,
      contextSummary: nextContextSummary,
      project: state.activeDetail.project
        ? { ...state.activeDetail.project, progressSummary: summary }
        : state.activeDetail.project,
    };
  }

  const idx = state.projects.findIndex((p) => p.id === projectId);
  if (idx >= 0) {
    const nextProjects = [...state.projects];
    nextProjects[idx] = {
      ...nextProjects[idx],
      progressSummary: summary,
    };
    state.projects = nextProjects;
  }
}

function scrollHighlightedConversation() {
  const convId = state.highlightConvId;
  if (!convId) return;
  const root = getRootEl();
  if (!root) return;
  const nodes = root.querySelectorAll('.rp-conv-item[data-conv-id]');
  for (const node of nodes) {
    if (node.dataset.convId === convId) {
      try {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch {
        node.scrollIntoView();
      }
      break;
    }
  }
}

function buildFallbackOutputsMeta(outputs, allFiles) {
  const delivCount = outputs.length;
  const totalFound = allFiles.length;
  return {
    totalFound,
    deliverableCount: delivCount,
    filteredCount: Math.max(0, totalFound - delivCount),
    manualCount: outputs.filter((f) => f.isManual).length,
  };
}

async function loadProjectDetail(projectId, { preserveUi = false } = {}) {
  if (!projectId) return;
  const token = ++detailRequestToken;
  if (!preserveUi) {
    state.loadingDetail = true;
    render();
  }

  const res = await callTool('rp_get_project_detail', {
    projectId,
    outputLimit: 120,
    includeAllFiles: true,
  });
  if (token !== detailRequestToken) return;

  state.loadingDetail = false;
  if (!res.ok || !res.structured) {
    render();
    showToast('error', res.structured?.error || res.text || '加载项目详情失败');
    return;
  }

  const raw = res.structured;
  const project = normalizeProject(raw.project);
  const outputs = (raw.outputs || []).map(normalizeOutputFile).filter(Boolean);
  const allFiles = (Array.isArray(raw.allFiles) ? raw.allFiles : raw.outputs || [])
    .map(normalizeOutputFile)
    .filter(Boolean);
  const outputsMeta = raw.outputsMeta && typeof raw.outputsMeta === 'object'
    ? raw.outputsMeta
    : buildFallbackOutputsMeta(outputs, allFiles);
  const conversations = (raw.conversations || []).map(normalizeConversation).filter(Boolean);

  if (raw.bridge || raw.bridgeStatus) {
    state.bridge = raw.bridge || raw.bridgeStatus;
  }
  if (raw.capabilities) {
    state.capabilities = raw.capabilities;
  }
  const progress = raw.progress && typeof raw.progress === 'object' ? raw.progress : null;
  const progressSummary = buildProgressSummary(progress);

  if (project) {
    upsertProjectInList(progressSummary ? { ...project, progressSummary } : project);
  }

  state.activeDetail = {
    project: project && progressSummary ? { ...project, progressSummary } : project,
    conversations,
    outputs,
    allFiles,
    outputsMeta,
    contextSummary: raw.contextSummary && typeof raw.contextSummary === 'object'
      ? raw.contextSummary
      : null,
    progress,
    instructions: raw.instructions || {},
    memory: raw.memory || { entries: [] },
    automations: Array.isArray(raw.automations) ? raw.automations : [],
  };

  render();
  if (state.highlightConvId) {
    scrollHighlightedConversation();
  }
}

async function selectProject(projectId, options = {}) {
  if (!projectId) return;
  const switching = state.activeProjectId !== projectId || state.view !== 'detail';
  state.view = 'detail';
  state.activeProjectId = projectId;
  state.mobileSidebarOpen = false;
  state.highlightConvId = options.highlightConvId || null;

  if (switching) {
    state.activeDetail = null;
    state.convSearch = '';
    state.outputTab = 'deliverables';
    state.outputFilter = 'all';
    resetDetailEditingState();
  }

  await loadProjectDetail(projectId, { preserveUi: !switching });
  if (options.highlightConvId) {
    scrollHighlightedConversation();
  }
  if (options.fromSidebarConv) {
    const matchedConv = (state.activeDetail?.conversations || []).find((c) => c.id === options.highlightConvId)
      || (state.sidebarConvsByProject[projectId]?.items || []).find((c) => c.id === options.highlightConvId);
    const msg = matchedConv?.isOutsideProject
      ? '已定位该对话，可在左侧栏底部 Conversations 打开继续'
      : '已定位该对话，请在左侧原生项目栏打开继续';
    showToast('info', msg);
  }
}

function goOverview() {
  state.view = 'overview';
  state.mobileSidebarOpen = false;
  state.highlightConvId = null;
  resetDetailEditingState();
  render();
}

async function copyWithFallback(text, successMsg) {
  if (!text) return;
  const copied = await copyToClipboard(text);
  if (copied) {
    showToast('success', successMsg || '已复制到剪贴板');
    return;
  }
  state.manualCopyText = text;
  render();
  const ta = document.getElementById('rp-manual-copy-textarea');
  if (ta) {
    ta.focus();
    ta.select();
  }
}

function findOutputFile(filePath) {
  if (!filePath) return null;
  const inOutputs = (state.activeDetail?.outputs || []).find((f) => f.path === filePath);
  if (inOutputs) return inOutputs;
  const inAllFiles = (state.activeDetail?.allFiles || []).find((f) => f.path === filePath);
  if (inAllFiles) return inAllFiles;
  for (const conv of state.activeDetail?.conversations || []) {
    const inDeliv = (conv.deliverables || []).find((f) => f.path === filePath);
    if (inDeliv) return inDeliv;
    const found = (conv.outputs || []).find((f) => f.path === filePath);
    if (found) return found;
  }
  return { path: filePath, name: basename(filePath) };
}

async function handleToggleMarkOutput(filePath, currentlyMarked) {
  if (!filePath || !state.activeProjectId || state.markingOutputPath) return;
  const action = currentlyMarked ? 'unmark' : 'mark';
  state.markingOutputPath = filePath;
  render();

  const res = await callTool('rp_mark_output', {
    projectId: state.activeProjectId,
    filePath,
    action,
  });

  state.markingOutputPath = null;
  if (!res.ok || res.structured?.ok === false) {
    render();
    showToast('error', res.structured?.error || res.text || '更新核心产出标记失败');
    return;
  }

  if (
    state.activeDetail
    && res.structured
    && (Array.isArray(res.structured.outputs) || Array.isArray(res.structured.allFiles))
  ) {
    const nextOutputs = Array.isArray(res.structured.outputs)
      ? res.structured.outputs.map(normalizeOutputFile).filter(Boolean)
      : state.activeDetail.outputs;
    const nextAllFiles = Array.isArray(res.structured.allFiles)
      ? res.structured.allFiles.map(normalizeOutputFile).filter(Boolean)
      : state.activeDetail.allFiles;
    const nextMeta = res.structured.outputsMeta && typeof res.structured.outputsMeta === 'object'
      ? res.structured.outputsMeta
      : buildFallbackOutputsMeta(nextOutputs, nextAllFiles);

    state.activeDetail = {
      ...state.activeDetail,
      outputs: nextOutputs,
      allFiles: nextAllFiles,
      outputsMeta: nextMeta,
    };

    if (state.preview?.open && state.preview.file?.path === filePath) {
      const updatedFile = findOutputFile(filePath);
      if (updatedFile) {
        state.preview = {
          ...state.preview,
          file: { ...state.preview.file, ...updatedFile },
        };
      }
    }
    showToast('success', action === 'mark' ? '已标为核心产出' : '已取消核心产出标记');
    render();
    return;
  }

  showToast('success', action === 'mark' ? '已标为核心产出' : '已取消核心产出标记');
  await loadProjectDetail(state.activeProjectId, { preserveUi: true });
}

async function openPreview(filePath) {
  if (!filePath || !state.activeProjectId) return;
  const file = findOutputFile(filePath);
  const token = ++previewRequestToken;

  state.preview = {
    ...state.preview,
    open: true,
    loading: true,
    file,
    data: null,
    error: '',
    creatingConv: false,
    sendingChat: false,
    bridgeFallback: null,
  };
  state.previewSheetIdx = 0;
  state.previewZoom = 'fit';
  render();

  const res = await callTool('rp_preview_file', {
    projectId: state.activeProjectId,
    filePath,
    maxPages: 10,
  });
  if (token !== previewRequestToken) return;

  state.preview.loading = false;
  if (!res.ok || !res.structured) {
    state.preview.error = res.structured?.error || res.text || '无法解析该文件预览';
    render();
    return;
  }

  state.preview.data = res.structured;
  if (res.structured.file) {
    state.preview.file = { ...file, ...res.structured.file };
  }
  render();
}

function closePreview() {
  previewRequestToken += 1;
  state.preview = { ...DEFAULT_PREVIEW(), wide: state.preview.wide };
  render();
}

async function openLocalFile(filePath, revealInFinder = false) {
  if (!filePath || !state.activeProjectId) return;
  const res = await callTool('rp_open_local', {
    projectId: state.activeProjectId,
    filePath,
    revealInFinder,
  });
  if (res.ok) {
    showToast('success', res.text || (revealInFinder ? '已在 Finder 中定位' : '已调用本机软件打开'));
  } else {
    showToast('error', res.structured?.error || res.text || '打开本地文件失败');
  }
}

async function handleCreateProjectSubmit(formEl) {
  if (state.createSubmitting) return;
  const fd = new FormData(formEl);
  const name = String(fd.get('name') ?? state.createForm.name ?? '').trim();
  if (!name) {
    showToast('error', '请输入项目名称');
    return;
  }
  const stage = String(fd.get('stage') ?? state.createForm.stage ?? 'analysis');
  const description = String(fd.get('description') ?? state.createForm.description ?? '').trim();
  const foldersRaw = String(fd.get('folders') ?? state.createForm.folders ?? '');
  const tagsRaw = String(fd.get('tags') ?? state.createForm.tags ?? '');
  const pinnedEl = formEl.querySelector('input[name="pinned"]');
  const pinned = pinnedEl ? Boolean(pinnedEl.checked) : Boolean(state.createForm.pinned);
  const createDirEl = formEl.querySelector('#rp-new-create-dir');
  const createDirInRoot = createDirEl ? Boolean(createDirEl.checked) : Boolean(state.createForm.createDirInRoot);

  const folders = foldersRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tags = tagsRaw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

  state.createSubmitting = true;
  render();

  const res = await callTool('rp_create_project', {
    name,
    stage,
    description,
    folders,
    tags,
    pinned,
    createDirInRoot,
  });

  state.createSubmitting = false;
  if (!res.ok || !res.structured?.project) {
    render();
    showToast('error', res.structured?.error || res.text || '创建科研项目失败');
    return;
  }

  const created = upsertProjectInList(res.structured.project);
  state.createModalOpen = false;
  state.createForm = DEFAULT_CREATE_FORM(state.researchRoots);
  showToast('success', `已创建项目：${created?.name || name}`);
  if (created?.id) {
    await Promise.all([
      selectProject(created.id),
      loadBootstrap({ silent: true }),
    ]);
  } else {
    await loadBootstrap({ silent: true });
    render();
  }
}

async function handleEditProjectSubmit(formEl) {
  if (state.editSubmitting || !state.activeProjectId) return;
  const fd = new FormData(formEl);
  const name = String(fd.get('name') ?? state.editForm.name ?? '').trim();
  if (!name) {
    showToast('error', '项目名称不能为空');
    return;
  }
  const stage = String(fd.get('stage') ?? state.editForm.stage ?? 'analysis');
  const description = String(fd.get('description') ?? state.editForm.description ?? '').trim();
  const tagsRaw = String(fd.get('tags') ?? state.editForm.tags ?? '');
  const tags = tagsRaw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);

  state.editSubmitting = true;
  render();

  const res = await callTool('rp_update_project', {
    projectId: state.activeProjectId,
    customName: name,
    name,
    stage,
    archived: stage === 'archived',
    description,
    tags,
  });

  state.editSubmitting = false;
  if (!res.ok || !res.structured?.project) {
    render();
    showToast('error', res.structured?.error || res.text || '保存项目信息失败');
    return;
  }

  upsertProjectInList(res.structured.project);
  state.editModalOpen = false;
  showToast('success', '项目信息已更新');
  render();
}

async function handleTogglePin(projectId) {
  const proj = (state.projects || []).find((p) => p.id === projectId)
    || (state.activeDetail?.project?.id === projectId ? state.activeDetail.project : null);
  if (!proj) return;
  const nextPinned = !proj.pinned;

  const res = await callTool('rp_update_project', {
    projectId,
    pinned: nextPinned,
  });
  if (!res.ok || !res.structured?.project) {
    showToast('error', res.structured?.error || res.text || '更新置顶状态失败');
    return;
  }
  upsertProjectInList(res.structured.project);
  if (Array.isArray(res.structured.pinnedOrder)) {
    state.pinnedOrder = res.structured.pinnedOrder.filter((id) => typeof id === 'string' && id);
  } else if (nextPinned) {
    if (!state.pinnedOrder.includes(projectId)) {
      state.pinnedOrder = [...state.pinnedOrder, projectId];
    }
  } else {
    state.pinnedOrder = state.pinnedOrder.filter((id) => id !== projectId);
  }
  showToast('success', nextPinned ? '已置顶到左侧项目树' : '已取消置顶');
  render();
}

async function handleToggleExpandProject(projectId) {
  if (!projectId) return;
  const exists = state.expandedProjectIds.includes(projectId);
  const nextExpanded = exists
    ? state.expandedProjectIds.filter((id) => id !== projectId)
    : [...state.expandedProjectIds, projectId];
  state.expandedProjectIds = nextExpanded;
  render();

  if (!exists) {
    const cache = state.sidebarConvsByProject[projectId];
    if (!cache || (!cache.loaded && !cache.loading)) {
      loadSidebarProjectConvs(projectId, { limit: 5, offset: 0, append: false });
    }
  }

  await persistUiState({ expandedProjectIds: nextExpanded });
}

async function handleReorderPinned(draggedId, targetId, insertAfter) {
  if (!draggedId || !targetId || draggedId === targetId) return;
  const root = getRootEl();
  const visiblePinnedIds = root
    ? Array.from(root.querySelectorAll('.rp-tree-project[data-pinned-project-id]'))
        .map((el) => el.dataset.pinnedProjectId)
        .filter(Boolean)
    : [];

  if (!visiblePinnedIds.includes(draggedId) || !visiblePinnedIds.includes(targetId)) {
    return;
  }

  const reorderedVisible = visiblePinnedIds.filter((id) => id !== draggedId);
  const targetIndex = reorderedVisible.indexOf(targetId);
  const insertIdx = insertAfter ? targetIndex + 1 : targetIndex;
  reorderedVisible.splice(insertIdx, 0, draggedId);

  const visibleSet = new Set(reorderedVisible);
  const otherOrder = (state.pinnedOrder || []).filter((id) => !visibleSet.has(id));
  const nextOrder = [...reorderedVisible, ...otherOrder];

  const prevOrder = state.pinnedOrder;
  state.pinnedOrder = nextOrder;
  render();

  const res = await persistUiState({ pinnedOrder: nextOrder });
  if (!res.ok) {
    state.pinnedOrder = prevOrder;
    render();
    showToast('error', res.structured?.error || res.text || '保存置顶排序失败');
  }
}

async function handleReorderProjectCards(draggedId, targetId, insertAfter) {
  if (!draggedId || !targetId || draggedId === targetId) return;
  const root = getRootEl();
  const visibleCardIds = root
    ? Array.from(root.querySelectorAll('[data-drag-card="true"][data-project-id]'))
        .map((el) => el.dataset.projectId)
        .filter(Boolean)
    : [];

  if (!visibleCardIds.includes(draggedId) || !visibleCardIds.includes(targetId)) {
    return;
  }

  const reorderedVisible = visibleCardIds.filter((id) => id !== draggedId);
  const targetIndex = reorderedVisible.indexOf(targetId);
  const insertIdx = insertAfter ? targetIndex + 1 : targetIndex;
  reorderedVisible.splice(insertIdx, 0, draggedId);

  const seen = new Set(reorderedVisible);
  const tailIds = [];
  for (const id of state.projectOrder || []) {
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id);
      tailIds.push(id);
    }
  }
  for (const p of state.projects || []) {
    if (p?.id && !seen.has(p.id)) {
      seen.add(p.id);
      tailIds.push(p.id);
    }
  }
  const nextProjectOrder = [...reorderedVisible, ...tailIds];

  const projectById = new Map((state.projects || []).map((p) => [p.id, p]));
  const draggedProj = projectById.get(draggedId);
  const targetProj = projectById.get(targetId);
  const bothPinned = Boolean(draggedProj?.pinned && targetProj?.pinned);

  let nextPinnedOrder = state.pinnedOrder;
  if (bothPinned) {
    const visiblePinnedIds = reorderedVisible.filter((id) => projectById.get(id)?.pinned);
    const visiblePinnedSet = new Set(visiblePinnedIds);
    const otherPinned = (state.pinnedOrder || []).filter((id) => !visiblePinnedSet.has(id));
    nextPinnedOrder = [...visiblePinnedIds, ...otherPinned];
  }

  const prevProjectOrder = state.projectOrder;
  const prevOverviewSort = state.overviewSort;
  const prevPinnedOrder = state.pinnedOrder;

  state.projectOrder = nextProjectOrder;
  state.overviewSort = 'manual';
  if (bothPinned) {
    state.pinnedOrder = nextPinnedOrder;
  }
  render();

  const patch = {
    projectOrder: nextProjectOrder,
    overviewSort: 'manual',
  };
  if (bothPinned) {
    patch.pinnedOrder = nextPinnedOrder;
  }

  const res = await persistUiState(patch);
  if (res.ok) {
    showToast('success', '已保存自定义排序');
  } else {
    state.projectOrder = prevProjectOrder;
    state.overviewSort = prevOverviewSort;
    state.pinnedOrder = prevPinnedOrder;
    render();
    showToast('error', res.structured?.error || res.text || '保存自定义排序失败');
  }
}

async function handleUpdateStage(stage) {
  if (!state.activeProjectId || !stage) return;
  const res = await callTool('rp_update_project', {
    projectId: state.activeProjectId,
    stage,
    archived: stage === 'archived',
  });
  if (!res.ok || !res.structured?.project) {
    render();
    showToast('error', res.structured?.error || res.text || '更新科研阶段失败');
    return;
  }
  upsertProjectInList(res.structured.project);
  showToast('success', '科研阶段已更新');
  render();
}

async function handleToggleArchive() {
  const proj = getActiveProject();
  if (!proj) return;
  const nextArchived = !proj.archived;
  const nextStage = nextArchived
    ? 'archived'
    : (proj.stage === 'archived' ? 'analysis' : proj.stage);

  const res = await callTool('rp_update_project', {
    projectId: proj.id,
    archived: nextArchived,
    stage: nextStage,
  });
  if (!res.ok || !res.structured?.project) {
    showToast('error', res.structured?.error || res.text || '操作失败');
    return;
  }
  upsertProjectInList(res.structured.project);
  showToast('success', nextArchived ? '已归档该项目' : '已恢复为活跃项目');
  render();
}

async function handleDeleteProject() {
  const projectId = state.activeProjectId;
  if (!projectId) return;
  const res = await callTool('rp_delete_custom_project', { projectId });
  if (!res.ok) {
    showToast('error', res.structured?.error || res.text || '删除项目失败');
    return;
  }
  state.projects = state.projects.filter((p) => p.id !== projectId);
  state.activeProjectId = null;
  state.activeDetail = null;
  state.confirmDeleteProject = false;
  state.view = 'overview';
  showToast('success', '已删除自定义科研项目');
  render();
}

async function handleBindNativeProject() {
  if (state.bindingNativeProject || !state.activeProjectId) return;
  const projectId = state.activeProjectId;
  state.bindingNativeProject = true;
  render();

  const res = await callTool('rp_bind_native_project', { projectId });
  state.bindingNativeProject = false;

  if (!res.ok || res.structured?.ok === false) {
    render();
    showToast('error', res.structured?.error || res.text || '登记原生项目失败');
    return;
  }

  if (res.structured?.project) {
    upsertProjectInList(res.structured.project);
  }
  if (res.structured?.seedConversation?.id) {
    state.highlightConvId = res.structured.seedConversation.id;
  }
  const toastLevel = res.structured?.sidebarPendingReload ? 'info' : 'success';
  const toastText =
    res.structured?.hint ||
    res.text ||
    '已登记为 Antigravity 原生项目（如左侧栏未自动出现，刷新或重启 Antigravity 即可看到）';
  showToast(toastLevel, toastText, 5500);
  render();
  const tasks = [
    loadProjectDetail(projectId, { preserveUi: true }),
    loadBootstrap({ silent: true }),
  ];
  if (state.expandedProjectIds.includes(projectId)) {
    tasks.push(loadSidebarProjectConvs(projectId, { limit: 5, offset: 0, append: false }));
  }
  await Promise.all(tasks);
}

async function handleSubmitComposer() {
  if (state.composerSubmitting || !state.activeProjectId) return;
  const prompt = (state.composer.prompt || '').trim();
  if (!prompt) {
    showToast('error', '请填写对话任务内容');
    return;
  }

  const targetProjectId = state.activeProjectId;
  state.composerSubmitting = true;
  state.optimisticConv = {
    projectId: targetProjectId,
    prompt,
    createdAt: Date.now(),
  };
  render();

  const res = await callTool('rp_create_conversation', {
    projectId: targetProjectId,
    prompt,
    model: state.composer.model ?? '',
    withSidecarPreviewHint: state.composer.withSidecarPreviewHint !== false,
    injectProjectContext: state.composer.injectProjectContext !== false,
  });

  state.composerSubmitting = false;
  state.optimisticConv = null;

  if (res.ok) {
    state.composer = {
      ...state.composer,
      prompt: '',
    };
    state.composerBridgeFallback = null;
    const createdConvId = res.structured?.conversation?.id || res.structured?.conversationId || null;
    if (createdConvId) {
      state.highlightConvId = createdConvId;
    }
    const hintMsg = res.structured?.openHint || res.text || '已创建项目对话，请在左侧原生项目栏打开继续';
    showToast('success', hintMsg, 5500);
    render();
    const tasks = [
      loadProjectDetail(targetProjectId, { preserveUi: true }),
      loadBootstrap({ silent: true }),
    ];
    if (state.expandedProjectIds.includes(targetProjectId)) {
      tasks.push(loadSidebarProjectConvs(targetProjectId, { limit: 5, offset: 0, append: false }));
    }
    await Promise.all(tasks);
    return;
  }

  if (res.structured?.composedPrompt) {
    state.composerBridgeFallback = res.structured;
    showToast('info', 'Sidecar 桥接未就绪，已生成可复制提示词');
  } else {
    showToast('error', res.structured?.error || res.text || '新建对话失败');
  }
  render();
}

async function handleDiscussPreviewFile() {
  const file = state.preview?.data?.file || state.preview?.file;
  if (!file?.path || !state.activeProjectId || state.preview.creatingConv) return;

  state.preview.creatingConv = true;
  state.preview.bridgeFallback = null;
  render();

  const res = await callTool('rp_create_conversation', {
    projectId: state.activeProjectId,
    focusFilePath: file.path,
    model: state.composer.model ?? '',
    withSidecarPreviewHint: true,
    injectProjectContext: state.composer.injectProjectContext !== false,
  });

  state.preview.creatingConv = false;
  if (res.ok) {
    state.preview.bridgeFallback = null;
    const createdConvId = res.structured?.conversation?.id || res.structured?.conversationId || null;
    if (createdConvId) {
      state.highlightConvId = createdConvId;
    }
    showToast('success', res.structured?.openHint || res.text || '已创建聚焦该文档的新对话', 5500);
    render();
    const tasks = [
      loadProjectDetail(state.activeProjectId, { preserveUi: true }),
      loadBootstrap({ silent: true }),
    ];
    if (state.expandedProjectIds.includes(state.activeProjectId)) {
      tasks.push(loadSidebarProjectConvs(state.activeProjectId, { limit: 5, offset: 0, append: false }));
    }
    await Promise.all(tasks);
    return;
  }

  if (res.structured?.composedPrompt) {
    state.preview.bridgeFallback = res.structured;
    showToast('info', 'Sidecar 桥接未就绪，已生成可复制提示词');
  } else {
    showToast('error', res.structured?.error || res.text || '创建讨论对话失败');
  }
  render();
}

async function handleSendPreviewToChat() {
  const file = state.preview?.data?.file || state.preview?.file;
  if (!file?.path || !appInstance || !state.hostCapabilities?.message || state.preview.sendingChat) {
    return;
  }
  const sidecarLink = getSidecarMarkdownLink(file);
  const label = file.name || basename(file.path) || '文档';
  state.preview.sendingChat = true;
  render();

  try {
    const result = await appInstance.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `请结合文档 **${label}** 继续讨论（路径：\`${file.path}\`）：\n${sidecarLink}`,
        },
      ],
    });
    state.preview.sendingChat = false;
    if (result?.isError) {
      showToast('error', '宿主拒绝发送消息到当前对话');
    } else {
      showToast('success', '已发送文档与 Sidecar Studio 链接到当前对话');
    }
  } catch (err) {
    state.preview.sendingChat = false;
    showToast('error', err instanceof Error ? err.message : '发送消息失败');
  }
  render();
}

async function handleManageProgress(params, { successToast = '', clearAddInput = false } = {}) {
  if (state.savingProgress || !state.activeProjectId) return;
  const projectId = state.activeProjectId;
  state.savingProgress = true;
  render();

  const res = await callTool('rp_manage_progress', {
    projectId,
    ...params,
  });

  state.savingProgress = false;
  if (!res.ok || res.structured?.ok === false || !res.structured?.progress) {
    render();
    showToast('error', res.structured?.error || res.text || '更新推进进度失败');
    return;
  }

  applyProgressUpdate(projectId, res.structured.progress);
  if (clearAddInput) {
    state.addingProgressStep = false;
    state.progressNewTitle = '';
  }
  if (successToast) {
    showToast('success', successToast);
  }
  render();
}

async function handleAddProgressStep() {
  if (state.savingProgress || !state.activeProjectId) return;
  const title = (state.progressNewTitle || '').trim();
  if (!title) {
    showToast('error', '请输入推进步骤标题');
    return;
  }
  await handleManageProgress(
    { action: 'add', title },
    { successToast: '已添加推进步骤', clearAddInput: true }
  );
}

async function handleSaveInstructions() {
  if (state.savingInstructions || !state.activeProjectId) return;
  state.savingInstructions = true;
  render();

  const res = await callTool('rp_save_instructions', {
    projectId: state.activeProjectId,
    content: state.instructionsDraft ?? '',
  });

  state.savingInstructions = false;
  if (!res.ok || !res.structured?.instructions) {
    render();
    showToast('error', res.structured?.error || res.text || '保存 AGENTS.md 失败');
    return;
  }

  if (state.activeDetail) {
    const nextInstructions = res.structured.instructions;
    const trimmedLen = (nextInstructions?.content || '').trim().length;
    state.activeDetail = {
      ...state.activeDetail,
      instructions: nextInstructions,
      contextSummary: state.activeDetail.contextSummary
        ? {
            ...state.activeDetail.contextSummary,
            hasInstructions: trimmedLen > 0,
            instructionsChars: trimmedLen,
          }
        : null,
    };
  }
  state.editingInstructions = false;
  showToast('success', '已保存 AGENTS.md 项目指令');
  render();
}

async function handleAddMemory() {
  if (state.savingMemory || !state.activeProjectId) return;
  const text = (state.memoryNewText || '').trim();
  if (!text) {
    showToast('error', '请输入记忆内容');
    return;
  }
  const tag = (state.memoryNewTag || '').trim() || '研究记录';

  state.savingMemory = true;
  render();

  const res = await callTool('rp_manage_memory', {
    projectId: state.activeProjectId,
    action: 'add',
    tag,
    text,
  });

  state.savingMemory = false;
  if (!res.ok || !res.structured?.memory) {
    render();
    showToast('error', res.structured?.error || res.text || '添加记忆失败');
    return;
  }

  if (state.activeDetail) {
    const nextMem = res.structured.memory;
    state.activeDetail = {
      ...state.activeDetail,
      memory: nextMem,
      contextSummary: state.activeDetail.contextSummary
        ? {
            ...state.activeDetail.contextSummary,
            memoryCount: Array.isArray(nextMem?.entries) ? nextMem.entries.length : 0,
          }
        : null,
    };
  }
  state.addingMemory = false;
  state.memoryNewTag = '';
  state.memoryNewText = '';
  showToast('success', '已添加科研记忆');
  render();
}

async function handleDeleteMemory(entryId) {
  if (!entryId || !state.activeProjectId) return;
  const res = await callTool('rp_manage_memory', {
    projectId: state.activeProjectId,
    action: 'remove',
    entryId,
  });
  if (!res.ok || !res.structured?.memory) {
    showToast('error', res.structured?.error || res.text || '删除记忆失败');
    return;
  }
  if (state.activeDetail) {
    const nextMem = res.structured.memory;
    state.activeDetail = {
      ...state.activeDetail,
      memory: nextMem,
      contextSummary: state.activeDetail.contextSummary
        ? {
            ...state.activeDetail.contextSummary,
            memoryCount: Array.isArray(nextMem?.entries) ? nextMem.entries.length : 0,
          }
        : null,
    };
  }
  state.confirmDeleteMemoryId = null;
  showToast('success', '已删除该条记忆');
  render();
}

async function handleSaveMemoryRaw() {
  if (state.savingMemory || !state.activeProjectId) return;
  state.savingMemory = true;
  render();

  const res = await callTool('rp_manage_memory', {
    projectId: state.activeProjectId,
    action: 'save_raw',
    rawContent: state.memoryRawDraft ?? '',
  });

  state.savingMemory = false;
  if (!res.ok || !res.structured?.memory) {
    render();
    showToast('error', res.structured?.error || res.text || '保存记忆原文失败');
    return;
  }

  if (state.activeDetail) {
    const nextMem = res.structured.memory;
    state.activeDetail = {
      ...state.activeDetail,
      memory: nextMem,
      contextSummary: state.activeDetail.contextSummary
        ? {
            ...state.activeDetail.contextSummary,
            memoryCount: Array.isArray(nextMem?.entries) ? nextMem.entries.length : 0,
          }
        : null,
    };
  }
  state.memoryRawMode = false;
  showToast('success', '已保存 research-memory.md');
  render();
}

async function handleAddFolder() {
  if (state.savingFolder || !state.activeProjectId) return;
  const folderPath = (state.newFolderPath || '').trim();
  if (!folderPath) {
    showToast('error', '请输入本地目录绝对路径');
    return;
  }

  state.savingFolder = true;
  render();

  const res = await callTool('rp_manage_folder', {
    projectId: state.activeProjectId,
    action: 'add',
    folderPath,
  });

  state.savingFolder = false;
  if (!res.ok) {
    render();
    showToast('error', res.structured?.error || res.text || '绑定目录失败');
    return;
  }

  state.addingFolder = false;
  state.newFolderPath = '';
  showToast('success', '已绑定额外本地目录');
  await Promise.all([
    loadProjectDetail(state.activeProjectId, { preserveUi: true }),
    loadBootstrap({ silent: true }),
  ]);
}

async function handleRemoveFolder(folderPath) {
  if (!folderPath || !state.activeProjectId) return;
  const res = await callTool('rp_manage_folder', {
    projectId: state.activeProjectId,
    action: 'remove',
    folderPath,
  });
  if (!res.ok) {
    showToast('error', res.structured?.error || res.text || '移除目录失败');
    return;
  }
  showToast('success', '已移除扩展目录');
  await Promise.all([
    loadProjectDetail(state.activeProjectId, { preserveUi: true }),
    loadBootstrap({ silent: true }),
  ]);
}

async function handleOpenRootsModal() {
  state.rootsModalOpen = true;
  state.newRootPath = '';
  render();
  document.getElementById('rp-new-root-path')?.focus();

  const res = await callTool('rp_manage_roots', { action: 'list' });
  if (res.ok && Array.isArray(res.structured?.researchRoots) && state.rootsModalOpen) {
    const prev = JSON.stringify(state.researchRoots || []);
    const next = JSON.stringify(res.structured.researchRoots);
    if (prev !== next) {
      state.researchRoots = res.structured.researchRoots;
      const inputEl = document.getElementById('rp-new-root-path');
      const hadFocus = document.activeElement === inputEl;
      const selStart = inputEl?.selectionStart;
      const selEnd = inputEl?.selectionEnd;
      if (hadFocus) {
        renderAndRestoreInputFocus('new-root-path', selStart, selEnd);
      } else {
        render();
      }
    }
  }
}

async function handleAddResearchRoot() {
  if (state.savingRoots) return;
  const rootPath = (state.newRootPath || '').trim();
  if (!rootPath) {
    showToast('error', '请输入科研课题根目录绝对路径');
    return;
  }

  state.savingRoots = true;
  render();

  const res = await callTool('rp_manage_roots', {
    action: 'add',
    rootPath,
  });

  state.savingRoots = false;
  if (!res.ok || res.structured?.ok === false) {
    render();
    showToast('error', res.structured?.error || res.text || '添加科研课题根目录失败');
    return;
  }

  if (Array.isArray(res.structured?.researchRoots)) {
    state.researchRoots = res.structured.researchRoots;
  }
  state.newRootPath = '';
  showToast('success', '已添加科研课题根目录并刷新列表');
  await loadBootstrap({ silent: true });
}

async function handleRemoveResearchRoot(rootPath) {
  if (!rootPath || state.savingRoots) return;
  state.savingRoots = true;
  render();

  const res = await callTool('rp_manage_roots', {
    action: 'remove',
    rootPath,
  });

  state.savingRoots = false;
  if (!res.ok || res.structured?.ok === false) {
    render();
    showToast('error', res.structured?.error || res.text || '移除科研课题根目录失败');
    return;
  }

  if (Array.isArray(res.structured?.researchRoots)) {
    state.researchRoots = res.structured.researchRoots;
  } else {
    state.researchRoots = (state.researchRoots || []).filter((p) => p !== rootPath);
  }
  showToast('success', '已移除科研课题根目录');
  await loadBootstrap({ silent: true });
}

async function handleResetResearchRoots() {
  if (state.savingRoots) return;
  state.savingRoots = true;
  render();

  const res = await callTool('rp_manage_roots', {
    action: 'reset',
  });

  state.savingRoots = false;
  if (!res.ok || res.structured?.ok === false) {
    render();
    showToast('error', res.structured?.error || res.text || '恢复默认根目录失败');
    return;
  }

  if (Array.isArray(res.structured?.researchRoots)) {
    state.researchRoots = res.structured.researchRoots;
  }
  showToast('success', '已恢复默认科研课题根目录');
  await loadBootstrap({ silent: true });
}

async function handleAction(el) {
  const action = el?.dataset?.action;
  if (!action) return;

  switch (action) {
    case 'toggle-sidebar': {
      const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 759;
      if (isNarrow) {
        state.mobileSidebarOpen = !state.mobileSidebarOpen;
      } else {
        state.sidebarCollapsed = !state.sidebarCollapsed;
      }
      render();
      return;
    }
    case 'go-overview':
      goOverview();
      return;
    case 'select-project':
      if (state.justDraggedUntil && Date.now() < state.justDraggedUntil) {
        return;
      }
      await selectProject(el.dataset.projectId);
      return;
    case 'open-project-conv':
      await selectProject(el.dataset.projectId, {
        highlightConvId: el.dataset.convId || null,
        fromSidebarConv: true,
      });
      return;
    case 'toggle-expand-project':
      await handleToggleExpandProject(el.dataset.projectId);
      return;
    case 'load-more-project-convs': {
      const pid = el.dataset.projectId;
      const offset = state.sidebarConvsByProject[pid]?.items?.length || 0;
      await loadSidebarProjectConvs(pid, { limit: 5, offset, append: true });
      return;
    }
    case 'reload-project-convs':
      await loadSidebarProjectConvs(el.dataset.projectId, { limit: 5, offset: 0, append: false });
      return;
    case 'toggle-sidebar-all':
      state.sidebarAllExpanded = !state.sidebarAllExpanded;
      render();
      return;
    case 'refresh-bootstrap':
      await loadBootstrap({ silent: false });
      return;
    case 'set-overview-scope':
      state.overviewScope = el.dataset.scope === 'native_other' ? 'native_other' : 'research';
      if (state.view !== 'overview') {
        state.view = 'overview';
        state.highlightConvId = null;
        resetDetailEditingState();
      }
      state.mobileSidebarOpen = false;
      render();
      return;
    case 'toggle-include-auxiliary':
      state.includeAuxiliary = !state.includeAuxiliary;
      await loadBootstrap({ silent: true });
      return;
    case 'set-overview-stage':
      state.overviewStage = el.dataset.stage || 'all';
      render();
      return;
    case 'open-roots-modal':
      await handleOpenRootsModal();
      return;
    case 'close-roots-modal':
      state.rootsModalOpen = false;
      render();
      return;
    case 'add-research-root':
      await handleAddResearchRoot();
      return;
    case 'remove-research-root':
      await handleRemoveResearchRoot(el.dataset.rootPath);
      return;
    case 'reset-research-roots':
      await handleResetResearchRoots();
      return;
    case 'open-create-modal':
      state.createForm = DEFAULT_CREATE_FORM(state.researchRoots);
      state.createModalOpen = true;
      render();
      document.getElementById('rp-new-name')?.focus();
      return;
    case 'close-create-modal':
      state.createModalOpen = false;
      render();
      return;
    case 'close-edit-modal':
      state.editModalOpen = false;
      render();
      return;
    case 'close-modal-backdrop':
      state.createModalOpen = false;
      state.editModalOpen = false;
      state.rootsModalOpen = false;
      render();
      return;
    case 'toggle-pin':
      await handleTogglePin(el.dataset.projectId || state.activeProjectId);
      return;
    case 'open-edit-modal': {
      const proj = getActiveProject();
      if (!proj) return;
      state.editForm = {
        name: proj.name || '',
        stage: proj.archived ? 'archived' : (proj.stage || 'analysis'),
        description: proj.description || '',
        tags: (proj.tags || []).join(', '),
      };
      state.editModalOpen = true;
      render();
      document.getElementById('rp-edit-name')?.focus();
      return;
    }
    case 'toggle-archive-project':
      await handleToggleArchive();
      return;
    case 'ask-delete-project':
      state.confirmDeleteProject = true;
      render();
      return;
    case 'cancel-delete-project':
      state.confirmDeleteProject = false;
      render();
      return;
    case 'confirm-delete-project':
      await handleDeleteProject();
      return;
    case 'submit-composer':
      await handleSubmitComposer();
      return;
    case 'bind-native-project':
      await handleBindNativeProject();
      return;
    case 'dismiss-bridge-fallback':
      state.composerBridgeFallback = null;
      render();
      return;
    case 'copy-bridge-prompt':
      await copyWithFallback(state.composerBridgeFallback?.composedPrompt || '', '已复制完整提示词');
      return;
    case 'set-output-tab':
      state.outputTab = el.dataset.tab === 'all' ? 'all' : 'deliverables';
      state.outputFilter = 'all';
      render();
      return;
    case 'toggle-mark-output':
      await handleToggleMarkOutput(el.dataset.filePath, el.dataset.marked === 'true');
      return;
    case 'set-output-filter':
      state.outputFilter = el.dataset.filter || 'all';
      render();
      return;
    case 'set-output-view':
      state.outputViewMode = el.dataset.mode === 'grid' ? 'grid' : 'strip';
      render();
      return;
    case 'focus-provenance-conv': {
      const cid = el.dataset.convId || null;
      if (!cid) return;
      closePreview();
      state.highlightConvId = cid;
      render();
      scrollHighlightedConversation();
      showToast('info', '已定位来源对话，请在左侧原生项目栏打开继续');
      return;
    }
    case 'open-preview':
      await openPreview(el.dataset.filePath);
      return;
    case 'copy-sidecar-link': {
      const file = findOutputFile(el.dataset.filePath);
      const link = getSidecarMarkdownLink(file);
      await copyWithFallback(link, '已复制 Sidecar Studio 链接');
      return;
    }
    case 'open-local-file':
      await openLocalFile(el.dataset.filePath, false);
      return;
    case 'reveal-local-file':
      await openLocalFile(el.dataset.filePath, true);
      return;
    case 'reveal-folder':
      await openLocalFile(el.dataset.folderPath, true);
      return;
    case 'toggle-progress-collapse':
      state.progressCollapsed = !state.progressCollapsed;
      render();
      return;
    case 'start-add-progress':
      state.progressCollapsed = false;
      state.addingProgressStep = true;
      render();
      getRootEl()?.querySelector('[data-input="progress-new-title"]')?.focus();
      return;
    case 'cancel-add-progress':
      state.addingProgressStep = false;
      state.progressNewTitle = '';
      render();
      return;
    case 'submit-add-progress':
      await handleAddProgressStep();
      return;
    case 'toggle-progress-step':
      if (!el.dataset.stepId) return;
      await handleManageProgress({ action: 'toggle', stepId: el.dataset.stepId });
      return;
    case 'move-progress-step':
      if (!el.dataset.stepId || !el.dataset.direction) return;
      await handleManageProgress({
        action: 'move',
        stepId: el.dataset.stepId,
        direction: el.dataset.direction,
      });
      return;
    case 'delete-progress-step':
      if (!el.dataset.stepId) return;
      await handleManageProgress(
        { action: 'delete', stepId: el.dataset.stepId },
        { successToast: '已删除推进步骤' }
      );
      return;
    case 'apply-progress-template':
      if (!el.dataset.templateId) return;
      await handleManageProgress(
        { action: 'apply_template', templateId: el.dataset.templateId },
        { successToast: '已套用科研进度模板' }
      );
      return;
    case 'sync-progress-conv':
      await handleManageProgress(
        { action: 'sync_from_conversation' },
        { successToast: '已同步最近对话的推进进度' }
      );
      return;
    case 'start-edit-instructions':
      state.editingInstructions = true;
      state.instructionsDraft = state.activeDetail?.instructions?.content || '';
      render();
      return;
    case 'cancel-edit-instructions':
      state.editingInstructions = false;
      state.instructionsDraft = '';
      render();
      return;
    case 'save-instructions':
      await handleSaveInstructions();
      return;
    case 'start-add-memory':
      state.addingMemory = true;
      state.memoryRawMode = false;
      render();
      return;
    case 'cancel-add-memory':
      state.addingMemory = false;
      state.memoryNewTag = '';
      state.memoryNewText = '';
      render();
      return;
    case 'submit-add-memory':
      await handleAddMemory();
      return;
    case 'ask-delete-memory':
      state.confirmDeleteMemoryId = el.dataset.entryId || null;
      render();
      return;
    case 'cancel-delete-memory':
      state.confirmDeleteMemoryId = null;
      render();
      return;
    case 'confirm-delete-memory':
      await handleDeleteMemory(el.dataset.entryId);
      return;
    case 'toggle-memory-raw': {
      const mem = state.activeDetail?.memory || {};
      state.memoryRawMode = !state.memoryRawMode;
      if (state.memoryRawMode) {
        state.memoryRawDraft = mem.rawContent ?? mem.rawMarkdown ?? mem.content ?? '';
        state.addingMemory = false;
      }
      render();
      return;
    }
    case 'save-memory-raw':
      await handleSaveMemoryRaw();
      return;
    case 'start-add-folder':
      state.addingFolder = true;
      render();
      return;
    case 'cancel-add-folder':
      state.addingFolder = false;
      state.newFolderPath = '';
      render();
      return;
    case 'submit-add-folder':
      await handleAddFolder();
      return;
    case 'remove-folder':
      await handleRemoveFolder(el.dataset.folderPath);
      return;
    case 'close-preview':
      closePreview();
      return;
    case 'toggle-preview-wide':
      state.preview = { ...state.preview, wide: !state.preview.wide };
      render();
      return;
    case 'select-preview-sheet':
      state.previewSheetIdx = Number(el.dataset.sheetIdx || 0);
      render();
      return;
    case 'set-preview-zoom':
      state.previewZoom = el.dataset.zoom || 'fit';
      render();
      return;
    case 'copy-preview-code':
      await copyWithFallback(state.preview?.data?.code ?? '', '已复制代码内容');
      return;
    case 'discuss-preview-file':
      await handleDiscussPreviewFile();
      return;
    case 'dismiss-preview-bridge-fallback':
      state.preview = { ...state.preview, bridgeFallback: null };
      render();
      return;
    case 'send-preview-to-chat':
      await handleSendPreviewToChat();
      return;
    case 'copy-text':
      await copyWithFallback(el.dataset.text || '', '已复制到剪贴板');
      return;
    case 'close-manual-copy':
      state.manualCopyText = '';
      render();
      return;
    default:
      break;
  }
}

function handleInputEvent(target) {
  const inputKey = target?.dataset?.input;
  if (inputKey) {
    const val = target.value ?? '';
    switch (inputKey) {
      case 'overview-search':
        state.overviewSearch = val;
        renderAndRestoreInputFocus('overview-search', target.selectionStart, target.selectionEnd);
        return;
      case 'conv-search':
        state.convSearch = val;
        renderAndRestoreInputFocus('conv-search', target.selectionStart, target.selectionEnd);
        return;
      case 'composer-prompt':
        state.composer.prompt = val;
        syncComposerSendButton();
        return;
      case 'progress-new-title':
        state.progressNewTitle = val;
        return;
      case 'instructions-draft':
        state.instructionsDraft = val;
        return;
      case 'memory-raw-draft':
        state.memoryRawDraft = val;
        return;
      case 'memory-new-tag':
        state.memoryNewTag = val;
        return;
      case 'memory-new-text':
        state.memoryNewText = val;
        return;
      case 'new-folder-path':
        state.newFolderPath = val;
        return;
      case 'new-root-path':
        state.newRootPath = val;
        return;
      default:
        return;
    }
  }

  const form = target?.closest?.('form[data-submit]');
  if (!form || !target.name) return;
  const submitType = form.dataset.submit;
  const targetObj = submitType === 'create-project-form'
    ? state.createForm
    : submitType === 'edit-project-form'
      ? state.editForm
      : null;
  if (!targetObj) return;
  targetObj[target.name] = target.type === 'checkbox' ? Boolean(target.checked) : target.value;
}

async function handleChangeEvent(target) {
  if (target?.dataset?.action === 'toggle-include-hidden') {
    state.includeHidden = Boolean(target.checked);
    await loadBootstrap({ silent: true });
    return;
  }

  const changeKey = target?.dataset?.change;
  if (changeKey) {
    switch (changeKey) {
      case 'set-overview-sort': {
        const nextSort = VALID_OVERVIEW_SORTS.has(target.value) ? target.value : 'recent';
        state.overviewSort = nextSort;
        render();
        const res = await persistUiState({ overviewSort: nextSort });
        if (!res.ok) {
          showToast('error', res.structured?.error || res.text || '保存排序方式失败');
        }
        return;
      }
      case 'composer-model':
        state.composerModelTouched = true;
        state.composer.model = target.value ?? '';
        render();
        return;
      case 'composer-sidecar-hint':
        state.composer.withSidecarPreviewHint = Boolean(target.checked);
        return;
      case 'composer-inject-context':
        state.composer.injectProjectContext = Boolean(target.checked);
        render();
        return;
      case 'update-project-stage':
        await handleUpdateStage(target.value);
        return;
      default:
        return;
    }
  }

  const form = target?.closest?.('form[data-submit]');
  if (!form || !target.name) return;
  const submitType = form.dataset.submit;
  const targetObj = submitType === 'create-project-form'
    ? state.createForm
    : submitType === 'edit-project-form'
      ? state.editForm
      : null;
  if (!targetObj) return;
  targetObj[target.name] = target.type === 'checkbox' ? Boolean(target.checked) : target.value;
}

function bindEvents() {
  const root = getRootEl();
  if (!root) return;

  root.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (state.mobileSidebarOpen && !target.closest('.rp-sidebar') && !target.closest('[data-action="toggle-sidebar"]')) {
      state.mobileSidebarOpen = false;
      render();
      return;
    }

    const actionEl = target.closest('[data-action]');
    if (!actionEl) return;

    if (
      actionEl.dataset.action === 'select-project'
      && state.justDraggedUntil
      && Date.now() < state.justDraggedUntil
    ) {
      return;
    }

    if (actionEl.dataset.action === 'toggle-include-hidden' && target.tagName === 'INPUT') {
      return;
    }

    const stopEl = target.closest('[data-stop-prop="true"]');
    if (stopEl && stopEl !== actionEl && actionEl.contains(stopEl)) {
      return;
    }

    handleAction(actionEl);
  });

  root.addEventListener('input', (e) => {
    if (e.target instanceof Element) {
      handleInputEvent(e.target);
    }
  });

  root.addEventListener('search', (e) => {
    if (e.target instanceof Element && e.target.dataset?.input) {
      handleInputEvent(e.target);
    }
  });

  root.addEventListener('change', (e) => {
    if (e.target instanceof Element) {
      handleChangeEvent(e.target);
    }
  });

  root.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitType = form.dataset.submit;
    if (!submitType) return;
    e.preventDefault();
    if (submitType === 'create-project-form') {
      handleCreateProjectSubmit(form);
    } else if (submitType === 'edit-project-form') {
      handleEditProjectSubmit(form);
    }
  });

  root.addEventListener('keydown', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (target.dataset?.input === 'composer-prompt') {
      if (
        e.key === 'Enter'
        && !e.shiftKey
        && !e.ctrlKey
        && !e.metaKey
        && !e.altKey
        && !e.isComposing
        && e.keyCode !== 229
      ) {
        e.preventDefault();
        handleSubmitComposer();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        handleSubmitComposer();
        return;
      }
    }
    if (target.dataset?.input === 'progress-new-title') {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        handleAddProgressStep();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        state.addingProgressStep = false;
        state.progressNewTitle = '';
        render();
        return;
      }
    }
    if (e.key === 'Enter' && target.dataset?.input === 'new-root-path' && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleAddResearchRoot();
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && target.dataset?.action) {
      const tag = target.tagName;
      if (tag !== 'BUTTON' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && tag !== 'A') {
        e.preventDefault();
        handleAction(target);
      }
    }
  });

  function clearPinnedDragClasses() {
    root.querySelectorAll('.rp-tree-project.is-dragging, .rp-tree-project.drag-over-before, .rp-tree-project.drag-over-after')
      .forEach((node) => {
        node.classList.remove('is-dragging', 'drag-over-before', 'drag-over-after');
      });
  }

  function clearCardDragClasses() {
    root.querySelectorAll('[data-drag-card="true"].is-dragging, [data-drag-card="true"].drag-over-before, [data-drag-card="true"].drag-over-after')
      .forEach((node) => {
        node.classList.remove('is-dragging', 'drag-over-before', 'drag-over-after');
      });
  }

  root.addEventListener('dragstart', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    const pinnedItem = target.closest('.rp-tree-project[data-pinned-project-id]');
    if (pinnedItem) {
      const pid = pinnedItem.dataset.pinnedProjectId;
      if (!pid) return;
      draggingCardId = null;
      draggingPinnedId = pid;
      pinnedItem.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try {
          e.dataTransfer.setData('text/plain', pid);
        } catch {
          // ignore sandboxed dataTransfer errors
        }
      }
      return;
    }

    const card = target.closest('[data-drag-card="true"]');
    if (card) {
      const cid = card.dataset.projectId;
      if (!cid) return;
      draggingPinnedId = null;
      draggingCardId = cid;
      card.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try {
          e.dataTransfer.setData('text/plain', cid);
        } catch {
          // ignore sandboxed dataTransfer errors
        }
      }
    }
  });

  root.addEventListener('dragover', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (draggingPinnedId) {
      const item = target.closest('.rp-tree-project[data-pinned-project-id]');
      if (!item) return;
      const targetId = item.dataset.pinnedProjectId;
      if (!targetId || targetId === draggingPinnedId) {
        root.querySelectorAll('.rp-tree-project.drag-over-before, .rp-tree-project.drag-over-after')
          .forEach((node) => node.classList.remove('drag-over-before', 'drag-over-after'));
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'move';
      }
      const rect = item.getBoundingClientRect();
      const after = (e.clientY - rect.top) > rect.height / 2;
      root.querySelectorAll('.rp-tree-project.drag-over-before, .rp-tree-project.drag-over-after')
        .forEach((node) => {
          if (node !== item) {
            node.classList.remove('drag-over-before', 'drag-over-after');
          }
        });
      item.classList.toggle('drag-over-before', !after);
      item.classList.toggle('drag-over-after', after);
      return;
    }

    if (draggingCardId) {
      const card = target.closest('[data-drag-card="true"]');
      if (!card) return;
      const targetId = card.dataset.projectId;
      if (!targetId || targetId === draggingCardId) {
        root.querySelectorAll('[data-drag-card="true"].drag-over-before, [data-drag-card="true"].drag-over-after')
          .forEach((node) => node.classList.remove('drag-over-before', 'drag-over-after'));
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'move';
      }
      const rect = card.getBoundingClientRect();
      const parentRect = card.parentElement?.getBoundingClientRect();
      const isMultiCol = Boolean(parentRect && parentRect.width > rect.width * 1.4);
      const after = isMultiCol
        ? (e.clientX - rect.left) > rect.width / 2
        : (e.clientY - rect.top) > rect.height / 2;
      root.querySelectorAll('[data-drag-card="true"].drag-over-before, [data-drag-card="true"].drag-over-after')
        .forEach((node) => {
          if (node !== card) {
            node.classList.remove('drag-over-before', 'drag-over-after');
          }
        });
      card.classList.toggle('drag-over-before', !after);
      card.classList.toggle('drag-over-after', after);
    }
  });

  root.addEventListener('dragleave', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (draggingPinnedId) {
      const item = target.closest('.rp-tree-project[data-pinned-project-id]');
      if (!item) return;
      const related = e.relatedTarget;
      if (related instanceof Node && item.contains(related)) return;
      item.classList.remove('drag-over-before', 'drag-over-after');
      return;
    }

    if (draggingCardId) {
      const card = target.closest('[data-drag-card="true"]');
      if (!card) return;
      const related = e.relatedTarget;
      if (related instanceof Node && card.contains(related)) return;
      card.classList.remove('drag-over-before', 'drag-over-after');
    }
  });

  root.addEventListener('drop', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    if (draggingPinnedId) {
      const item = target.closest('.rp-tree-project[data-pinned-project-id]');
      const draggedId = draggingPinnedId;
      draggingPinnedId = null;
      state.justDraggedUntil = Date.now() + 250;
      if (!item) {
        clearPinnedDragClasses();
        return;
      }
      e.preventDefault();
      const targetId = item.dataset.pinnedProjectId;
      const insertAfter = item.classList.contains('drag-over-after');
      clearPinnedDragClasses();
      if (targetId && targetId !== draggedId) {
        handleReorderPinned(draggedId, targetId, insertAfter);
      }
      return;
    }

    if (draggingCardId) {
      const card = target.closest('[data-drag-card="true"]');
      const draggedId = draggingCardId;
      draggingCardId = null;
      state.justDraggedUntil = Date.now() + 250;
      if (!card) {
        clearCardDragClasses();
        return;
      }
      e.preventDefault();
      const targetId = card.dataset.projectId;
      const insertAfter = card.classList.contains('drag-over-after');
      clearCardDragClasses();
      if (targetId && targetId !== draggedId) {
        handleReorderProjectCards(draggedId, targetId, insertAfter);
      }
    }
  });

  root.addEventListener('dragend', () => {
    if (draggingPinnedId || draggingCardId) {
      state.justDraggedUntil = Date.now() + 250;
    }
    draggingPinnedId = null;
    draggingCardId = null;
    clearPinnedDragClasses();
    clearCardDragClasses();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (state.manualCopyText) {
      state.manualCopyText = '';
      render();
    } else if (state.rootsModalOpen) {
      state.rootsModalOpen = false;
      render();
    } else if (state.createModalOpen) {
      state.createModalOpen = false;
      render();
    } else if (state.editModalOpen) {
      state.editModalOpen = false;
      render();
    } else if (state.preview?.open) {
      closePreview();
    } else if (state.mobileSidebarOpen) {
      state.mobileSidebarOpen = false;
      render();
    } else if (state.addingProgressStep) {
      state.addingProgressStep = false;
      state.progressNewTitle = '';
      render();
    }
  });
}

async function init() {
  render();
  bindEvents();

  const app = new App(
    { name: 'antigravity-research-projects', version: '1.1.0' },
    {}
  );
  appInstance = app;

  app.ontoolinput = (params) => {
    const args = params?.arguments || {};
    if (typeof args.filterStage === 'string' && args.filterStage) {
      state.overviewStage = args.filterStage;
    }
    if (typeof args.projectId === 'string' && args.projectId) {
      pendingInitialProjectId = args.projectId;
    }
    render();
  };

  app.ontoolresult = (result) => {
    const data = result?.structuredContent;
    if (!data || typeof data !== 'object') return;
    if (typeof data.filterStage === 'string' && data.filterStage) {
      state.overviewStage = data.filterStage;
    }
    if (typeof data.initialProjectId === 'string' && data.initialProjectId) {
      pendingInitialProjectId = data.initialProjectId;
    }
    if (Array.isArray(data.projects)) {
      applyBootstrapData(data);
      render();
      ensureExpandedPinnedConvsLoaded();
      if (pendingInitialProjectId && state.connected) {
        const targetId = pendingInitialProjectId;
        pendingInitialProjectId = null;
        selectProject(targetId);
      }
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  try {
    await app.connect();
    state.connected = true;
    state.hostCapabilities = app.getHostCapabilities() || {};
    applyHostContext(app.getHostContext());
    await loadBootstrap({ silent: true });
  } catch (err) {
    state.loadingBootstrap = false;
    render();
    showToast('error', `连接 MCP 宿主失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

init();
