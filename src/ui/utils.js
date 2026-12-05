import DOMPurify from 'dompurify';

let cachedPurifier = null;

function getPurifier() {
  if (cachedPurifier) return cachedPurifier;
  if (DOMPurify && typeof DOMPurify.sanitize === 'function') {
    cachedPurifier = DOMPurify;
  } else if (typeof DOMPurify === 'function' && typeof window !== 'undefined') {
    cachedPurifier = DOMPurify(window);
  }
  return cachedPurifier;
}

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHtml(rawHtml) {
  const html = rawHtml === null || rawHtml === undefined ? '' : String(rawHtml);
  const purifier = getPurifier();
  if (!purifier) {
    return `<pre>${escapeHtml(html)}</pre>`;
  }
  return purifier.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'style',
      'link',
      'meta',
      'base',
      'svg',
      'math',
    ],
    FORBID_ATTR: [
      'onerror',
      'onload',
      'onclick',
      'onmouseover',
      'onfocus',
      'onblur',
      'style',
      'srcdoc',
      'formaction',
    ],
    ALLOW_DATA_ATTR: false,
  });
}

export const STAGES = [
  { id: 'ideation', label: '构思', en: 'Ideation', colorClass: 'stage-ideation' },
  { id: 'analysis', label: '数据分析', en: 'Analysis', colorClass: 'stage-analysis' },
  { id: 'writing', label: '撰稿', en: 'Writing', colorClass: 'stage-writing' },
  { id: 'revision', label: '投稿返修', en: 'Revision', colorClass: 'stage-revision' },
  { id: 'archived', label: '已归档', en: 'Archived', colorClass: 'stage-archived' },
];

export const STAGE_MAP = Object.fromEntries(STAGES.map((s) => [s.id, s]));

export function getStageMeta(stageId, archived = false) {
  if (archived || stageId === 'archived') return STAGE_MAP.archived;
  return STAGE_MAP[stageId] || STAGE_MAP.analysis;
}

export const OUTPUT_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'docx', label: 'Word' },
  { id: 'spreadsheet', label: '表格' },
  { id: 'pptx', label: 'PPT' },
  { id: 'pdf', label: 'PDF' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'image', label: '图片' },
];

export function classifyFile(fileOrName, explicitCategory) {
  const name = typeof fileOrName === 'string'
    ? fileOrName
    : (fileOrName?.name || fileOrName?.fileName || fileOrName?.path || '');
  const extMatch = String(name).toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  const cat = String(explicitCategory || '').toLowerCase();

  if (ext === 'docx' || ext === 'doc' || cat === 'word' || cat === 'docx') {
    return { group: 'docx', badge: ext === 'doc' ? 'DOC' : 'DOCX', badgeClass: 'ft-docx', icon: 'file-doc' };
  }
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv' || ext === 'tsv' || cat === 'sheet' || cat === 'spreadsheet' || cat === 'excel' || cat === 'table') {
    return {
      group: 'spreadsheet',
      badge: ext ? ext.toUpperCase() : 'XLSX',
      badgeClass: 'ft-xlsx',
      icon: 'file-sheet',
    };
  }
  if (ext === 'pptx' || ext === 'ppt' || cat === 'pptx' || cat === 'ppt' || cat === 'slides') {
    return { group: 'pptx', badge: ext === 'ppt' ? 'PPT' : 'PPTX', badgeClass: 'ft-pptx', icon: 'file-ppt' };
  }
  if (ext === 'pdf' || cat === 'pdf') {
    return { group: 'pdf', badge: 'PDF', badgeClass: 'ft-pdf', icon: 'file-pdf' };
  }
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx' || cat === 'markdown' || cat === 'md') {
    return { group: 'markdown', badge: 'MD', badgeClass: 'ft-md', icon: 'file-md' };
  }
  if (['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif', 'bmp', 'tif', 'tiff'].includes(ext) || cat === 'image') {
    return { group: 'image', badge: ext ? ext.toUpperCase() : 'IMG', badgeClass: 'ft-img', icon: 'file-img' };
  }
  return {
    group: 'code',
    badge: ext ? ext.toUpperCase().slice(0, 5) : 'FILE',
    badgeClass: 'ft-code',
    icon: 'file-code',
  };
}

export function formatRelativeTime(value) {
  if (!value) return '暂无动态';
  const ts = typeof value === 'number'
    ? (value < 1e12 ? value * 1000 : value)
    : Date.parse(value);
  if (!Number.isFinite(ts) || ts <= 0) return '暂无动态';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / (86400 * 7))} 周前`;
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const nowYear = new Date().getFullYear();
  return y === nowYear ? `${m}-${day}` : `${y}-${m}-${day}`;
}

export function formatDateTime(value) {
  if (!value) return '';
  const ts = typeof value === 'number'
    ? (value < 1e12 ? value * 1000 : value)
    : Date.parse(value);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '';
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function basename(filePath) {
  if (!filePath) return '';
  const clean = String(filePath).replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function encodeSidecarPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  return normalized
    .split('/')
    .map((segment) => (
      segment === ''
        ? ''
        : encodeURIComponent(segment)
            .replace(/\(/g, '%28')
            .replace(/\)/g, '%29')
            .replace(/'/g, '%27')
            .replace(/!/g, '%21')
            .replace(/\*/g, '%2A')
    ))
    .join('/');
}

export function buildSidecarMarkdownLink(filePath, fileName) {
  if (!filePath) return '';
  const label = fileName || basename(filePath) || '文档';
  const encoded = encodeSidecarPath(filePath);
  return `[在 Sidecar Studio 中打开 ${label}](sidecar://antigravity-sidecar-studio/studio/?file=${encoded})`;
}

export function getSidecarMarkdownLink(file) {
  if (!file) return '';
  if (file.sidecarMarkdownLink) return file.sidecarMarkdownLink;
  return buildSidecarMarkdownLink(file.path || file.filePath, file.name || file.fileName);
}

export function getTimestamp(value) {
  if (!value) return 0;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeFolder(folder, idx = 0) {
  if (typeof folder === 'string') {
    return {
      path: folder,
      name: basename(folder),
      source: 'extra',
      isNative: false,
      isResearchDir: false,
      exists: true,
      gitBranch: '',
      isPrimary: idx === 0,
    };
  }
  const p = folder?.path || folder?.folderPath || folder?.dir || '';
  const isNative = Boolean(folder?.isNative || folder?.native);
  const isResearchDir = Boolean(folder?.isResearchDir || folder?.source === 'research_dir');
  const source = folder?.source || (isNative ? 'native' : isResearchDir ? 'research_dir' : 'extra');
  return {
    path: p,
    name: folder?.name || folder?.label || basename(p),
    source,
    isNative: source === 'native' || isNative,
    isResearchDir: Boolean(folder?.isResearchDir || source === 'research_dir'),
    exists: folder?.exists !== false,
    gitBranch: folder?.gitBranch || folder?.defaultBranch || folder?.branch || '',
    isPrimary: Boolean(folder?.isPrimary ?? idx === 0),
  };
}

export function getProjectSourceBadge(project) {
  const source = project?.source || (project?.isNative ? 'native' : 'custom');
  if (source === 'research_dir') {
    const linkedCount = Array.isArray(project?.linkedNativeProjectIds)
      ? project.linkedNativeProjectIds.length
      : 0;
    if (linkedCount > 0) {
      return { label: '课题 · 已关联原生', className: 'research-linked' };
    }
    return { label: '课题目录', className: 'research' };
  }
  if (source === 'native') {
    return { label: '原生', className: 'native' };
  }
  return { label: '自定义', className: '' };
}

export function normalizeProject(raw) {
  if (!raw) return null;
  const id = raw.id || raw.projectId || '';
  const folders = Array.isArray(raw.folders)
    ? raw.folders.map((f, idx) => normalizeFolder(f, idx)).filter((f) => f.path)
    : (raw.primaryFolder ? [normalizeFolder(raw.primaryFolder, 0)] : []);
  const source = raw.source || (raw.isNative || raw.native ? 'native' : 'custom');
  const scope = raw.scope || ((raw.isSystemProject || raw.isSystem) ? 'system' : 'research');
  const isAuxiliaryDir = Boolean(raw.isAuxiliaryDir);
  const linkedNativeProjectIds = Array.isArray(raw.linkedNativeProjectIds)
    ? raw.linkedNativeProjectIds
    : [];
  const recentConversations = Array.isArray(raw.recentConversations)
    ? raw.recentConversations
    : (Array.isArray(raw.conversations) ? raw.conversations : []);
  const updatedAt = raw.updatedAt || raw.lastActiveAt || raw.lastActivityAt || raw.modifiedAt || null;
  const rawProgressSummary = raw.progressSummary && typeof raw.progressSummary === 'object'
    ? {
        total: Number(raw.progressSummary.total || 0),
        done: Number(raw.progressSummary.done || 0),
        inProgress: Number(raw.progressSummary.inProgress || 0),
        percent: Number(raw.progressSummary.percent || 0),
        currentStepTitle: String(raw.progressSummary.currentStepTitle || ''),
      }
    : null;

  return {
    ...raw,
    id,
    name: raw.name || raw.title || basename(folders[0]?.path) || '未命名科研项目',
    description: raw.description || '',
    stage: raw.archived ? 'archived' : (raw.stage || 'analysis'),
    archived: Boolean(raw.archived || raw.stage === 'archived'),
    pinned: Boolean(raw.pinned),
    scope,
    source,
    isNative: source === 'native',
    isResearchDir: source === 'research_dir',
    isCustom: source === 'custom',
    isAuxiliaryDir,
    linkedNativeProjectIds,
    hidden: Boolean(raw.hidden || raw.isSystem || raw.isSystemProject || scope === 'system'),
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    folders,
    primaryFolder: folders[0] || null,
    conversationCount: Number.isFinite(Number(raw.conversationCount))
      ? Number(raw.conversationCount)
      : recentConversations.length,
    outputCount: Number.isFinite(Number(raw.outputCount)) ? Number(raw.outputCount) : null,
    recentConversations,
    progressSummary: rawProgressSummary,
    latestSummary: raw.latestSummary || raw.summary || recentConversations[0]?.title || '',
    updatedAt,
    updatedTs: getTimestamp(updatedAt),
  };
}

export function getOutputSourceMeta(file) {
  if (!file) return { label: '自动识别', className: 'source-auto' };
  if (file.isManual || file.source === 'manual') {
    return { label: '手动成品', className: 'source-manual' };
  }
  if (
    file.source === 'declared'
    || (file.provenance && (file.provenance.conversationId || file.provenance.conversationTitle))
  ) {
    return { label: '来自对话', className: 'source-conv' };
  }
  return { label: '自动识别', className: 'source-auto' };
}

export function normalizeOutputFile(raw) {
  if (!raw) return null;
  const filePath = raw.path || raw.filePath || '';
  const name = raw.name || raw.fileName || basename(filePath);
  const meta = classifyFile(name, raw.category || raw.type);
  const modifiedAt = raw.modifiedAt || raw.mtimeIso || raw.mtimeMs || raw.mtime || raw.updatedAt || null;
  const sourceDir = raw.sourceDirName || raw.folderName || (raw.sourceDir ? basename(raw.sourceDir) : '') || basename(filePath.replace(/[\\/][^\\/]+$/, ''));
  const isManual = Boolean(raw.isManual || raw.source === 'manual');
  const source = raw.source || (isManual ? 'manual' : 'observed');
  const provenance = raw.provenance && typeof raw.provenance === 'object'
    ? {
        conversationId: raw.provenance.conversationId || '',
        conversationTitle: raw.provenance.conversationTitle || '',
        updatedAt: raw.provenance.updatedAt || null,
      }
    : ((raw.conversationId || raw.conversationTitle)
        ? {
            conversationId: raw.conversationId || '',
            conversationTitle: raw.conversationTitle || '',
            updatedAt: raw.updatedAt || null,
          }
        : null);
  const versionCount = Number.isFinite(Number(raw.versionCount)) && Number(raw.versionCount) > 0
    ? Number(raw.versionCount)
    : 1;
  const previousVersions = Array.isArray(raw.previousVersions) ? raw.previousVersions : [];
  const relPath = raw.relPath || raw.relativePath || '';

  return {
    ...raw,
    path: filePath,
    name,
    title: raw.title || '',
    ext: raw.ext || (name.includes('.') ? name.split('.').pop().toLowerCase() : ''),
    group: meta.group,
    badge: meta.badge,
    badgeClass: meta.badgeClass,
    icon: meta.icon,
    size: raw.size ?? raw.sizeBytes ?? null,
    modifiedAt,
    modifiedTs: getTimestamp(modifiedAt),
    sourceDirName: sourceDir,
    relPath,
    relativePath: relPath,
    source,
    isManual,
    provenance,
    deliveryState: raw.deliveryState || 'verified',
    versionCount,
    previousVersions,
    sidecarMarkdownLink: getSidecarMarkdownLink({ ...raw, path: filePath, name }),
  };
}

export function normalizeConversation(raw) {
  if (!raw) return null;
  const id = raw.id || raw.conversationId || raw.cascadeId || '';
  const updatedAt = raw.updatedAt || raw.lastModifiedTime || raw.modifiedAt || raw.createdAt || null;
  const rawOutputs = Array.isArray(raw.outputs)
    ? raw.outputs
    : (Array.isArray(raw.artifacts) ? raw.artifacts : (Array.isArray(raw.files) ? raw.files : []));
  const outputs = rawOutputs
    .map((f) => (typeof f === 'string' ? normalizeOutputFile({ path: f }) : normalizeOutputFile(f)))
    .filter((f) => f && f.path);

  const hasDeliverables = Array.isArray(raw.deliverables);
  const deliverables = hasDeliverables
    ? raw.deliverables
        .map((f) => (typeof f === 'string' ? normalizeOutputFile({ path: f }) : normalizeOutputFile(f)))
        .filter((f) => f && f.path)
    : null;
  const deliverableCount = Number.isFinite(Number(raw.deliverableCount))
    ? Number(raw.deliverableCount)
    : (deliverables ? deliverables.length : outputs.length);
  const projectId = String(raw.projectId || '');
  const status = String(raw.status || '');
  const notFullyIdle = Boolean(raw.notFullyIdle);
  const isOutsideProject = projectId === 'outside-of-project' || projectId === '__standalone__';
  const isRunning = notFullyIdle || status.includes('RUNNING');

  return {
    ...raw,
    id,
    projectId,
    status,
    notFullyIdle,
    isOutsideProject,
    isRunning,
    title: raw.title || raw.name || '未命名对话',
    summary: raw.summary || raw.snippet || raw.preview || '',
    updatedAt,
    updatedTs: getTimestamp(updatedAt),
    stepCount: Number.isFinite(Number(raw.stepCount)) ? Number(raw.stepCount) : null,
    outputs,
    deliverables,
    deliverableCount,
  };
}

export async function copyToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

const ICONS = {
  'folder': '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.1a1.5 1.5 0 0 1 1.15.54l.9 1.06c.28.34.7.54 1.15.54H19.5A1.5 1.5 0 0 1 21 8.64v8.86A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11Z"/>',
  'folder-open': '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l1.4 1.6a1.5 1.5 0 0 0 1.13.5H18.5A1.5 1.5 0 0 1 20 8.6V10H5.6a1.5 1.5 0 0 0-1.44 1.09L3 15V6.5Z"/><path d="M4.16 11.09A1.5 1.5 0 0 1 5.6 10h14.75a1 1 0 0 1 .96 1.28l-1.7 6A1.5 1.5 0 0 1 18.17 18.5H4.5A1.5 1.5 0 0 1 3 17v-1.8l1.16-4.11Z"/>',
  'grid': '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  'plus': '<path d="M12 5v14M5 12h14"/>',
  'refresh': '<path d="M20 11a8 8 0 1 0-2.3 5.66"/><path d="M20 4v7h-7"/>',
  'pin': '<path d="M15 4.5 19.5 9l-2 2-1.2-.3-3.1 3.1.4 2.7-1.6 1.6-3.2-3.2L4.5 19.5l4.6-4.3-3.2-3.2 1.6-1.6 2.7.4 3.1-3.1-.3-1.2 2-2Z"/>',
  'search': '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-up': '<path d="m18 15-6-6-6 6"/>',
  'chevron-left': '<path d="m15 6-6 6 6 6"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  'sidebar': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  'chat': '<path d="M5 18.5 4 21l3.6-1.1A8.5 8.5 0 1 0 4 12.5c0 2.1.8 4.1 1 6Z"/>',
  'send': '<path d="M20.5 3.5 10 14"/><path d="m20.5 3.5-6.8 17-3.7-6.5-6.5-3.7 17-6.8Z"/>',
  'sparkle': '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M18.5 16l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z"/>',
  'close': '<path d="M6 6l12 12M18 6 6 18"/>',
  'expand': '<path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6"/>',
  'shrink': '<path d="M14 10h6V4M10 14H4v6M20 4l-6 6M4 20l6-6"/>',
  'copy': '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  'check': '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  'external': '<path d="M14 4h6v6"/><path d="M10 14 20 4"/><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>',
  'eye': '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.75"/>',
  'edit': '<path d="M16.5 4.5 19.5 7.5 8 19H5v-3L16.5 4.5Z"/>',
  'trash': '<path d="M4.5 7h15"/><path d="M9.5 7V4.8c0-.44.36-.8.8-.8h3.4c.44 0 .8.36.8.8V7"/><path d="M6.5 7l.8 12.2a1.5 1.5 0 0 0 1.5 1.3h6.4a1.5 1.5 0 0 0 1.5-1.3L17.5 7"/>',
  'archive': '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V8"/><path d="M10 12h4"/>',
  'clock': '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v4.8l3.2 2"/>',
  'git': '<circle cx="6.5" cy="6" r="2"/><circle cx="6.5" cy="18" r="2"/><circle cx="17.5" cy="8.5" r="2"/><path d="M6.5 8v8"/><path d="M17.5 10.5c0 3.5-2.5 4.5-6 4.5H6.5"/>',
  'book': '<path d="M4.5 5.5A2.5 2.5 0 0 1 7 3h12.5v16H7a2.5 2.5 0 0 0-2.5 2.5V5.5Z"/><path d="M4.5 19A2 2 0 0 1 6.5 17H19.5"/>',
  'brain': '<path d="M9.5 4.5a3 3 0 0 0-5.3 2 3 3 0 0 0-.7 5.5 3 3 0 0 0 2 5.2A2.8 2.8 0 0 0 9.5 19V4.5Z"/><path d="M14.5 4.5a3 3 0 0 1 5.3 2 3 3 0 0 1 .7 5.5 3 3 0 0 1-2 5.2A2.8 2.8 0 0 1 14.5 19V4.5Z"/><path d="M12 4.5v15"/>',
  'file-doc': '<path d="M6 3.5h8l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4"/><path d="M8.5 12h7M8.5 15.5h5"/>',
  'file-sheet': '<path d="M6 3.5h8l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4"/><rect x="8" y="11" width="8" height="6.5" rx="0.5"/><path d="M8 14.2h8M12 11v6.5"/>',
  'file-ppt': '<path d="M6 3.5h8l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4"/><rect x="8" y="11" width="8" height="5.5" rx="0.8"/><path d="M12 16.5V19"/>',
  'file-pdf': '<path d="M6 3.5h8l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4"/><path d="M8.5 15.5c1.5-2.5 3.5-3.5 7-2.5"/>',
  'file-md': '<path d="M6 3.5h8l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4"/><path d="M8 16.5v-4l2 2 2-2v4M15.5 12.5v4m-1.5-1.5 1.5 1.5 1.5-1.5"/>',
  'file-img': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.5"/><path d="m20 15.5-4.5-4.5L6.5 19.5"/>',
  'file-code': '<path d="M6 3.5h8l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z"/><path d="M14 3.5V8h4"/><path d="m10 13-2 2 2 2M14 13l2 2-2 2"/>',
  'list': '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  'cards': '<rect x="3.5" y="5" width="7" height="14" rx="1.5"/><rect x="13.5" y="5" width="7" height="14" rx="1.5"/>',
  'link': '<path d="M10 14a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 1 0-5.66-5.66L11.2 7.1"/><path d="M14 10a4 4 0 0 0-5.66 0l-2.83 2.83a4 4 0 0 0 5.66 5.66l1.6-1.6"/>',
  'zoom-in': '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4M11 8v6M8 11h6"/>',
  'info': '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  'star': '<path d="m12 3.5 2.55 5.17 5.7.83-4.12 4.02.97 5.68L12 16.52 6.9 19.2l.97-5.68-4.12-4.02 5.7-.83L12 3.5Z"/>',
  'star-filled': '<path fill="currentColor" d="m12 3.5 2.55 5.17 5.7.83-4.12 4.02.97 5.68L12 16.52 6.9 19.2l.97-5.68-4.12-4.02 5.7-.83L12 3.5Z"/>',
  'grip': '<circle cx="9" cy="6.5" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="6.5" r="1.15" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.15" fill="currentColor" stroke="none"/><circle cx="9" cy="17.5" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="17.5" r="1.15" fill="currentColor" stroke="none"/>',
};

export function svgIcon(name, size = 15, extraClass = '') {
  const path = ICONS[name] || ICONS['file-code'];
  const cls = extraClass ? ` class="rp-icon ${escapeHtml(extraClass)}"` : ' class="rp-icon"';
  return `<svg${cls} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
