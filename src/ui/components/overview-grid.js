import {
  escapeHtml,
  formatRelativeTime,
  getProjectSourceBadge,
  getStageMeta,
  STAGES,
  svgIcon,
} from '../utils.js';

function filterAndSortProjects(state) {
  const query = (state.overviewSearch || '').trim().toLowerCase();
  const stageFilter = state.overviewStage || 'all';
  const sortBy = state.overviewSort || 'recent';
  const scope = state.overviewScope === 'native_other' ? 'native_other' : 'research';

  let list = (state.projects || []).filter((p) => {
    if (scope === 'research') {
      if (p.scope !== 'research') return false;
      if (p.isAuxiliaryDir && !state.includeAuxiliary) return false;
      return !p.hidden || state.includeHidden;
    }
    if (p.scope === 'native_other') return !p.hidden || state.includeHidden;
    if (p.scope === 'system') return Boolean(state.includeHidden);
    return false;
  });

  if (stageFilter !== 'all') {
    list = list.filter((p) => {
      if (stageFilter === 'archived') return p.archived || p.stage === 'archived';
      return !p.archived && p.stage === stageFilter;
    });
  } else {
    // 默认「全部」仍展示所有非隐藏项目，已归档排在靠后
  }

  if (query) {
    list = list.filter((p) => {
      const hay = [
        p.name,
        p.description,
        p.latestSummary,
        ...(p.tags || []),
        ...(p.folders || []).map((f) => `${f.name} ${f.path}`),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(query);
    });
  }

  const sorted = [...list];
  if (sortBy === 'manual') {
    const orderMap = new Map();
    if (Array.isArray(state.projectOrder)) {
      state.projectOrder.forEach((id, idx) => {
        if (typeof id === 'string' && id && !orderMap.has(id)) {
          orderMap.set(id, idx);
        }
      });
    }
    sorted.sort((a, b) => {
      const aHas = orderMap.has(a.id);
      const bHas = orderMap.has(b.id);
      if (aHas && bHas) return orderMap.get(a.id) - orderMap.get(b.id);
      if (aHas) return -1;
      if (bHas) return 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedTs || 0) - (a.updatedTs || 0);
    });
  } else if (sortBy === 'name') {
    sorted.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
  } else if (sortBy === 'conversations') {
    sorted.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.conversationCount || 0) - (a.conversationCount || 0);
    });
  } else {
    sorted.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedTs || 0) - (a.updatedTs || 0);
    });
  }

  return sorted;
}

export function renderOverviewGrid(state) {
  const scope = state.overviewScope === 'native_other' ? 'native_other' : 'research';
  const filtered = filterAndSortProjects(state);
  const counts = state.counts || {};
  const researchCount = Number.isFinite(Number(counts.research))
    ? Number(counts.research)
    : (state.projects || []).filter((p) => p.scope === 'research' && !p.isAuxiliaryDir).length;
  const nativeOtherCount = Number.isFinite(Number(counts.nativeOther))
    ? Number(counts.nativeOther)
    : (state.projects || []).filter((p) => p.scope === 'native_other').length;
  const auxCount = Number.isFinite(Number(counts.auxiliary))
    ? Number(counts.auxiliary)
    : (state.projects || []).filter((p) => p.scope === 'research' && p.isAuxiliaryDir).length;
  const hiddenCount = Number.isFinite(Number(counts.system))
    ? Number(counts.system)
    : Number(state.hiddenSystemCount || 0);
  const rootsCount = Array.isArray(state.researchRoots) ? state.researchRoots.length : 0;

  const stagePills = [
    { id: 'all', label: '全部' },
    ...STAGES.map((s) => ({ id: s.id, label: s.label })),
  ];

  const auxiliaryBar = scope === 'research' && (auxCount > 0 || state.includeAuxiliary)
    ? `<div class="rp-hidden-notice">
        <span>
          ${state.includeAuxiliary
            ? `当前已显示 ${auxCount} 个辅助目录（如 _validation、99_audit）。`
            : `已自动折叠 ${auxCount} 个辅助目录（如 _validation、99_audit），保持科研课题列表整洁。`}
        </span>
        <button
          type="button"
          class="rp-btn rp-btn-xs rp-btn-secondary"
          data-action="toggle-include-auxiliary"
        >
          ${state.includeAuxiliary ? `隐藏 ${auxCount} 个辅助目录` : `显示 ${auxCount} 个辅助目录`}
        </button>
      </div>`
    : '';

  const hiddenBar = scope === 'native_other' && (hiddenCount > 0 || state.includeHidden)
    ? `<div class="rp-hidden-notice">
        <span>已自动隐藏 ${hiddenCount} 个系统或插件占位目录，保持列表整洁。</span>
        <label class="rp-switch-label">
          <input
            type="checkbox"
            data-action="toggle-include-hidden"
            ${state.includeHidden ? 'checked' : ''}
          />
          <span>显示隐藏项</span>
        </label>
      </div>`
    : '';

  const noticeBar = scope === 'research' ? auxiliaryBar : hiddenBar;

  const cardsHtml = state.loadingBootstrap && (state.projects || []).length === 0
    ? `<div class="rp-loading-box">
        <span class="rp-spinner"></span>
        <span>正在同步本地科研课题与原生 Antigravity Projects…</span>
      </div>`
    : filtered.length === 0
      ? `<div class="rp-empty-state">
          ${svgIcon('folder', 28)}
          <div class="rp-empty-title">${scope === 'native_other' ? '没有匹配的其他原生项目' : '没有匹配的科研课题'}</div>
          <div>${scope === 'native_other' ? '尝试调整搜索词或阶段筛选，或切回「科研课题」查看课题目录。' : '尝试调整搜索词或科研阶段筛选，检查「课题目录」设置，或新建一个科研项目。'}</div>
        </div>`
      : `<div class="rp-project-grid">
          ${filtered.map((p) => {
            const stage = getStageMeta(p.stage, p.archived);
            const sourceBadge = getProjectSourceBadge(p);
            const summaryText = p.description || p.latestSummary || '暂无项目简介，点击进入配置项目指令与产出文档。';
            const primaryFolder = p.folders?.[0] || null;
            const extraFolders = Math.max(0, (p.folders?.length || 0) - 1);
            const folderTitle = primaryFolder
              ? `${primaryFolder.name}${extraFolders > 0 ? ` +${extraFolders}` : ''}`
              : '未绑定目录';
            const ps = p.progressSummary && Number(p.progressSummary.total) > 0 ? p.progressSummary : null;
            const progressPercent = ps
              ? Math.max(0, Math.min(100, Number.isFinite(Number(ps.percent)) ? Number(ps.percent) : Math.round((Number(ps.done || 0) / Number(ps.total || 1)) * 100)))
              : 0;
            const miniProgressHtml = ps
              ? `<div class="rp-card-progress" title="推进进度：已完成 ${Number(ps.done || 0)}/${Number(ps.total || 0)} 步${ps.currentStepTitle ? ` · 当前：${escapeHtml(ps.currentStepTitle)}` : ''}">
                  <div class="rp-card-progress-row">
                    <div class="rp-mini-progress-track" role="progressbar" aria-valuenow="${progressPercent}" aria-valuemin="0" aria-valuemax="100">
                      <div class="rp-mini-progress-fill" style="width:${progressPercent}%;"></div>
                    </div>
                    <span class="rp-mini-progress-count">${Number(ps.done || 0)}/${Number(ps.total || 0)}</span>
                  </div>
                  ${ps.currentStepTitle ? `<div class="rp-mini-progress-current">${escapeHtml(ps.currentStepTitle)}</div>` : ''}
                </div>`
              : '';

            return `<article
              class="rp-project-card rp-card"
              draggable="true"
              data-drag-card="true"
              data-action="select-project"
              data-project-id="${escapeHtml(p.id)}"
              tabindex="0"
              role="button"
              aria-label="打开项目 ${escapeHtml(p.name)}"
            >
              <div>
                <div class="rp-card-head">
                  <div class="rp-card-title-wrap">
                    <h3 class="rp-card-title" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</h3>
                    <div class="rp-card-badges">
                      <span class="rp-stage-badge ${stage.colorClass}">${escapeHtml(stage.label)}</span>
                      <span class="rp-source-tag ${escapeHtml(sourceBadge.className)}">${escapeHtml(sourceBadge.label)}</span>
                      ${p.isAuxiliaryDir ? '<span class="rp-source-tag">辅助目录</span>' : ''}
                    </div>
                  </div>
                  <div class="rp-card-head-actions">
                    <span
                      class="rp-card-drag-handle"
                      data-stop-prop="true"
                      title="拖动调整卡片顺序"
                      aria-label="拖动调整卡片顺序"
                    >
                      ${svgIcon('grip', 14)}
                    </span>
                    <button
                      type="button"
                      class="rp-icon-btn ${p.pinned ? 'pinned' : ''}"
                      data-action="toggle-pin"
                      data-project-id="${escapeHtml(p.id)}"
                      data-stop-prop="true"
                      title="${p.pinned ? '取消置顶' : '置顶到左侧树'}"
                      aria-label="${p.pinned ? '取消置顶' : '置顶'}"
                    >
                      ${svgIcon('pin', 14)}
                    </button>
                  </div>
                </div>

                <p class="rp-card-desc">${escapeHtml(summaryText)}</p>
                ${miniProgressHtml}
              </div>

              <div class="rp-card-footer">
                <div class="rp-card-meta-left">
                  <span>${escapeHtml(formatRelativeTime(p.updatedAt))}</span>
                  <span>·</span>
                  <span>${escapeHtml(p.conversationCount ?? 0)} 条对话</span>
                </div>
                <div class="rp-card-folder" title="${escapeHtml(primaryFolder?.path || '未绑定目录')}">
                  ${svgIcon('folder', 13)}
                  <span>${escapeHtml(folderTitle)}</span>
                </div>
              </div>
            </article>`;
          }).join('')}
        </div>`;

  return `
    <section class="rp-overview-wrap">
      <header class="rp-overview-header">
        <h1 class="rp-page-title">Projects</h1>
        <div class="rp-overview-actions">
          <button
            type="button"
            class="rp-btn rp-btn-secondary"
            data-action="open-roots-modal"
            title="管理科研课题扫描根目录"
          >
            ${svgIcon('folder', 14)}
            <span>📁 课题目录</span>
            <span class="rp-count-pill">${rootsCount}</span>
          </button>
          <button
            type="button"
            class="rp-btn rp-btn-secondary"
            data-action="refresh-bootstrap"
            ${state.syncing ? 'disabled' : ''}
          >
            ${svgIcon('refresh', 14)}
            <span>${state.syncing ? '同步中…' : '同步原生'}</span>
          </button>
          <button
            type="button"
            class="rp-btn rp-btn-primary"
            data-action="open-create-modal"
          >
            ${svgIcon('plus', 14)}
            <span>New project</span>
          </button>
        </div>
      </header>

      <div class="rp-scope-tabs" role="tablist" aria-label="项目视图切换">
        <button
          type="button"
          role="tab"
          aria-selected="${scope === 'research' ? 'true' : 'false'}"
          class="rp-scope-tab ${scope === 'research' ? 'active' : ''}"
          data-action="set-overview-scope"
          data-scope="research"
        >
          <span>科研课题 (${researchCount})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected="${scope === 'native_other' ? 'true' : 'false'}"
          class="rp-scope-tab ${scope === 'native_other' ? 'active' : ''}"
          data-action="set-overview-scope"
          data-scope="native_other"
        >
          <span>其他原生项目 (${nativeOtherCount})</span>
        </button>
      </div>

      <div class="rp-toolbar">
        <div class="rp-search-box">
          ${svgIcon('search', 14)}
          <input
            type="search"
            class="rp-input"
            data-input="overview-search"
            value="${escapeHtml(state.overviewSearch || '')}"
            placeholder="搜索课题名称、简介、目录或标签…"
            aria-label="搜索项目"
          />
        </div>

        <div class="rp-filter-pills" role="group" aria-label="按科研阶段筛选">
          ${stagePills.map((s) => `
            <button
              type="button"
              class="rp-pill ${(state.overviewStage || 'all') === s.id ? 'active' : ''}"
              data-action="set-overview-stage"
              data-stage="${escapeHtml(s.id)}"
            >
              ${escapeHtml(s.label)}
            </button>
          `).join('')}
        </div>

        <select
          class="rp-select"
          data-change="set-overview-sort"
          aria-label="项目排序方式"
        >
          <option value="recent" ${state.overviewSort === 'recent' ? 'selected' : ''}>最近活跃</option>
          <option value="name" ${state.overviewSort === 'name' ? 'selected' : ''}>按名称</option>
          <option value="conversations" ${state.overviewSort === 'conversations' ? 'selected' : ''}>按对话数</option>
          <option value="manual" ${state.overviewSort === 'manual' ? 'selected' : ''}>自定义排序（拖动）</option>
        </select>
      </div>

      ${noticeBar}
      ${cardsHtml}
    </section>
  `;
}

export function renderCreateProjectModal(state) {
  if (!state.createModalOpen) return '';
  const form = state.createForm || {};
  const submitting = Boolean(state.createSubmitting);

  return `
    <div class="rp-modal-backdrop" data-action="close-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="rp-create-modal-title">
      <div class="rp-modal" data-stop-prop="true">
        <div class="rp-modal-head">
          <h2 id="rp-create-modal-title" class="rp-modal-title">新建科研项目</h2>
          <button type="button" class="rp-icon-btn" data-action="close-create-modal" aria-label="关闭">
            ${svgIcon('close', 16)}
          </button>
        </div>

        <form data-submit="create-project-form">
          <div class="rp-field">
            <label for="rp-new-name">项目名称 *</label>
            <input
              id="rp-new-name"
              name="name"
              type="text"
              class="rp-input"
              required
              placeholder="例如：CHARLS 视力障碍与认知衰退队列研究"
              value="${escapeHtml(form.name || '')}"
            />
          </div>

          <div class="rp-field">
            <label for="rp-new-stage">当前科研阶段</label>
            <select id="rp-new-stage" name="stage" class="rp-input">
              ${STAGES.filter((s) => s.id !== 'archived').map((s) => `
                <option value="${escapeHtml(s.id)}" ${(form.stage || 'analysis') === s.id ? 'selected' : ''}>
                  ${escapeHtml(s.label)} (${escapeHtml(s.en)})
                </option>
              `).join('')}
            </select>
          </div>

          <div class="rp-field">
            <label for="rp-new-desc">课题简介（可选）</label>
            <textarea
              id="rp-new-desc"
              name="description"
              class="rp-textarea"
              placeholder="简要记录研究假设、目标期刊、队列数据源或当前阶段重点…"
            >${escapeHtml(form.description || '')}</textarea>
          </div>

          <div class="rp-field">
            <label for="rp-new-folders">绑定本地目录绝对路径（可选，每行一个目录）</label>
            <textarea
              id="rp-new-folders"
              name="folders"
              class="rp-textarea"
              style="min-height: 60px; font-family: var(--rp-font-mono); font-size: 12px;"
              placeholder="~/Desktop/科研项目/课题A"
            >${escapeHtml(form.folders || '')}</textarea>
          </div>

          <div class="rp-field">
            <label for="rp-new-tags">标签（可选，逗号分隔）</label>
            <input
              id="rp-new-tags"
              name="tags"
              type="text"
              class="rp-input"
              placeholder="CHARLS, 眼科, 队列研究"
              value="${escapeHtml(form.tags || '')}"
            />
          </div>

          <div class="rp-create-checks">
            <label class="rp-checkbox-label">
              <input
                id="rp-new-create-dir"
                type="checkbox"
                name="createDirInRoot"
                ${form.createDirInRoot ? 'checked' : ''}
              />
              <span>自动在科研课题根目录下创建同名文件夹</span>
            </label>

            <label class="rp-checkbox-label">
              <input type="checkbox" name="pinned" ${form.pinned !== false ? 'checked' : ''} />
              <span>创建后置顶到左侧项目树</span>
            </label>
          </div>

          <div class="rp-modal-foot">
            <button type="button" class="rp-btn rp-btn-secondary" data-action="close-create-modal">取消</button>
            <button type="submit" class="rp-btn rp-btn-primary" ${submitting ? 'disabled' : ''}>
              ${submitting ? '创建中…' : '创建科研项目'}
            </button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function renderRootsModal(state) {
  if (!state.rootsModalOpen) return '';
  const roots = Array.isArray(state.researchRoots) ? state.researchRoots : [];
  const saving = Boolean(state.savingRoots);

  const listHtml = roots.length === 0
    ? `<div class="rp-roots-empty">暂未配置科研课题根目录，请添加本地目录或点击「恢复默认」。</div>`
    : `<div class="rp-roots-list">
        ${roots.map((rootPath) => `
          <div class="rp-root-item">
            <div class="rp-root-path" title="${escapeHtml(rootPath)}">${escapeHtml(rootPath)}</div>
            <button
              type="button"
              class="rp-btn rp-btn-xs rp-btn-danger"
              data-action="remove-research-root"
              data-root-path="${escapeHtml(rootPath)}"
              ${saving ? 'disabled' : ''}
            >
              移除
            </button>
          </div>
        `).join('')}
      </div>`;

  return `
    <div class="rp-modal-backdrop" data-action="close-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="rp-roots-modal-title">
      <div class="rp-modal" data-stop-prop="true">
        <div class="rp-modal-head">
          <h2 id="rp-roots-modal-title" class="rp-modal-title">科研课题根目录</h2>
          <button type="button" class="rp-icon-btn" data-action="close-roots-modal" aria-label="关闭">
            ${svgIcon('close', 16)}
          </button>
        </div>

        <p class="rp-roots-desc">工作台会扫描以下目录中的一级子文件夹作为真实科研课题，并自动关联本地历史对话与产出文档。</p>

        ${listHtml}

        <div class="rp-field" style="margin-top: 14px;">
          <label for="rp-new-root-path">添加科研课题根目录（绝对路径）</label>
          <div class="rp-roots-add-row">
            <input
              id="rp-new-root-path"
              type="text"
              class="rp-input"
              style="font-family: var(--rp-font-mono); font-size: 12px;"
              data-input="new-root-path"
              value="${escapeHtml(state.newRootPath || '')}"
              placeholder="~/Desktop/本地工作流（小研）/科研工作流/projects"
              ${saving ? 'disabled' : ''}
            />
            <button
              type="button"
              class="rp-btn rp-btn-primary"
              data-action="add-research-root"
              ${saving ? 'disabled' : ''}
            >
              ${saving ? '处理中…' : '添加根目录'}
            </button>
          </div>
        </div>

        <div class="rp-modal-foot" style="justify-content: space-between;">
          <button
            type="button"
            class="rp-btn rp-btn-secondary"
            data-action="reset-research-roots"
            ${saving ? 'disabled' : ''}
          >
            恢复默认
          </button>
          <button type="button" class="rp-btn rp-btn-ghost" data-action="close-roots-modal">关闭</button>
        </div>
      </div>
    </div>
  `;
}
