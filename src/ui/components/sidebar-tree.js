import { escapeHtml, svgIcon } from '../utils.js';

function sortPinnedProjects(pinnedProjects, pinnedOrder) {
  const orderMap = new Map();
  if (Array.isArray(pinnedOrder)) {
    pinnedOrder.forEach((id, idx) => {
      if (typeof id === 'string' && id && !orderMap.has(id)) {
        orderMap.set(id, idx);
      }
    });
  }
  return [...pinnedProjects].sort((a, b) => {
    const aHas = orderMap.has(a.id);
    const bHas = orderMap.has(b.id);
    if (aHas && bHas) return orderMap.get(a.id) - orderMap.get(b.id);
    if (aHas) return -1;
    if (bHas) return 1;
    const aTs = Number(a.pinnedAt || a.updatedTs || 0);
    const bTs = Number(b.pinnedAt || b.updatedTs || 0);
    return bTs - aTs;
  });
}

function sortByProjectOrder(projects, projectOrder) {
  const orderMap = new Map();
  if (Array.isArray(projectOrder)) {
    projectOrder.forEach((id, idx) => {
      if (typeof id === 'string' && id && !orderMap.has(id)) {
        orderMap.set(id, idx);
      }
    });
  }
  return [...projects].sort((a, b) => {
    const aHas = orderMap.has(a.id);
    const bHas = orderMap.has(b.id);
    if (aHas && bHas) return orderMap.get(a.id) - orderMap.get(b.id);
    if (aHas) return -1;
    if (bHas) return 1;
    return (b.updatedTs || 0) - (a.updatedTs || 0);
  });
}

function renderPinnedChildren(state, project) {
  const convMap = state.sidebarConvsByProject || {};
  const cache = convMap[project.id] || null;
  const activeConvId = state.view === 'detail' && state.activeProjectId === project.id
    ? state.highlightConvId
    : null;

  if (cache?.loading && (!cache.items || cache.items.length === 0)) {
    return `<div class="rp-tree-children">
      <div class="rp-tree-conv-status">正在加载对话…</div>
    </div>`;
  }

  if (cache?.error && (!cache.items || cache.items.length === 0)) {
    return `<div class="rp-tree-children">
      <div class="rp-tree-conv-status">
        <span>加载失败</span>
        <button
          type="button"
          class="rp-tree-more-btn"
          data-action="reload-project-convs"
          data-project-id="${escapeHtml(project.id)}"
        >重试</button>
      </div>
    </div>`;
  }

  const items = cache && Array.isArray(cache.items)
    ? cache.items
    : (project.recentConversations || []).slice(0, 5);

  if (items.length === 0) {
    return `<div class="rp-tree-children">
      <div class="rp-tree-conv-status">暂无历史对话</div>
    </div>`;
  }

  const totalCount = Number.isFinite(Number(cache?.total))
    ? Number(cache.total)
    : Number(project.conversationCount ?? items.length);
  const hasMore = Boolean(cache ? cache.hasMore : totalCount > items.length);

  const convButtons = items.map((c) => {
    const cid = c.id || c.conversationId || '';
    const cTitle = c.title || c.name || '未命名对话';
    const isActiveConv = Boolean(activeConvId && cid && activeConvId === cid);
    return `<button
      type="button"
      class="rp-tree-conv ${isActiveConv ? 'active' : ''}"
      data-action="open-project-conv"
      data-project-id="${escapeHtml(project.id)}"
      data-conv-id="${escapeHtml(cid)}"
      title="${escapeHtml(cTitle)}"
    >
      <span class="rp-tree-conv-title">${escapeHtml(cTitle)}</span>
    </button>`;
  }).join('');

  const moreHtml = hasMore
    ? `<button
        type="button"
        class="rp-tree-more-btn"
        data-action="load-more-project-convs"
        data-project-id="${escapeHtml(project.id)}"
        ${cache?.loadingMore ? 'disabled' : ''}
      >
        <span>${cache?.loadingMore ? '加载中…' : `加载更多 (${items.length}/${totalCount})`}</span>
      </button>`
    : '';

  return `<div class="rp-tree-children">
    ${convButtons}
    ${moreHtml}
  </div>`;
}

export function renderSidebarTree(state) {
  const projects = state.projects || [];
  const activeScope = state.overviewScope === 'native_other' ? 'native_other' : 'research';

  const researchProjects = projects.filter((p) => (
    p.scope === 'research'
    && !p.archived
    && (!p.isAuxiliaryDir || state.includeAuxiliary)
    && (!p.hidden || state.includeHidden)
  ));

  const nativeOtherProjects = projects.filter((p) => (
    (p.scope === 'native_other' || (state.includeHidden && p.scope === 'system'))
    && !p.archived
    && (!p.hidden || state.includeHidden)
  ));

  const visibleProjects = activeScope === 'native_other' ? nativeOtherProjects : researchProjects;

  const pinnedProjects = sortPinnedProjects(
    visibleProjects.filter((p) => p.pinned),
    state.pinnedOrder
  );

  const unpinnedList = visibleProjects.filter((p) => !p.pinned);
  const unpinnedSorted = state.overviewSort === 'manual'
    ? sortByProjectOrder(unpinnedList, state.projectOrder)
    : [...unpinnedList].sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0));

  const expandedSet = new Set(Array.isArray(state.expandedProjectIds) ? state.expandedProjectIds : []);

  const counts = state.counts || {};
  const researchCount = Number.isFinite(Number(counts.research))
    ? Number(counts.research)
    : projects.filter((p) => p.scope === 'research' && !p.isAuxiliaryDir).length;
  const nativeOtherCount = Number.isFinite(Number(counts.nativeOther))
    ? Number(counts.nativeOther)
    : projects.filter((p) => p.scope === 'native_other').length;
  const rootsCount = Array.isArray(state.researchRoots) ? state.researchRoots.length : 0;

  const bridgeConnected = Boolean(state.bridge?.connected);
  const bridgeHint = state.bridge?.hint || (bridgeConnected ? 'Sidecar 桥接已连接，可直接创建项目对话' : 'Sidecar 桥接未连接，新建对话将生成可复制提示词');

  const isOverview = state.view === 'overview';
  const activeId = state.view === 'detail' ? state.activeProjectId : null;

  const pinnedHtml = pinnedProjects.length === 0
    ? `<div class="rp-tree-empty">暂无置顶项目，点击卡片图钉即可置顶</div>`
    : pinnedProjects.map((project) => {
        const isActive = activeId === project.id;
        const isExpanded = expandedSet.has(project.id);
        const childrenHtml = isExpanded ? renderPinnedChildren(state, project) : '';

        return `<div
          class="rp-tree-project ${isExpanded ? 'is-expanded' : ''}"
          draggable="true"
          data-pinned-project-id="${escapeHtml(project.id)}"
        >
          <div class="rp-tree-project-header ${isActive ? 'active' : ''}">
            <span class="rp-drag-handle" data-stop-prop="true" title="拖拽调整置顶顺序" aria-hidden="true">
              ${svgIcon('grip', 12)}
            </span>
            <button
              type="button"
              class="rp-tree-expand-btn"
              data-action="toggle-expand-project"
              data-project-id="${escapeHtml(project.id)}"
              data-stop-prop="true"
              aria-expanded="${isExpanded ? 'true' : 'false'}"
              title="${isExpanded ? '收起对话列表' : '展开对话列表'}"
              aria-label="${isExpanded ? '收起对话列表' : '展开对话列表'}"
            >
              ${svgIcon(isExpanded ? 'chevron-down' : 'chevron-right', 12)}
            </button>
            <button
              type="button"
              class="rp-tree-project-btn"
              data-action="select-project"
              data-project-id="${escapeHtml(project.id)}"
              title="${escapeHtml(project.name)}"
            >
              ${svgIcon(isActive ? 'folder-open' : 'folder', 14)}
              <span class="rp-tree-project-name">${escapeHtml(project.name)}</span>
              <span class="rp-count-pill">${escapeHtml(project.conversationCount ?? 0)}</span>
            </button>
          </div>
          ${childrenHtml}
        </div>`;
      }).join('');

  const unpinnedLabel = activeScope === 'native_other'
    ? `其他原生项目 (${unpinnedSorted.length})`
    : `其他科研课题 (${unpinnedSorted.length})`;

  const unpinnedListHtml = state.sidebarAllExpanded
    ? (unpinnedSorted.length === 0
        ? `<div class="rp-tree-empty">${activeScope === 'native_other' ? '暂无未置顶的其他原生项目' : '所有课题均已置顶'}</div>`
        : unpinnedSorted.map((project) => {
            const isActive = activeId === project.id;
            return `<button
              type="button"
              class="rp-tree-project-row ${isActive ? 'active' : ''}"
              data-action="select-project"
              data-project-id="${escapeHtml(project.id)}"
              title="${escapeHtml(project.name)}"
            >
              ${svgIcon(isActive ? 'folder-open' : 'folder', 14)}
              <span class="rp-tree-project-name">${escapeHtml(project.name)}</span>
              <span class="rp-count-pill">${escapeHtml(project.conversationCount ?? 0)}</span>
            </button>`;
          }).join(''))
    : '';

  return `
    <aside class="rp-sidebar" aria-label="科研项目导航树">
      <div class="rp-sidebar-top">
        <div class="rp-sidebar-brand">
          <span class="rp-brand-title">
            <span class="rp-brand-dot"></span>
            科研项目工作台
          </span>
          <button
            type="button"
            class="rp-icon-btn"
            data-action="toggle-sidebar"
            title="收起侧栏"
            aria-label="收起侧栏"
          >
            ${svgIcon('sidebar', 15)}
          </button>
        </div>

        <button
          type="button"
          class="rp-nav-item ${isOverview ? 'active' : ''}"
          data-action="go-overview"
        >
          ${svgIcon('grid', 14)}
          <span class="rp-nav-label">总览 (Projects)</span>
          <span class="rp-count-pill">${visibleProjects.length}</span>
        </button>

        <button
          type="button"
          class="rp-nav-item"
          data-action="open-create-modal"
        >
          ${svgIcon('plus', 14)}
          <span class="rp-nav-label">新建科研项目</span>
        </button>

        <button
          type="button"
          class="rp-nav-item"
          data-action="refresh-bootstrap"
          ${state.syncing ? 'disabled' : ''}
        >
          ${svgIcon('refresh', 14)}
          <span class="rp-nav-label">${state.syncing ? '正在同步原生项目…' : '刷新同步原生项目'}</span>
        </button>
      </div>

      <div class="rp-sidebar-scroll">
        <div class="rp-tree-section">
          <div class="rp-tree-heading">
            <span>置顶项目 (Pinned)</span>
            <span class="rp-tree-heading-meta">${pinnedProjects.length > 1 ? '可拖拽 · ' : ''}${pinnedProjects.length}</span>
          </div>
          <div class="rp-tree-group rp-pinned-dropzone" data-pinned-list="true">
            ${pinnedHtml}
          </div>
        </div>

        <div class="rp-tree-section rp-tree-section-unpinned">
          <button
            type="button"
            class="rp-tree-heading clickable"
            data-action="toggle-sidebar-all"
            aria-expanded="${state.sidebarAllExpanded ? 'true' : 'false'}"
          >
            <span class="rp-tree-heading-toggle">
              ${svgIcon(state.sidebarAllExpanded ? 'chevron-down' : 'chevron-right', 13)}
              <span>${escapeHtml(unpinnedLabel)}</span>
            </span>
          </button>
          ${state.sidebarAllExpanded ? `<div class="rp-tree-group">${unpinnedListHtml}</div>` : ''}
        </div>
      </div>

      <div class="rp-sidebar-footer">
        <button
          type="button"
          class="rp-sidebar-scope-switch"
          data-action="set-overview-scope"
          data-scope="${activeScope === 'research' ? 'native_other' : 'research'}"
          title="${activeScope === 'research' ? '切换到其他原生项目' : '返回科研课题'}"
        >
          <span>${activeScope === 'research' ? '其他原生项目' : '返回科研课题'}</span>
          <span class="rp-count-pill">${activeScope === 'research' ? nativeOtherCount : researchCount}</span>
        </button>
        <div class="rp-status-row">
          <span>课题根目录</span>
          <span>${rootsCount} 个目录</span>
        </div>
        <div class="rp-status-row" title="${escapeHtml(bridgeHint)}">
          <span class="rp-status-dot ${bridgeConnected ? 'online' : 'offline'}">
            ${bridgeConnected ? 'Sidecar 桥接就绪' : 'Sidecar 桥接未连接'}
          </span>
        </div>
      </div>
    </aside>
  `;
}
