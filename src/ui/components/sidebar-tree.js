import { escapeHtml, svgIcon } from '../utils.js';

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

  const pinnedProjects = visibleProjects
    .filter((p) => p.pinned)
    .sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0));

  const allSorted = [...visibleProjects].sort(
    (a, b) => (b.updatedTs || 0) - (a.updatedTs || 0)
  );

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
        const convs = (project.recentConversations || []).slice(0, 4);
        const childrenHtml = convs.length > 0
          ? `<div class="rp-tree-children">
              ${convs.map((c) => {
                const cid = c.id || c.conversationId || '';
                const cTitle = c.title || c.name || '未命名对话';
                return `<button
                  type="button"
                  class="rp-tree-conv"
                  data-action="open-project-conv"
                  data-project-id="${escapeHtml(project.id)}"
                  data-conv-id="${escapeHtml(cid)}"
                  title="${escapeHtml(cTitle)}"
                >
                  <span class="rp-tree-conv-title">${escapeHtml(cTitle)}</span>
                </button>`;
              }).join('')}
            </div>`
          : '';

        return `<div class="rp-tree-project">
          <button
            type="button"
            class="rp-tree-project-row ${isActive ? 'active' : ''}"
            data-action="select-project"
            data-project-id="${escapeHtml(project.id)}"
            title="${escapeHtml(project.name)}"
          >
            ${svgIcon(isActive ? 'folder-open' : 'folder', 14)}
            <span class="rp-tree-project-name">${escapeHtml(project.name)}</span>
            <span class="rp-count-pill">${escapeHtml(project.conversationCount ?? 0)}</span>
          </button>
          ${childrenHtml}
        </div>`;
      }).join('');

  const allListHtml = state.sidebarAllExpanded
    ? (allSorted.length === 0
        ? `<div class="rp-tree-empty">${activeScope === 'native_other' ? '暂无其他原生项目' : '暂无科研课题'}</div>`
        : allSorted.map((project) => {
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
            <span>${pinnedProjects.length}</span>
          </div>
          <div class="rp-tree-group">
            ${pinnedHtml}
          </div>
        </div>

        <div class="rp-tree-section">
          <button
            type="button"
            class="rp-tree-heading clickable"
            data-action="toggle-sidebar-all"
            aria-expanded="${state.sidebarAllExpanded ? 'true' : 'false'}"
          >
            <span>${activeScope === 'native_other' ? `其他原生项目 (${allSorted.length})` : `科研课题 (${allSorted.length})`}</span>
            ${svgIcon(state.sidebarAllExpanded ? 'chevron-down' : 'chevron-right', 13)}
          </button>
          <div class="rp-tree-group">
            ${allListHtml}
          </div>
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
