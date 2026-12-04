import {
  escapeHtml,
  formatBytes,
  formatRelativeTime,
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

function renderComposerCard(state) {
  const c = state.composer || {};
  const submitting = Boolean(state.composerSubmitting);
  const fallback = state.composerBridgeFallback;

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

  return `
    <section class="rp-panel rp-composer" aria-label="新建项目对话">
      <textarea
        class="rp-composer-textarea"
        data-input="composer-prompt"
        placeholder="在此直接输入科研任务，Antigravity 将自动拟定对话标题…"
      >${escapeHtml(c.prompt || '')}</textarea>
      <div class="rp-composer-foot">
        <div class="rp-composer-options">
          <select class="rp-select" style="height:28px;font-size:12px;max-width:260px;" data-change="composer-model" aria-label="选择模型">
            ${renderComposerModelOptions(state)}
          </select>
          <label class="rp-checkbox-label">
            <input
              type="checkbox"
              data-change="composer-sidecar-hint"
              ${c.withSidecarPreviewHint !== false ? 'checked' : ''}
            />
            <span>联动 Sidecar Studio 预览</span>
          </label>
        </div>
        <button
          type="button"
          class="rp-btn rp-btn-sm rp-btn-primary"
          data-action="submit-composer"
          ${submitting ? 'disabled' : ''}
        >
          ${svgIcon('send', 13)}
          <span>${submitting ? '正在创建…' : '新建项目对话'}</span>
        </button>
      </div>
      ${fallbackHtml}
    </section>
  `;
}

function renderOutputsPanel(state, detail) {
  const allOutputs = detail.outputs || [];
  const filter = state.outputFilter || 'all';
  const viewMode = state.outputViewMode || 'strip';

  const counts = {};
  for (const f of allOutputs) {
    counts[f.group] = (counts[f.group] || 0) + 1;
  }

  const filtered = filter === 'all'
    ? allOutputs
    : allOutputs.filter((f) => f.group === filter);

  const cards = filtered.length === 0
    ? `<div class="rp-empty-state" style="padding:26px 12px;">
        <div style="font-size:13px;">${allOutputs.length === 0 ? '暂未扫描到产出文档（支持 Word、Excel/CSV、PPT、PDF、Markdown 与图片）' : '当前筛选类型下暂无产出文档'}</div>
      </div>`
    : `<div class="${viewMode === 'grid' ? 'rp-outputs-grid' : 'rp-outputs-strip'}">
        ${filtered.map((f) => `
          <div
            class="rp-doc-card"
            data-action="open-preview"
            data-file-path="${escapeHtml(f.path)}"
            role="button"
            tabindex="0"
            title="${escapeHtml(f.path)}"
          >
            <div>
              <div class="rp-doc-card-top">
                <span class="rp-ft-badge ${escapeHtml(f.badgeClass)}">${escapeHtml(f.badge)}</span>
                <span style="color:var(--rp-text-tertiary);">${svgIcon(f.icon, 15)}</span>
              </div>
              <div class="rp-doc-name">${escapeHtml(f.name)}</div>
              <div class="rp-doc-meta">
                <span>${escapeHtml(formatRelativeTime(f.modifiedAt))}</span>
                ${f.sourceDirName ? `<span>· ${escapeHtml(f.sourceDirName)}</span>` : ''}
                ${f.size ? `<span>· ${escapeHtml(formatBytes(f.size))}</span>` : ''}
              </div>
            </div>
            <div class="rp-doc-actions">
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
          </div>
        `).join('')}
      </div>`;

  return `
    <section class="rp-panel" aria-label="产出文档墙">
      <div class="rp-panel-head">
        <h2 class="rp-panel-title">
          ${svgIcon('file-doc', 15)}
          <span>Outputs 产出文档</span>
          <span class="rp-count-pill">${allOutputs.length}</span>
        </h2>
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
              const cnt = opt.id === 'all' ? allOutputs.length : (counts[opt.id] || 0);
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
        </div>
        ${cards}
      </div>
    </section>
  `;
}

function renderRecentsPanel(state, detail) {
  const allConvs = detail.conversations || [];
  const q = (state.convSearch || '').trim().toLowerCase();
  const filtered = q
    ? allConvs.filter((c) => {
        const hay = `${c.title} ${c.summary} ${(c.outputs || []).map((f) => f.name).join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
    : allConvs;

  const listHtml = filtered.length === 0
    ? `<div class="rp-empty-state" style="padding:26px 12px;">
        <div style="font-size:13px;">${allConvs.length === 0 ? '该项目暂无历史对话记录' : '没有匹配的历史对话'}</div>
      </div>`
    : `<div class="rp-conv-list">
        ${filtered.map((c) => {
          const isFocused = state.highlightConvId && state.highlightConvId === c.id;
          const chips = (c.outputs || []).slice(0, 6).map((f) => `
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

          return `<article class="rp-conv-item" ${isFocused ? 'style="background:var(--rp-bg-info);margin:0 -10px;padding:12px 10px;border-radius:8px;"' : ''}>
            <div class="rp-conv-head">
              <div class="rp-conv-title">${escapeHtml(c.title)}</div>
              <div class="rp-conv-meta">
                ${escapeHtml(formatRelativeTime(c.updatedAt))}
                ${c.stepCount !== null ? ` · ${c.stepCount} 步` : ''}
              </div>
            </div>
            ${c.summary ? `<p class="rp-conv-summary">${escapeHtml(c.summary)}</p>` : ''}
            ${chips ? `<div class="rp-conv-chips">${chips}</div>` : ''}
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
          ${renderComposerCard(state)}
          ${renderOutputsPanel(state, detail || {})}
          ${renderRecentsPanel(state, detail || {})}
        </div>

        <aside class="rp-detail-rail" aria-label="项目元信息">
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
