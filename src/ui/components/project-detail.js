import {
  escapeHtml,
  formatBytes,
  formatRelativeTime,
  getOutputSourceMeta,
  getProjectSourceBadge,
  OUTPUT_FILTERS,
  STAGES,
  svgIcon,
} from '../utils.js';

function renderComposerModelOptions(state) {
  const models = Array.isArray(state.availableModels) ? state.availableModels : [];
  const selected = state.composer?.model ?? '';

  const defaultEntry = models.find((m) => m && (m.isDefault || (m.id ?? m.value ?? '') === ''));
  const defaultLabel = defaultEntry?.label || '默认（跟随 Antigravity 设置）';

  const others = models.filter((m) => {
    if (!m) return false;
    const id = String(m.id ?? m.value ?? '');
    return id !== '' && !m.isDefault;
  });

  const groups = new Map();
  let matchedSelected = selected === '';
  for (const m of others) {
    const id = String(m.id ?? m.value ?? '');
    if (id === selected) matchedSelected = true;
    const label = String(m.label || m.name || id);
    const group = String(m.group || '').trim();
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ id, label });
  }

  const parts = [
    `<option value="" ${selected === '' ? 'selected' : ''}>${escapeHtml(defaultLabel)}</option>`,
  ];

  const nonEmptyGroups = Array.from(groups.keys()).filter(Boolean);
  const useOptgroup = nonEmptyGroups.length > 1 || (nonEmptyGroups.length === 1 && groups.size > 1);

  for (const [groupName, items] of groups.entries()) {
    const optionsHtml = items
      .map((item) => `<option value="${escapeHtml(item.id)}" ${selected === item.id ? 'selected' : ''}>${escapeHtml(item.label)}</option>`)
      .join('');
    if (useOptgroup && groupName) {
      parts.push(`<optgroup label="${escapeHtml(groupName)}">${optionsHtml}</optgroup>`);
    } else if (useOptgroup && !groupName) {
      parts.push(`<optgroup label="其他模型">${optionsHtml}</optgroup>`);
    } else {
      parts.push(optionsHtml);
    }
  }

  if (!matchedSelected && selected) {
    parts.push(`<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)}</option>`);
  }

  return parts.join('');
}

function resolveContextSummary(detail, project) {
  const cs = detail?.contextSummary;
  const folderCount = Number.isFinite(Number(cs?.folderCount))
    ? Number(cs.folderCount)
    : (project?.folders?.length || 0);
  const rawInstructions = (detail?.instructions?.content || '').trim();
  const hasInstructions = typeof cs?.hasInstructions === 'boolean'
    ? cs.hasInstructions
    : rawInstructions.length > 0;
  const instructionsChars = Number.isFinite(Number(cs?.instructionsChars))
    ? Number(cs.instructionsChars)
    : rawInstructions.length;
  const memoryCount = Number.isFinite(Number(cs?.memoryCount))
    ? Number(cs.memoryCount)
    : (Array.isArray(detail?.memory?.entries) ? detail.memory.entries.length : 0);
  const automationCount = Number.isFinite(Number(cs?.automationCount))
    ? Number(cs.automationCount)
    : (Array.isArray(detail?.automations) ? detail.automations.length : 0);
  const progressStats = detail?.progress?.stats || null;
  const progressTotal = Number.isFinite(Number(progressStats?.total))
    ? Number(progressStats.total)
    : (Number.isFinite(Number(cs?.progressTotal))
        ? Number(cs.progressTotal)
        : Number(project?.progressSummary?.total || 0));
  const progressDone = Number.isFinite(Number(progressStats?.done))
    ? Number(progressStats.done)
    : (Number.isFinite(Number(cs?.progressDone))
        ? Number(cs.progressDone)
        : Number(project?.progressSummary?.done || 0));
  const currentStepTitle = String(
    progressStats?.currentStepTitle
      ?? cs?.currentStepTitle
      ?? project?.progressSummary?.currentStepTitle
      ?? ''
  );
  return {
    folderCount,
    hasInstructions,
    instructionsChars,
    memoryCount,
    automationCount,
    progressTotal,
    progressDone,
    currentStepTitle,
  };
}

function renderComposerCard(state, detail, project) {
  const c = state.composer || {};
  const submitting = Boolean(state.composerSubmitting);
  const hasPrompt = Boolean((c.prompt || '').trim());
  const canSend = hasPrompt && !submitting;
  const fallback = state.composerBridgeFallback;
  const injectEnabled = c.injectProjectContext !== false;
  const selectedModelId = String(c.model ?? '');
  const isOrchestratorModel = selectedModelId.startsWith('gemini-pro-orchestrator');
  const cs = resolveContextSummary(detail, project);

  const contextStripHtml = `
    <div class="rp-context-strip ${injectEnabled ? '' : 'is-muted'}" aria-label="项目上下文摘要">
      <span class="rp-context-chip" title="已绑定 ${cs.folderCount} 个本地目录">📁 ${cs.folderCount} 个目录</span>
      <span class="rp-context-sep" aria-hidden="true">·</span>
      <span
        class="rp-context-chip ${cs.hasInstructions ? 'is-ready' : ''}"
        title="${cs.hasInstructions ? `AGENTS.md 已配置（${cs.instructionsChars} 字符）` : '尚未配置 AGENTS.md 项目指令'}"
      >📝 指令：${cs.hasInstructions ? '已配置' : '未配置'}</span>
      <span class="rp-context-sep" aria-hidden="true">·</span>
      <span class="rp-context-chip ${cs.memoryCount > 0 ? 'is-ready' : ''}" title="已记录 ${cs.memoryCount} 条项目科研记忆">🧠 记忆：${cs.memoryCount} 条</span>
      <span class="rp-context-sep" aria-hidden="true">·</span>
      <span class="rp-context-chip" title="已关联 ${cs.automationCount} 个定时任务">⏱ 定时：${cs.automationCount} 个</span>
      ${cs.progressTotal > 0 ? `
        <span class="rp-context-sep" aria-hidden="true">·</span>
        <span
          class="rp-context-chip is-ready"
          title="${cs.currentStepTitle ? `当前推进：${escapeHtml(cs.currentStepTitle)}（已完成 ${cs.progressDone}/${cs.progressTotal}）` : `已完成 ${cs.progressDone}/${cs.progressTotal} 步`}"
        >🎯 进度 ${cs.progressDone}/${cs.progressTotal}</span>
      ` : ''}
      ${!injectEnabled ? '<span class="rp-context-muted-tag">未注入</span>' : ''}
    </div>
  `;

  const fallbackHtml = fallback
    ? `<div class="rp-bridge-callout">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>Sidecar 对话桥接未就绪，已为您生成可直接粘贴的提示词</strong>
          <button type="button" class="rp-icon-btn" data-action="dismiss-bridge-fallback" aria-label="关闭提示">
            ${svgIcon('close', 14)}
          </button>
        </div>
        ${fallback.hint ? `<div style="margin-top:4px;color:var(--rp-text-secondary);">${escapeHtml(fallback.hint)}</div>` : ''}
        <pre>${escapeHtml(fallback.composedPrompt || '')}</pre>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="rp-btn rp-btn-sm rp-btn-primary" data-action="copy-bridge-prompt">
            ${svgIcon('copy', 13)}
            <span>一键复制完整提示词</span>
          </button>
          ${fallback.sidecarMarkdownLink ? `<button type="button" class="rp-btn rp-btn-sm rp-btn-secondary" data-action="copy-text" data-text="${escapeHtml(fallback.sidecarMarkdownLink)}">
            ${svgIcon('link', 13)}
            <span>复制 Sidecar Studio 链接</span>
          </button>` : ''}
        </div>
      </div>`
    : '';

  const nativeBindBarHtml =
    !project?.isNative &&
    (project?.linkedNativeProjectIds || []).length === 0 &&
    project?.primaryFolder
      ? `<div class="rp-native-bind-bar" role="status">
          <span class="rp-native-bind-text">尚未在 Antigravity 原生侧栏建组（发消息时将自动登记）</span>
          <button
            type="button"
            class="rp-btn rp-btn-xs rp-btn-secondary"
            data-action="bind-native-project"
            ${state.bindingNativeProject ? 'disabled' : ''}
          >
            ${state.bindingNativeProject ? '登记中…' : '立即登记到原生左侧栏'}
          </button>
        </div>`
      : '';

  return `
    <section class="rp-panel rp-composer" aria-label="新建项目对话">
      ${contextStripHtml}
      ${nativeBindBarHtml}
      <textarea
        class="rp-composer-textarea"
        data-input="composer-prompt"
        placeholder="在此直接输入科研任务，Antigravity 将自动拟定对话标题…（Enter 发送，Shift+Enter 换行）"
      >${escapeHtml(c.prompt || '')}</textarea>
      <div class="rp-composer-foot">
        <div class="rp-composer-foot-left">
          <div class="rp-composer-options">
            <select class="rp-select" style="height:28px;font-size:12px;max-width:240px;" data-change="composer-model" aria-label="选择模型">
              ${renderComposerModelOptions(state)}
            </select>
            <label class="rp-checkbox-label" title="新建对话时自动前置项目目录、AGENTS.md 指令与记忆摘要">
              <input
                type="checkbox"
                data-change="composer-inject-context"
                ${injectEnabled ? 'checked' : ''}
              />
              <span>自动携带项目指令与记忆摘要</span>
            </label>
            <label class="rp-checkbox-label">
              <input
                type="checkbox"
                data-change="composer-sidecar-hint"
                ${c.withSidecarPreviewHint !== false ? 'checked' : ''}
              />
              <span>联动 Sidecar Studio 预览</span>
            </label>
          </div>
          ${isOrchestratorModel ? `
            <div class="rp-orchestrator-note" role="note">
              ${svgIcon('info', 13)}
              <span>Orchestrator 思考等级由 Antigravity「Settings → Models → Orchestrator Settings」统一配置（接口暂不支持单次覆盖等级）</span>
            </div>
          ` : ''}
          <span class="rp-kbd-hint">Enter 发送 · Shift+Enter 换行</span>
        </div>
        <button
          type="button"
          class="rp-send-circle-btn ${canSend ? 'is-active' : ''} ${submitting ? 'is-submitting' : ''}"
          data-action="submit-composer"
          aria-label="${submitting ? '正在创建项目对话…' : '新建项目对话（Enter 发送）'}"
          title="${submitting ? '正在创建项目对话…' : '新建项目对话（Enter 发送）'}"
          ${!canSend ? 'disabled' : ''}
        >
          ${submitting ? '<span class="rp-send-spinner" aria-hidden="true"></span>' : svgIcon('arrow-right', 18)}
        </button>
      </div>
      ${fallbackHtml}
    </section>
  `;
}

function renderOutputsPanel(state, detail) {
  const deliverables = Array.isArray(detail.outputs) ? detail.outputs : [];
  const allFiles = Array.isArray(detail.allFiles) ? detail.allFiles : deliverables;
  const meta = detail.outputsMeta || {};
  const deliverableCount = Number.isFinite(Number(meta.deliverableCount))
    ? Number(meta.deliverableCount)
    : deliverables.length;
  const totalFound = Number.isFinite(Number(meta.totalFound))
    ? Number(meta.totalFound)
    : allFiles.length;
  const filteredCount = Number.isFinite(Number(meta.filteredCount))
    ? Number(meta.filteredCount)
    : Math.max(0, totalFound - deliverableCount);

  const activeTab = state.outputTab === 'all' ? 'all' : 'deliverables';
  const activeList = activeTab === 'all' ? allFiles : deliverables;
  const deliverablePaths = new Set(deliverables.map((f) => f.path).filter(Boolean));
  const filter = state.outputFilter || 'all';
  const viewMode = state.outputViewMode || 'strip';

  const counts = {};
  for (const f of activeList) {
    counts[f.group] = (counts[f.group] || 0) + 1;
  }

  const filtered = filter === 'all'
    ? activeList
    : activeList.filter((f) => f.group === filter);

  let emptyStateHtml = '';
  if (filtered.length === 0) {
    if (activeList.length === 0 && activeTab === 'deliverables' && totalFound > 0) {
      emptyStateHtml = `<div class="rp-empty-state" style="padding:26px 14px;">
        <div style="font-size:13px;color:var(--rp-text-primary);font-weight:500;">暂未识别到核心成品</div>
        <div style="font-size:12px;color:var(--rp-text-secondary);margin:4px 0 12px;">
          已自动过滤 ${filteredCount} 个中间过程或参考文件（目录内共有 ${totalFound} 个可预览文件），可切换到「全部文件」手动点亮星标。
        </div>
        <button
          type="button"
          class="rp-btn rp-btn-sm rp-btn-secondary"
          data-action="set-output-tab"
          data-tab="all"
        >
          ${svgIcon('star', 13)}
          <span>查看全部文件 (${totalFound}) 并手动标星</span>
        </button>
      </div>`;
    } else if (activeList.length === 0) {
      emptyStateHtml = `<div class="rp-empty-state" style="padding:26px 12px;">
        <div style="font-size:13px;">暂未扫描到产出文档（支持 Word、Excel/CSV、PPT、PDF、Markdown 与图片）</div>
      </div>`;
    } else {
      emptyStateHtml = `<div class="rp-empty-state" style="padding:26px 12px;">
        <div style="font-size:13px;">当前筛选类型下暂无${activeTab === 'deliverables' ? '核心产出' : '文件'}</div>
      </div>`;
    }
  }

  const cards = filtered.length === 0
    ? emptyStateHtml
    : `<div class="${viewMode === 'grid' ? 'rp-outputs-grid' : 'rp-outputs-strip'}">
        ${filtered.map((f) => {
          const isDeliverable = deliverablePaths.has(f.path) || Boolean(f.isManual);
          const sourceMeta = getOutputSourceMeta(f);
          const versionCount = Number(f.versionCount || 1);
          const isMarking = state.markingOutputPath === f.path;
          const displayName = f.title || f.name;
          const provTitle = f.provenance?.conversationTitle || '';

          return `
          <div
            class="rp-doc-card ${isDeliverable ? 'is-core-deliverable' : ''}"
            data-action="open-preview"
            data-file-path="${escapeHtml(f.path)}"
            role="button"
            tabindex="0"
            title="${escapeHtml(f.path)}"
          >
            <div>
              <div class="rp-doc-card-top">
                <div class="rp-doc-badges-row">
                  <span class="rp-ft-badge ${escapeHtml(f.badgeClass)}">${escapeHtml(f.badge)}</span>
                  <span class="rp-output-source-badge ${escapeHtml(sourceMeta.className)}">${escapeHtml(sourceMeta.label)}</span>
                  ${versionCount > 1 ? `<span class="rp-version-badge" title="共 ${versionCount} 个版本">v${versionCount}</span>` : ''}
                </div>
                <span style="color:var(--rp-text-tertiary);">${svgIcon(f.icon, 15)}</span>
              </div>
              <div class="rp-doc-name">${escapeHtml(displayName)}</div>
              ${provTitle ? `<div class="rp-doc-provenance" title="来源对话：${escapeHtml(provTitle)}">来自：${escapeHtml(provTitle)}</div>` : ''}
              <div class="rp-doc-meta">
                <span>${escapeHtml(formatRelativeTime(f.modifiedAt))}</span>
                ${f.sourceDirName ? `<span>· ${escapeHtml(f.sourceDirName)}</span>` : ''}
                ${f.size ? `<span>· ${escapeHtml(formatBytes(f.size))}</span>` : ''}
              </div>
            </div>
            <div class="rp-doc-actions">
              <button
                type="button"
                class="rp-icon-btn rp-star-btn ${isDeliverable ? 'is-marked' : ''}"
                style="width:24px;height:24px;margin-right:auto;"
                data-action="toggle-mark-output"
                data-file-path="${escapeHtml(f.path)}"
                data-marked="${isDeliverable ? 'true' : 'false'}"
                data-stop-prop="true"
                title="${isDeliverable ? '取消标为核心产出' : '标为核心产出'}"
                aria-label="${isDeliverable ? '取消标为核心产出' : '标为核心产出'}"
                ${isMarking ? 'disabled' : ''}
              >
                ${svgIcon(isDeliverable ? 'star-filled' : 'star', 13)}
              </button>
              <button
                type="button"
                class="rp-icon-btn"
                style="width:24px;height:24px;"
                data-action="open-preview"
                data-file-path="${escapeHtml(f.path)}"
                data-stop-prop="true"
                title="在右侧抽屉高保真预览"
              >
                ${svgIcon('eye', 13)}
              </button>
              <button
                type="button"
                class="rp-icon-btn"
                style="width:24px;height:24px;"
                data-action="copy-sidecar-link"
                data-file-path="${escapeHtml(f.path)}"
                data-stop-prop="true"
                title="复制 Sidecar Studio 链接"
              >
                ${svgIcon('link', 13)}
              </button>
              <button
                type="button"
                class="rp-icon-btn"
                style="width:24px;height:24px;"
                data-action="open-local-file"
                data-file-path="${escapeHtml(f.path)}"
                data-stop-prop="true"
                title="使用本机软件打开"
              >
                ${svgIcon('external', 13)}
              </button>
            </div>
          </div>`;
        }).join('')}
      </div>`;

  return `
    <section class="rp-panel" aria-label="产出文档墙">
      <div class="rp-panel-head rp-outputs-head">
        <div class="rp-outputs-head-left">
          <h2 class="rp-panel-title">
            ${svgIcon('file-doc', 15)}
            <span>Outputs</span>
          </h2>
          <div class="rp-segmented-tabs" role="tablist" aria-label="产出视图切换">
            <button
              type="button"
              role="tab"
              aria-selected="${activeTab === 'deliverables' ? 'true' : 'false'}"
              class="rp-seg-tab ${activeTab === 'deliverables' ? 'active' : ''}"
              data-action="set-output-tab"
              data-tab="deliverables"
            >
              <span>核心产出</span>
              <span class="rp-seg-count">${deliverableCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected="${activeTab === 'all' ? 'true' : 'false'}"
              class="rp-seg-tab ${activeTab === 'all' ? 'active' : ''}"
              data-action="set-output-tab"
              data-tab="all"
            >
              <span>全部文件</span>
              <span class="rp-seg-count">${totalFound}</span>
            </button>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:4px;">
          <button
            type="button"
            class="rp-btn rp-btn-xs ${viewMode === 'strip' ? 'rp-btn-secondary' : 'rp-btn-ghost'}"
            data-action="set-output-view"
            data-mode="strip"
            title="横向卡片滚动"
          >
            ${svgIcon('cards', 13)}
            <span>横向</span>
          </button>
          <button
            type="button"
            class="rp-btn rp-btn-xs ${viewMode === 'grid' ? 'rp-btn-secondary' : 'rp-btn-ghost'}"
            data-action="set-output-view"
            data-mode="grid"
            title="展开网格视图"
          >
            ${svgIcon('grid', 13)}
            <span>网格</span>
          </button>
        </div>
      </div>

      <div class="rp-panel-body">
        <div class="rp-outputs-controls">
          <div class="rp-filter-pills">
            ${OUTPUT_FILTERS.map((opt) => {
              const cnt = opt.id === 'all' ? activeList.length : (counts[opt.id] || 0);
              return `<button
                type="button"
                class="rp-pill ${filter === opt.id ? 'active' : ''}"
                style="height:25px;padding:0 9px;font-size:11.5px;"
                data-action="set-output-filter"
                data-filter="${escapeHtml(opt.id)}"
              >
                <span>${escapeHtml(opt.label)}</span>
                ${cnt > 0 ? `<span style="opacity:0.75;">${cnt}</span>` : ''}
              </button>`;
            }).join('')}
          </div>
          ${activeTab === 'deliverables' && filteredCount > 0 ? `
            <span class="rp-outputs-filter-hint">已过滤 ${filteredCount} 个非成品文件</span>
          ` : ''}
        </div>
        ${cards}
      </div>
    </section>
  `;
}

function renderRecentsPanel(state, detail, project) {
  const allConvs = detail.conversations || [];
  const q = (state.convSearch || '').trim().toLowerCase();
  const filtered = q
    ? allConvs.filter((c) => {
        const chipList = Array.isArray(c.deliverables) ? c.deliverables : (c.outputs || []);
        const hay = `${c.title} ${c.summary} ${chipList.map((f) => f.name).join(' ')} ${(c.outputs || []).map((f) => f.name).join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
    : allConvs;

  const opt = state.optimisticConv && state.optimisticConv.projectId === project?.id
    ? state.optimisticConv
    : null;

  const optimisticHtml = opt
    ? `<article class="rp-conv-item rp-conv-optimistic" aria-live="polite">
        <div class="rp-conv-head">
          <div class="rp-conv-title" style="display:inline-flex;align-items:center;gap:7px;">
            <span class="rp-spinner rp-spinner-xs"></span>
            <span>正在创建新对话…</span>
          </div>
          <div class="rp-conv-meta">刚刚</div>
        </div>
        ${opt.prompt ? `<p class="rp-conv-summary">${escapeHtml(opt.prompt)}</p>` : ''}
      </article>`
    : '';

  const listHtml = (!opt && filtered.length === 0)
    ? `<div class="rp-empty-state" style="padding:26px 12px;">
        <div style="font-size:13px;">${allConvs.length === 0 ? '该项目暂无历史对话记录' : '没有匹配的历史对话'}</div>
      </div>`
    : `<div class="rp-conv-list">
        ${optimisticHtml}
        ${filtered.map((c) => {
          const isFocused = state.highlightConvId && state.highlightConvId === c.id;
          const hasDeliverables = Array.isArray(c.deliverables);
          const chipSource = hasDeliverables ? c.deliverables : (c.outputs || []);
          const visibleChips = chipSource.slice(0, 5);
          const totalDeliverables = hasDeliverables
            ? Math.max(Number(c.deliverableCount ?? chipSource.length), chipSource.length)
            : chipSource.length;
          const overflowCount = Math.max(0, totalDeliverables - visibleChips.length);

          const chips = visibleChips.map((f) => `
            <button
              type="button"
              class="rp-file-chip"
              data-action="open-preview"
              data-file-path="${escapeHtml(f.path)}"
              title="点击预览 ${escapeHtml(f.name)}"
            >
              <span class="rp-ft-badge ${escapeHtml(f.badgeClass)}" style="padding:0 4px;font-size:9.5px;">${escapeHtml(f.badge)}</span>
              <span>${escapeHtml(f.name)}</span>
            </button>
          `).join('');

          const moreChip = overflowCount > 0
            ? `<span class="rp-file-chip-more" title="该对话共有 ${totalDeliverables} 个核心交付物">+${overflowCount}</span>`
            : '';

          return `<article
            class="rp-conv-item ${isFocused ? 'is-focused' : ''}"
            data-conv-id="${escapeHtml(c.id)}"
          >
            <div class="rp-conv-head">
              <div class="rp-conv-title-row">
                <div class="rp-conv-title">${escapeHtml(c.title)}</div>
                ${c.isRunning ? '<span class="rp-conv-running-badge" title="对话正在运行中"><span class="rp-conv-running-dot" aria-hidden="true"></span>运行中</span>' : ''}
                ${c.isOutsideProject ? '<span class="rp-conv-origin-tag" title="该对话位于 Antigravity 原生左侧栏底部 Conversations 中">原生 Conversations</span>' : ''}
              </div>
              <div class="rp-conv-meta">
                ${escapeHtml(formatRelativeTime(c.updatedAt))}
                ${c.stepCount !== null ? ` · ${c.stepCount} 步` : ''}
              </div>
            </div>
            ${c.summary ? `<p class="rp-conv-summary">${escapeHtml(c.summary)}</p>` : ''}
            ${(chips || moreChip) ? `<div class="rp-conv-chips">${chips}${moreChip}</div>` : ''}
          </article>`;
        }).join('')}
      </div>`;

  return `
    <section class="rp-panel" aria-label="历史对话列表">
      <div class="rp-panel-head">
        <h2 class="rp-panel-title">
          ${svgIcon('chat', 15)}
          <span>Recents 历史对话</span>
          <span class="rp-count-pill">${allConvs.length}</span>
        </h2>
        <div class="rp-search-box" style="max-width:210px;min-width:140px;">
          ${svgIcon('search', 13)}
          <input
            type="search"
            class="rp-input"
            style="height:27px;font-size:12px;padding-left:28px;"
            data-input="conv-search"
            value="${escapeHtml(state.convSearch || '')}"
            placeholder="过滤对话…"
            aria-label="搜索历史对话"
          />
        </div>
      </div>
      <div class="rp-panel-body">
        ${listHtml}
      </div>
    </section>
  `;
}

const FALLBACK_PROGRESS_TEMPLATES = [
  { id: 'research_paper', label: '科研论文 7步' },
  { id: 'grant_proposal', label: '基金申报 7步' },
  { id: 'data_analysis', label: '数据分析 5步' },
];

const PROGRESS_TEMPLATE_SHORT_LABELS = {
  research_paper: '科研论文 7步',
  grant_proposal: '基金申报 7步',
  data_analysis: '数据分析 5步',
};

function formatTemplateButtonLabel(tpl) {
  if (!tpl) return '';
  if (PROGRESS_TEMPLATE_SHORT_LABELS[tpl.id]) {
    return PROGRESS_TEMPLATE_SHORT_LABELS[tpl.id];
  }
  const name = String(tpl.name || tpl.label || tpl.id || '').trim();
  const count = Array.isArray(tpl.steps) ? tpl.steps.length : 0;
  if (!count || /步/.test(name)) return name;
  return `${name} ${count}步`;
}

function renderProgressCard(state, detail) {
  const progress = detail?.progress || {};
  const steps = Array.isArray(progress.steps) ? progress.steps : [];
  const stats = progress.stats || {};
  const total = Number.isFinite(Number(stats.total)) ? Number(stats.total) : steps.length;
  const done = Number.isFinite(Number(stats.done))
    ? Number(stats.done)
    : steps.filter((s) => s?.status === 'done').length;
  const percent = Number.isFinite(Number(stats.percent))
    ? Math.max(0, Math.min(100, Number(stats.percent)))
    : (total > 0 ? Math.round((done / total) * 100) : 0);
  const source = progress.source || (steps.length > 0 ? 'manual' : 'empty');
  const syncedConv = progress.syncedConversation && Array.isArray(progress.syncedConversation.steps) && progress.syncedConversation.steps.length > 0
    ? progress.syncedConversation
    : null;
  const templates = Array.isArray(progress.templates) && progress.templates.length > 0
    ? progress.templates.map((t) => ({ id: t.id, label: formatTemplateButtonLabel(t) }))
    : FALLBACK_PROGRESS_TEMPLATES;

  const collapsed = Boolean(state.progressCollapsed);
  const saving = Boolean(state.savingProgress);

  const addFormHtml = state.addingProgressStep
    ? `<div class="rp-progress-add-form">
        <input
          type="text"
          class="rp-input rp-progress-add-input"
          data-input="progress-new-title"
          value="${escapeHtml(state.progressNewTitle || '')}"
          placeholder="输入新步骤，按 Enter 添加…"
          aria-label="新推进步骤标题"
          ${saving ? 'disabled' : ''}
        />
        <div class="rp-progress-add-btns">
          <button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="submit-add-progress" ${saving ? 'disabled' : ''}>
            ${saving ? '添加中…' : '添加'}
          </button>
          <button type="button" class="rp-btn rp-btn-xs rp-btn-ghost" data-action="cancel-add-progress" ${saving ? 'disabled' : ''}>
            取消
          </button>
        </div>
      </div>`
    : '';

  let bodyContent = '';
  if (steps.length === 0) {
    bodyContent = `
      <div class="rp-progress-empty">
        <div class="rp-progress-empty-text">暂无推进步骤，可一键套用科研模板或点击右上角 <code>+</code> 自定义：</div>
        <div class="rp-progress-templates">
          ${templates.map((tpl) => `
            <button
              type="button"
              class="rp-progress-tpl-btn"
              data-action="apply-progress-template"
              data-template-id="${escapeHtml(tpl.id)}"
              ${saving ? 'disabled' : ''}
            >
              ${escapeHtml(tpl.label)}
            </button>
          `).join('')}
        </div>
      </div>
      ${addFormHtml}
    `;
  } else {
    bodyContent = `
      <ol class="rp-progress-list">
        ${steps.map((step, idx) => {
          const st = step?.status === 'done'
            ? 'done'
            : (step?.status === 'in_progress' ? 'in_progress' : 'pending');
          const statusClass = st === 'done' ? 'is-done' : (st === 'in_progress' ? 'is-in-progress' : 'is-pending');
          const statusLabel = st === 'done' ? '已完成' : (st === 'in_progress' ? '进行中' : '待开始');
          const stepId = String(step?.id || '');
          const isFirst = idx === 0;
          const isLast = idx === steps.length - 1;
          return `<li class="rp-progress-step ${statusClass}">
            <button
              type="button"
              class="rp-progress-node"
              data-action="toggle-progress-step"
              data-step-id="${escapeHtml(stepId)}"
              title="当前：${statusLabel}（点击切换状态）"
              aria-label="步骤 ${idx + 1}：${escapeHtml(step?.title || '')}，当前${statusLabel}，点击切换状态"
              ${saving ? 'disabled' : ''}
            >
              ${st === 'done' ? svgIcon('check', 12) : `<span>${idx + 1}</span>`}
            </button>
            <span class="rp-progress-step-title" title="${escapeHtml(step?.title || '')}">${escapeHtml(step?.title || '')}</span>
            <div class="rp-progress-step-actions">
              <button
                type="button"
                class="rp-progress-row-btn"
                data-action="move-progress-step"
                data-step-id="${escapeHtml(stepId)}"
                data-direction="up"
                title="上移"
                aria-label="上移步骤"
                ${(isFirst || saving) ? 'disabled' : ''}
              >
                ${svgIcon('chevron-up', 12)}
              </button>
              <button
                type="button"
                class="rp-progress-row-btn"
                data-action="move-progress-step"
                data-step-id="${escapeHtml(stepId)}"
                data-direction="down"
                title="下移"
                aria-label="下移步骤"
                ${(isLast || saving) ? 'disabled' : ''}
              >
                ${svgIcon('chevron-down', 12)}
              </button>
              <button
                type="button"
                class="rp-progress-row-btn is-danger"
                data-action="delete-progress-step"
                data-step-id="${escapeHtml(stepId)}"
                title="删除步骤"
                aria-label="删除步骤"
                ${saving ? 'disabled' : ''}
              >
                ${svgIcon('trash', 11)}
              </button>
            </div>
          </li>`;
        }).join('')}
      </ol>
      ${addFormHtml}
    `;
  }

  return `
    <section class="rp-panel rp-progress-card ${collapsed ? 'is-collapsed' : ''}" aria-label="推进进度 Progress">
      <div class="rp-panel-head rp-progress-head">
        <button
          type="button"
          class="rp-progress-toggle"
          data-action="toggle-progress-collapse"
          aria-expanded="${collapsed ? 'false' : 'true'}"
        >
          <span class="rp-progress-title">Progress</span>
          ${svgIcon(collapsed ? 'chevron-right' : 'chevron-down', 14, 'rp-progress-chevron')}
          ${total > 0 ? `<span class="rp-count-pill rp-progress-pill">${done}/${total}</span>` : ''}
          ${source === 'conversation' ? '<span class="rp-progress-sync-badge" title="自动识别自最近对话的步骤计划">对话同步</span>' : ''}
        </button>
        <div class="rp-progress-head-actions">
          ${syncedConv ? `
            <button
              type="button"
              class="rp-icon-btn rp-progress-head-btn"
              data-action="sync-progress-conv"
              title="从对话「${escapeHtml(syncedConv.conversationTitle || '最近对话')}」同步最新进度"
              aria-label="同步对话进度"
              ${saving ? 'disabled' : ''}
            >
              ${svgIcon('refresh', 13)}
            </button>
          ` : ''}
          <button
            type="button"
            class="rp-icon-btn rp-progress-head-btn"
            data-action="start-add-progress"
            title="添加推进步骤"
            aria-label="添加推进步骤"
            ${saving ? 'disabled' : ''}
          >
            ${svgIcon('plus', 14)}
          </button>
        </div>
      </div>
      <div class="rp-progress-bar-track" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100" aria-label="总体进度 ${percent}%">
        <div class="rp-progress-bar-fill" style="width:${percent}%;"></div>
      </div>
      ${!collapsed ? `<div class="rp-panel-body rp-progress-body">${bodyContent}</div>` : ''}
    </section>
  `;
}

function renderInstructionsCard(state, detail, project) {
  const ins = detail.instructions || {};
  const hasFolder = (project.folders || []).length > 0 && ins.writable !== false;
  const content = ins.content || '';
  const pathText = ins.path || ins.filePath || (hasFolder ? `${project.folders[0].path}/AGENTS.md` : '');
  const editing = Boolean(state.editingInstructions);

  let bodyHtml = '';
  if (!hasFolder) {
    bodyHtml = `<div style="font-size:12.3px;color:var(--rp-text-secondary);line-height:1.55;">
      该项目尚未绑定本地目录，无法读写 <code>AGENTS.md</code>。请先在下方 <strong>Context</strong> 卡片中添加一个本地科研目录。
    </div>`;
  } else if (editing) {
    bodyHtml = `
      <textarea
        class="rp-textarea"
        style="min-height:150px;font-family:var(--rp-font-mono);font-size:12px;"
        data-input="instructions-draft"
        placeholder="# 项目科研规范与背景说明&#10;- 研究设计、数据源与纳入排除标准&#10;- 统计软件与图表输出要求"
      >${escapeHtml(state.instructionsDraft ?? content)}</textarea>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px;gap:8px;">
        <span style="font-size:11px;color:var(--rp-text-tertiary);">${(state.instructionsDraft ?? content).length} 字符</span>
        <div style="display:flex;gap:6px;">
          <button type="button" class="rp-btn rp-btn-xs rp-btn-secondary" data-action="cancel-edit-instructions">取消</button>
          <button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="save-instructions" ${state.savingInstructions ? 'disabled' : ''}>
            ${state.savingInstructions ? '保存中…' : '保存到 AGENTS.md'}
          </button>
        </div>
      </div>
    `;
  } else {
    bodyHtml = content.trim()
      ? `<div class="rp-instructions-preview">${escapeHtml(content)}</div>
         <div class="rp-meta-caption">${content.length} 字符 · ${escapeHtml(pathText)}</div>`
      : `<div style="font-size:12.3px;color:var(--rp-text-tertiary);line-height:1.5;">
          尚未配置项目 <code>AGENTS.md</code> 指令。点击右上角「编辑」写下研究设计、统计口径与写作风格约定。
        </div>`;
  }

  return `
    <section class="rp-panel" aria-label="项目指令 Instructions">
      <div class="rp-panel-head">
        <h3 class="rp-panel-title">
          ${svgIcon('book', 14)}
          <span>Instructions</span>
        </h3>
        ${hasFolder && !editing ? `
          <button type="button" class="rp-btn rp-btn-xs rp-btn-ghost" data-action="start-edit-instructions">
            ${svgIcon(content.trim() ? 'edit' : 'plus', 13)}
            <span>${content.trim() ? '编辑' : '添加'}</span>
          </button>
        ` : ''}
      </div>
      <div class="rp-panel-body">${bodyHtml}</div>
    </section>
  `;
}

function renderMemoryCard(state, detail) {
  const mem = detail.memory || {};
  const entries = Array.isArray(mem.entries) ? mem.entries : [];
  const rawMarkdown = mem.rawContent ?? mem.rawMarkdown ?? mem.content ?? '';
  const rawMode = Boolean(state.memoryRawMode);

  let bodyHtml = '';
  if (rawMode) {
    bodyHtml = `
      <textarea
        class="rp-textarea"
        style="min-height:150px;font-family:var(--rp-font-mono);font-size:12px;"
        data-input="memory-raw-draft"
        placeholder="# Research Memory"
      >${escapeHtml(state.memoryRawDraft ?? rawMarkdown)}</textarea>
      <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px;">
        <button type="button" class="rp-btn rp-btn-xs rp-btn-secondary" data-action="toggle-memory-raw">返回条目视图</button>
        <button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="save-memory-raw" ${state.savingMemory ? 'disabled' : ''}>
          ${state.savingMemory ? '保存中…' : '保存原文'}
        </button>
      </div>
    `;
  } else {
    const listHtml = entries.length === 0
      ? `<div style="font-size:12.3px;color:var(--rp-text-tertiary);">暂无项目记忆，点击右上角 <code>+</code> 记录关键假设、样本量、协变量口径或阶段性发现。</div>`
      : `<div class="rp-memory-list">
          ${entries.map((entry) => {
            const eid = entry.id || entry.entryId || '';
            const confirming = state.confirmDeleteMemoryId === eid;
            return `<div class="rp-memory-item">
              <div class="rp-memory-item-head">
                <span class="rp-tag-chip">${escapeHtml(entry.tag || '研究记录')}</span>
                ${confirming ? `
                  <span class="rp-inline-confirm">
                    <span>删除？</span>
                    <button type="button" class="rp-btn rp-btn-xs rp-btn-danger" style="height:20px;padding:0 6px;" data-action="confirm-delete-memory" data-entry-id="${escapeHtml(eid)}">确定</button>
                    <button type="button" class="rp-btn rp-btn-xs rp-btn-ghost" style="height:20px;padding:0 5px;" data-action="cancel-delete-memory">取消</button>
                  </span>
                ` : `
                  <button type="button" class="rp-icon-btn" style="width:22px;height:22px;" data-action="ask-delete-memory" data-entry-id="${escapeHtml(eid)}" title="删除此条记忆">
                    ${svgIcon('trash', 12)}
                  </button>
                `}
              </div>
              <div style="color:var(--rp-text-primary);white-space:pre-wrap;word-break:break-word;">${escapeHtml(entry.text || '')}</div>
              ${(entry.date || entry.createdAt) ? `<div style="margin-top:4px;font-size:10.8px;color:var(--rp-text-tertiary);">${escapeHtml(entry.date || formatRelativeTime(entry.createdAt))}</div>` : ''}
            </div>`;
          }).join('')}
        </div>`;

    const addForm = state.addingMemory
      ? `<div class="rp-inline-form">
          <input
            type="text"
            class="rp-input"
            style="font-size:12px;padding:5px 8px;"
            data-input="memory-new-tag"
            value="${escapeHtml(state.memoryNewTag || '')}"
            placeholder="标签（例如：样本口径 / 敏感性分析 / 审稿意见）"
          />
          <textarea
            class="rp-textarea"
            style="min-height:64px;font-size:12.5px;"
            data-input="memory-new-text"
            placeholder="输入要记录的项目记忆内容…"
          >${escapeHtml(state.memoryNewText || '')}</textarea>
          <div style="display:flex;justify-content:flex-end;gap:6px;">
            <button type="button" class="rp-btn rp-btn-xs rp-btn-secondary" data-action="cancel-add-memory">取消</button>
            <button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="submit-add-memory" ${state.savingMemory ? 'disabled' : ''}>
              ${state.savingMemory ? '保存中…' : '添加记忆'}
            </button>
          </div>
        </div>`
      : '';

    bodyHtml = `${listHtml}${addForm}`;
  }

  return `
    <section class="rp-panel" aria-label="科研记忆 Memory">
      <div class="rp-panel-head">
        <h3 class="rp-panel-title">
          ${svgIcon('brain', 14)}
          <span>Memory</span>
          ${entries.length > 0 ? `<span class="rp-count-pill">${entries.length}</span>` : ''}
        </h3>
        <div style="display:flex;align-items:center;gap:3px;">
          <button
            type="button"
            class="rp-btn rp-btn-xs rp-btn-ghost"
            data-action="toggle-memory-raw"
            title="切换 Markdown 原文编辑"
          >
            <span>${rawMode ? '条目' : 'Markdown'}</span>
          </button>
          ${!rawMode ? `
            <button type="button" class="rp-icon-btn" style="width:24px;height:24px;" data-action="start-add-memory" title="添加科研记忆">
              ${svgIcon('plus', 14)}
            </button>
          ` : ''}
        </div>
      </div>
      <div class="rp-panel-body">${bodyHtml}</div>
    </section>
  `;
}

function renderContextCard(state, project) {
  const folders = project.folders || [];

  const listHtml = folders.length === 0
    ? `<div style="font-size:12.3px;color:var(--rp-text-tertiary);">暂未绑定本地目录，点击右上角 <code>+</code> 添加课题所在文件夹。</div>`
    : `<div class="rp-folder-list">
        ${folders.map((f) => {
          const isResearchDir = Boolean(f.isResearchDir || f.source === 'research_dir');
          const isNative = !isResearchDir && Boolean(f.isNative || f.source === 'native');
          const tagClass = isResearchDir ? 'research' : (isNative ? 'native' : '');
          const tagLabel = isResearchDir ? '课题目录' : (isNative ? '原生' : '扩展');
          const canRemove = !isResearchDir && !isNative;
          return `<div class="rp-folder-item">
            <div class="rp-folder-info">
              <div class="rp-folder-name">
                <span>${escapeHtml(f.name)}</span>
                <span class="rp-source-tag ${tagClass}" style="font-size:10px;padding:0 5px;">${tagLabel}</span>
                ${f.gitBranch ? `<span class="rp-git-pill">${svgIcon('git', 11)} ${escapeHtml(f.gitBranch)}</span>` : ''}
                ${f.exists === false ? `<span style="font-size:10.5px;color:var(--rp-text-danger);">路径不存在</span>` : ''}
              </div>
              <div class="rp-folder-path">${escapeHtml(f.path)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:2px;flex-shrink:0;">
              <button
                type="button"
                class="rp-icon-btn"
                style="width:24px;height:24px;"
                data-action="reveal-folder"
                data-folder-path="${escapeHtml(f.path)}"
                title="在 Finder 中打开目录"
              >
                ${svgIcon('folder-open', 13)}
              </button>
              ${canRemove ? `
                <button
                  type="button"
                  class="rp-icon-btn"
                  style="width:24px;height:24px;color:var(--rp-text-danger);"
                  data-action="remove-folder"
                  data-folder-path="${escapeHtml(f.path)}"
                  title="移除扩展目录"
                >
                  ${svgIcon('close', 13)}
                </button>
              ` : ''}
            </div>
          </div>`;
        }).join('')}
      </div>`;

  const addForm = state.addingFolder
    ? `<div class="rp-inline-form">
        <input
          type="text"
          class="rp-input"
          style="font-family:var(--rp-font-mono);font-size:11.8px;"
          data-input="new-folder-path"
          value="${escapeHtml(state.newFolderPath || '')}"
          placeholder="~/Desktop/科研项目/数据目录"
        />
        <div style="display:flex;justify-content:flex-end;gap:6px;">
          <button type="button" class="rp-btn rp-btn-xs rp-btn-secondary" data-action="cancel-add-folder">取消</button>
          <button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="submit-add-folder" ${state.savingFolder ? 'disabled' : ''}>
            ${state.savingFolder ? '添加中…' : '绑定目录'}
          </button>
        </div>
      </div>`
    : '';

  return `
    <section class="rp-panel" aria-label="绑定目录 Context">
      <div class="rp-panel-head">
        <h3 class="rp-panel-title">
          ${svgIcon('folder', 14)}
          <span>Context</span>
          <span class="rp-count-pill">${folders.length}</span>
        </h3>
        <button type="button" class="rp-icon-btn" style="width:24px;height:24px;" data-action="start-add-folder" title="添加额外本地目录">
          ${svgIcon('plus', 14)}
        </button>
      </div>
      <div class="rp-panel-body">
        ${listHtml}
        ${addForm}
      </div>
    </section>
  `;
}

function renderScheduledCard(detail) {
  const autos = Array.isArray(detail.automations) ? detail.automations : [];

  const bodyHtml = autos.length === 0
    ? `<div style="font-size:12.3px;color:var(--rp-text-tertiary);line-height:1.5;">
        该项目暂无关联的定时自动化任务。可在对话中使用 <code>/automation</code> 创建定时文献追踪或数据汇总任务。
      </div>`
    : `<div class="rp-auto-list">
        ${autos.map((a) => {
          const enabled = a.enabled !== false && a.status !== 'disabled' && a.status !== 'paused';
          return `<div class="rp-auto-item">
            <div class="rp-auto-head">
              <span>${escapeHtml(a.displayName || a.name || a.title || '定时任务')}</span>
              <span class="rp-source-tag ${enabled ? 'native' : ''}" style="font-size:10px;">${enabled ? '已启用' : '已暂停'}</span>
            </div>
            ${a.cron || a.schedule ? `<div class="rp-cron-code">${escapeHtml(a.cron || a.schedule)}</div>` : ''}
            ${(a.description || a.prompt) ? `<div style="font-size:11.5px;color:var(--rp-text-secondary);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(a.description || a.prompt)}</div>` : ''}
          </div>`;
        }).join('')}
      </div>`;

  return `
    <section class="rp-panel" aria-label="定时任务 Scheduled">
      <div class="rp-panel-head">
        <h3 class="rp-panel-title">
          ${svgIcon('clock', 14)}
          <span>Scheduled</span>
          ${autos.length > 0 ? `<span class="rp-count-pill">${autos.length}</span>` : ''}
        </h3>
      </div>
      <div class="rp-panel-body">${bodyHtml}</div>
    </section>
  `;
}

export function renderProjectDetail(state) {
  if (state.loadingDetail && !state.activeDetail) {
    return `<div class="rp-loading-box">
      <span class="rp-spinner"></span>
      <span>正在加载科研项目详情、产出文档与历史对话…</span>
    </div>`;
  }

  const detail = state.activeDetail;
  const project = detail?.project || (state.projects || []).find((p) => p.id === state.activeProjectId);

  if (!project) {
    return `<div class="rp-empty-state">
      <div class="rp-empty-title">未找到该项目</div>
      <button type="button" class="rp-btn rp-btn-secondary" style="margin-top:12px;" data-action="go-overview">返回 Projects 总览</button>
    </div>`;
  }

  const deleteControl = project.isCustom
    ? (state.confirmDeleteProject
        ? `<span class="rp-inline-confirm">
            <span>确认删除？</span>
            <button type="button" class="rp-btn rp-btn-xs rp-btn-danger" data-action="confirm-delete-project">确认删除</button>
            <button type="button" class="rp-btn rp-btn-xs rp-btn-ghost" data-action="cancel-delete-project">取消</button>
          </span>`
        : `<button type="button" class="rp-btn rp-btn-sm rp-btn-ghost" style="color:var(--rp-text-danger);" data-action="ask-delete-project" title="删除自定义科研项目">
            ${svgIcon('trash', 13)}
            <span>删除</span>
          </button>`)
    : `<button type="button" class="rp-btn rp-btn-sm rp-btn-secondary" data-action="toggle-archive-project" title="${project.archived ? '取消归档' : '归档此原生项目'}">
        ${svgIcon('archive', 13)}
        <span>${project.archived ? '恢复活跃' : '归档'}</span>
      </button>`;

  const tagsHtml = (project.tags || []).map((t) => `<span class="rp-tag-chip">#${escapeHtml(t)}</span>`).join('');
  const sourceBadge = getProjectSourceBadge(project);

  return `
    <div class="rp-detail-wrap">
      <header class="rp-breadcrumb-bar">
        <div class="rp-breadcrumb">
          <button type="button" class="rp-crumb-link" data-action="go-overview">Projects</button>
          <span style="color:var(--rp-text-tertiary);">/</span>
          <h1 class="rp-crumb-current" title="${escapeHtml(project.name)}">${escapeHtml(project.name)}</h1>
          <span class="rp-source-tag ${escapeHtml(sourceBadge.className)}">${escapeHtml(sourceBadge.label)}</span>
        </div>

        <div class="rp-detail-controls">
          <button
            type="button"
            class="rp-icon-btn ${project.pinned ? 'pinned' : ''}"
            data-action="toggle-pin"
            data-project-id="${escapeHtml(project.id)}"
            title="${project.pinned ? '取消置顶' : '置顶到左侧树'}"
          >
            ${svgIcon('pin', 15)}
          </button>

          <select
            class="rp-select"
            style="height:29px;font-size:12px;"
            data-change="update-project-stage"
            aria-label="修改科研阶段"
          >
            ${STAGES.map((s) => `
              <option value="${escapeHtml(s.id)}" ${(project.archived ? 'archived' : project.stage) === s.id ? 'selected' : ''}>
                阶段：${escapeHtml(s.label)}
              </option>
            `).join('')}
          </select>

          <button type="button" class="rp-btn rp-btn-sm rp-btn-secondary" data-action="open-edit-modal">
            ${svgIcon('edit', 13)}
            <span>编辑信息</span>
          </button>

          ${deleteControl}
        </div>
      </header>

      ${(project.description || tagsHtml) ? `
        <div class="rp-detail-desc-line">
          ${project.description ? `<span>${escapeHtml(project.description)}</span>` : ''}
          ${tagsHtml}
        </div>
      ` : ''}

      <div class="rp-detail-grid">
        <div class="rp-detail-main">
          ${renderComposerCard(state, detail || {}, project)}
          ${renderOutputsPanel(state, detail || {})}
          ${renderRecentsPanel(state, detail || {}, project)}
        </div>

        <aside class="rp-detail-rail" aria-label="项目元信息">
          ${renderProgressCard(state, detail || {})}
          ${renderInstructionsCard(state, detail || {}, project)}
          ${renderMemoryCard(state, detail || {})}
          ${renderContextCard(state, project)}
          ${renderScheduledCard(detail || {})}
        </aside>
      </div>
    </div>
  `;
}

export function renderEditProjectModal(state) {
  if (!state.editModalOpen) return '';
  const form = state.editForm || {};
  const submitting = Boolean(state.editSubmitting);

  return `
    <div class="rp-modal-backdrop" data-action="close-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="rp-edit-modal-title">
      <div class="rp-modal" data-stop-prop="true">
        <div class="rp-modal-head">
          <h2 id="rp-edit-modal-title" class="rp-modal-title">编辑项目信息</h2>
          <button type="button" class="rp-icon-btn" data-action="close-edit-modal" aria-label="关闭">
            ${svgIcon('close', 16)}
          </button>
        </div>

        <form data-submit="edit-project-form">
          <div class="rp-field">
            <label for="rp-edit-name">项目名称 *</label>
            <input
              id="rp-edit-name"
              name="name"
              type="text"
              class="rp-input"
              required
              value="${escapeHtml(form.name || '')}"
            />
          </div>

          <div class="rp-field">
            <label for="rp-edit-stage">科研阶段</label>
            <select id="rp-edit-stage" name="stage" class="rp-input">
              ${STAGES.map((s) => `
                <option value="${escapeHtml(s.id)}" ${(form.stage || 'analysis') === s.id ? 'selected' : ''}>
                  ${escapeHtml(s.label)} (${escapeHtml(s.en)})
                </option>
              `).join('')}
            </select>
          </div>

          <div class="rp-field">
            <label for="rp-edit-desc">课题简介</label>
            <textarea
              id="rp-edit-desc"
              name="description"
              class="rp-textarea"
              placeholder="简要说明课题背景、数据源与阶段目标…"
            >${escapeHtml(form.description || '')}</textarea>
          </div>

          <div class="rp-field">
            <label for="rp-edit-tags">标签（逗号分隔）</label>
            <input
              id="rp-edit-tags"
              name="tags"
              type="text"
              class="rp-input"
              value="${escapeHtml(form.tags || '')}"
              placeholder="CHARLS, 预测模型, 论文撰稿"
            />
          </div>

          <div class="rp-modal-foot">
            <button type="button" class="rp-btn rp-btn-secondary" data-action="close-edit-modal">取消</button>
            <button type="submit" class="rp-btn rp-btn-primary" ${submitting ? 'disabled' : ''}>
              ${submitting ? '保存中…' : '保存更改'}
            </button>
          </div>
        </form>
      </div>
    </div>
  `;
}
