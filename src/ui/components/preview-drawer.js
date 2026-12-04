import {
  classifyFile,
  escapeHtml,
  formatBytes,
  formatDateTime,
  getOutputSourceMeta,
  getSidecarMarkdownLink,
  sanitizeHtml,
  svgIcon,
} from '../utils.js';

function isSafeImageSrc(src) {
  if (typeof src !== 'string') return false;
  return src.startsWith('data:image/') || src.startsWith('blob:');
}

function renderHtmlPreview(data) {
  const warnings = Array.isArray(data.warnings) ? data.warnings.filter(Boolean) : [];
  const warningHtml = warnings.length > 0
    ? `<details class="rp-warnings-details">
        <summary>文档转换提示（${warnings.length} 条）</summary>
        <ul style="margin:6px 0 0;padding-left:18px;">
          ${warnings.map((w) => `<li>${escapeHtml(typeof w === 'string' ? w : (w.message || JSON.stringify(w)))}</li>`).join('')}
        </ul>
      </details>`
    : '';

  const safeHtml = sanitizeHtml(data.html || '');
  return `
    ${warningHtml}
    <article class="rp-doc-prose">${safeHtml || '<p style="color:var(--rp-text-tertiary);">（文档内容为空）</p>'}</article>
  `;
}

function renderSheetsPreview(data, state) {
  const sheets = Array.isArray(data.sheets) ? data.sheets : [];
  if (sheets.length === 0) {
    return `<div class="rp-empty-state">表格中未检测到可预览的工作表数据。</div>`;
  }

  const activeIdx = Math.min(Math.max(0, state.previewSheetIdx || 0), sheets.length - 1);
  const sheet = sheets[activeIdx];
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const headers = Array.isArray(sheet.headers) && sheet.headers.length > 0
    ? sheet.headers
    : (rows.length > 0 ? rows[0] : []);
  const bodyRows = Array.isArray(sheet.headers) && sheet.headers.length > 0
    ? rows
    : rows.slice(1);

  const totalRows = sheet.totalRows ?? sheet.rowCount ?? rows.length;
  const truncated = Boolean(sheet.truncated || (totalRows > rows.length));

  const tabsHtml = sheets.length > 1
    ? `<div class="rp-sheet-tabs" role="tablist">
        ${sheets.map((s, idx) => `
          <button
            type="button"
            class="rp-pill ${idx === activeIdx ? 'active' : ''}"
            data-action="select-preview-sheet"
            data-sheet-idx="${idx}"
            role="tab"
            aria-selected="${idx === activeIdx ? 'true' : 'false'}"
          >
            ${escapeHtml(s.name || `Sheet ${idx + 1}`)}
          </button>
        `).join('')}
      </div>`
    : '';

  const noticeHtml = truncated
    ? `<div class="rp-notice-box">
        当前工作表仅预览前 ${rows.length} 行（共约 ${totalRows} 行）。如需筛选或查看完整数据表，请复制到 Sidecar Studio 或用本机软件打开。
      </div>`
    : '';

  const colCount = Math.max(
    headers.length,
    ...bodyRows.slice(0, 50).map((r) => (Array.isArray(r) ? r.length : 0)),
    1
  );

  const headCells = Array.from({ length: colCount }, (_, ci) => {
    const val = headers[ci] ?? `Col ${ci + 1}`;
    return `<th title="${escapeHtml(val)}">${escapeHtml(val)}</th>`;
  }).join('');

  const bodyHtml = bodyRows.length === 0
    ? `<tr><td colspan="${colCount + 1}" style="text-align:center;color:var(--rp-text-tertiary);padding:20px;">（无数据行）</td></tr>`
    : bodyRows.map((row, ri) => {
        const arr = Array.isArray(row) ? row : [row];
        const cells = Array.from({ length: colCount }, (_, ci) => {
          const val = arr[ci] ?? '';
          return `<td title="${escapeHtml(val)}">${escapeHtml(val)}</td>`;
        }).join('');
        return `<tr><td class="rp-row-idx">${ri + 1}</td>${cells}</tr>`;
      }).join('');

  return `
    ${tabsHtml}
    ${noticeHtml}
    <div class="rp-sheet-wrap">
      <table class="rp-sheet-table">
        <thead>
          <tr><th class="rp-row-idx">#</th>${headCells}</tr>
        </thead>
        <tbody>${bodyHtml}</tbody>
      </table>
    </div>
  `;
}

function renderPdfPagesPreview(data, state) {
  const pages = Array.isArray(data.pages) ? data.pages : [];
  const totalPages = data.totalPages || pages.length;
  const truncated = Boolean(data.truncatedPages || totalPages > pages.length);
  const zoom = state.previewZoom || 'fit';

  const imgStyle = zoom === 'fit'
    ? 'width:100%;max-width:100%;'
    : zoom === '125'
      ? 'width:125%;max-width:none;'
      : 'width:auto;max-width:none;';

  const noticeHtml = truncated
    ? `<div class="rp-notice-box">
        已渲染前 ${pages.length} 页（共 ${totalPages} 页）。如需翻阅全部页面或划词批注，请点击上方「复制 Sidecar Studio 链接」或「本机软件打开」。
      </div>`
    : '';

  if (pages.length === 0) {
    return `<div class="rp-empty-state">未能生成页面预览图像，请使用 Sidecar Studio 或本机软件打开查看。</div>`;
  }

  return `
    <div class="rp-zoom-bar">
      <span style="font-size:12px;color:var(--rp-text-secondary);">共渲染 ${pages.length} / ${totalPages} 页</span>
      <div style="display:flex;gap:5px;">
        <button type="button" class="rp-btn rp-btn-xs ${zoom === 'fit' ? 'rp-btn-primary' : 'rp-btn-secondary'}" data-action="set-preview-zoom" data-zoom="fit">适应宽度</button>
        <button type="button" class="rp-btn rp-btn-xs ${zoom === '100' ? 'rp-btn-primary' : 'rp-btn-secondary'}" data-action="set-preview-zoom" data-zoom="100">100%</button>
        <button type="button" class="rp-btn rp-btn-xs ${zoom === '125' ? 'rp-btn-primary' : 'rp-btn-secondary'}" data-action="set-preview-zoom" data-zoom="125">125%</button>
      </div>
    </div>
    ${noticeHtml}
    <div class="rp-pages-stack">
      ${pages.map((page, idx) => {
        const src = typeof page === 'string' ? page : (page?.dataUrl || page?.src || '');
        const pageNum = typeof page === 'object' && page?.page ? page.page : (idx + 1);
        if (!isSafeImageSrc(src)) {
          return `<div class="rp-page-card" style="padding:18px;color:var(--rp-text-tertiary);">第 ${pageNum} 页图像格式不受支持</div>`;
        }
        return `<figure class="rp-page-card" style="margin:0;">
          <img src="${escapeHtml(src)}" alt="第 ${pageNum} 页" style="${imgStyle}" />
          <figcaption class="rp-page-caption">Page ${pageNum} / ${totalPages}</figcaption>
        </figure>`;
      }).join('')}
    </div>
  `;
}

function renderImagePreview(data, state) {
  const src = data.dataUrl || '';
  if (!isSafeImageSrc(src)) {
    return `<div class="rp-empty-state">无法显示此图片数据，请点击上方「本机软件打开」。</div>`;
  }
  const zoom = state.previewZoom || 'fit';
  const imgStyle = zoom === 'fit'
    ? 'max-width:100%;max-height:calc(100vh - 240px);width:auto;'
    : zoom === '125'
      ? 'width:125%;max-width:none;'
      : 'width:auto;max-width:none;';

  return `
    <div class="rp-zoom-bar">
      <span style="font-size:12px;color:var(--rp-text-secondary);">图片预览</span>
      <div style="display:flex;gap:5px;">
        <button type="button" class="rp-btn rp-btn-xs ${zoom === 'fit' ? 'rp-btn-primary' : 'rp-btn-secondary'}" data-action="set-preview-zoom" data-zoom="fit">适应窗口</button>
        <button type="button" class="rp-btn rp-btn-xs ${zoom === '100' ? 'rp-btn-primary' : 'rp-btn-secondary'}" data-action="set-preview-zoom" data-zoom="100">原始 100%</button>
        <button type="button" class="rp-btn rp-btn-xs ${zoom === '125' ? 'rp-btn-primary' : 'rp-btn-secondary'}" data-action="set-preview-zoom" data-zoom="125">放大 125%</button>
      </div>
    </div>
    <div class="rp-image-stage">
      <img src="${escapeHtml(src)}" alt="${escapeHtml(data.file?.name || '预览图片')}" style="${imgStyle}" />
    </div>
  `;
}

function renderCodePreview(data) {
  const code = String(data.code ?? '');
  const lines = code.split(/\r?\n/);
  const lang = data.language || data.file?.ext || 'text';

  return `
    <div class="rp-code-viewer">
      <div class="rp-code-bar">
        <span>${escapeHtml(lang)} · ${lines.length} 行</span>
        <button type="button" class="rp-btn rp-btn-xs rp-btn-secondary" data-action="copy-preview-code">
          ${svgIcon('copy', 12)}
          <span>复制代码</span>
        </button>
      </div>
      <div class="rp-code-lines" role="region" aria-label="代码内容">
        ${lines.map((line, i) => `
          <div class="rp-code-row">
            <span class="rp-code-ln">${i + 1}</span>
            <span class="rp-code-text">${escapeHtml(line)}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

function renderUnsupportedPreview(data, file) {
  const reason = data?.error || data?.reason || '当前文件格式不支持离线内嵌预览，建议使用 Sidecar Studio 或本机默认软件打开。';
  return `
    <div class="rp-empty-state" style="background:var(--rp-bg-surface);border:1px solid var(--rp-border);border-radius:12px;">
      ${svgIcon('info', 28)}
      <div class="rp-empty-title">暂不支持抽屉内直接渲染</div>
      <p style="max-width:420px;margin:6px auto 16px;font-size:12.8px;line-height:1.6;">${escapeHtml(reason)}</p>
      <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
        <button type="button" class="rp-btn rp-btn-sm rp-btn-primary" data-action="open-local-file" data-file-path="${escapeHtml(file.path)}">
          ${svgIcon('external', 13)}
          <span>本机软件打开</span>
        </button>
        <button type="button" class="rp-btn rp-btn-sm rp-btn-secondary" data-action="copy-sidecar-link" data-file-path="${escapeHtml(file.path)}">
          ${svgIcon('link', 13)}
          <span>复制 Sidecar Studio 链接</span>
        </button>
      </div>
    </div>
  `;
}

export function renderPreviewDrawer(state) {
  const p = state.preview || {};
  const isOpen = Boolean(p.open);
  const file = p.data?.file
    ? { ...p.file, ...p.data.file, path: p.data.file.path || p.file?.path }
    : (p.file || null);

  if (!isOpen && !file) {
    return `
      <div class="rp-drawer-overlay" data-action="close-preview"></div>
      <aside class="rp-drawer" aria-hidden="true"></aside>
    `;
  }

  const cls = file ? classifyFile(file.name || file.path, file.category) : { badge: 'FILE', badgeClass: 'ft-code' };
  const canSendMessage = Boolean(state.hostCapabilities?.message);
  const sidecarLink = file ? getSidecarMarkdownLink(file) : '';
  const detailOutputs = Array.isArray(state.activeDetail?.outputs) ? state.activeDetail.outputs : [];
  const detailAllFiles = Array.isArray(state.activeDetail?.allFiles) ? state.activeDetail.allFiles : [];
  const matchedMeta = file?.path
    ? (detailOutputs.find((f) => f.path === file.path) || detailAllFiles.find((f) => f.path === file.path) || null)
    : null;
  const mergedFile = file ? { ...file, ...(matchedMeta || {}) } : null;
  const isCoreDeliverable = Boolean(
    mergedFile?.path
    && (detailOutputs.some((f) => f.path === mergedFile.path) || mergedFile.isManual)
  );
  const isMarking = Boolean(mergedFile?.path && state.markingOutputPath === mergedFile.path);
  const sourceMeta = getOutputSourceMeta(mergedFile);
  const versionCount = Number(mergedFile?.versionCount || 1);
  const prevVersions = Array.isArray(mergedFile?.previousVersions) ? mergedFile.previousVersions : [];
  const provenance = mergedFile?.provenance || null;
  const provConvId = provenance?.conversationId || '';
  const provConvTitle = provenance?.conversationTitle || '';

  const provenanceBarHtml = mergedFile
    ? `<div class="rp-drawer-provenance">
        <span class="rp-output-source-badge ${escapeHtml(sourceMeta.className)}">${escapeHtml(sourceMeta.label)}</span>
        ${versionCount > 1 ? `<span class="rp-version-badge" title="同路径共追踪到 ${versionCount} 个版本">v${versionCount}</span>` : ''}
        ${prevVersions.length > 0 ? `<span class="rp-drawer-prov-text">含 ${prevVersions.length} 个历史版本</span>` : ''}
        ${provConvTitle ? (
          provConvId
            ? `<button
                type="button"
                class="rp-drawer-prov-link"
                data-action="focus-provenance-conv"
                data-conv-id="${escapeHtml(provConvId)}"
                title="定位来源对话：${escapeHtml(provConvTitle)}"
              >来源对话：${escapeHtml(provConvTitle)}</button>`
            : `<span class="rp-drawer-prov-text" title="${escapeHtml(provConvTitle)}">来源对话：${escapeHtml(provConvTitle)}</span>`
        ) : ''}
        ${mergedFile.deliveryState === 'missing' ? '<span class="rp-drawer-prov-warn">文件可能已移动或删除</span>' : ''}
      </div>`
    : '';

  let bodyHtml = '';
  if (p.loading) {
    bodyHtml = `<div class="rp-loading-box">
      <span class="rp-spinner"></span>
      <span>正在离线解析文档并生成高保真预览…</span>
    </div>`;
  } else if (p.error) {
    bodyHtml = renderUnsupportedPreview({ error: p.error }, file || { path: '' });
  } else if (p.data) {
    const kind = p.data.kind || 'unsupported';
    if (kind === 'html') bodyHtml = renderHtmlPreview(p.data);
    else if (kind === 'sheets') bodyHtml = renderSheetsPreview(p.data, state);
    else if (kind === 'pdf_pages') bodyHtml = renderPdfPagesPreview(p.data, state);
    else if (kind === 'image') bodyHtml = renderImagePreview(p.data, state);
    else if (kind === 'code') bodyHtml = renderCodePreview(p.data);
    else bodyHtml = renderUnsupportedPreview(p.data, file || { path: '' });
  }

  const fallbackHtml = p.bridgeFallback
    ? `<div class="rp-bridge-callout" style="margin:0 0 12px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <strong>Sidecar 桥接未就绪，已生成聚焦此文档的对话提示词</strong>
          <button type="button" class="rp-icon-btn" data-action="dismiss-preview-bridge-fallback">${svgIcon('close', 14)}</button>
        </div>
        <pre>${escapeHtml(p.bridgeFallback.composedPrompt || '')}</pre>
        <button type="button" class="rp-btn rp-btn-xs rp-btn-primary" data-action="copy-text" data-text="${escapeHtml(p.bridgeFallback.composedPrompt || '')}">
          ${svgIcon('copy', 12)}
          <span>复制提示词</span>
        </button>
      </div>`
    : '';

  return `
    <div class="rp-drawer-overlay ${isOpen ? 'open' : ''}" data-action="close-preview"></div>
    <aside
      class="rp-drawer ${isOpen ? 'open' : ''} ${p.wide ? 'wide' : ''}"
      role="dialog"
      aria-modal="true"
      aria-label="文档预览抽屉"
      aria-hidden="${isOpen ? 'false' : 'true'}"
    >
      <div class="rp-drawer-head">
        <div class="rp-drawer-title-row">
          <div class="rp-drawer-file-meta">
            <h2 class="rp-drawer-filename">
              <span class="rp-ft-badge ${escapeHtml(cls.badgeClass)}">${escapeHtml(cls.badge)}</span>
              <span>${escapeHtml(file?.name || '文档预览')}</span>
            </h2>
            <div class="rp-drawer-path">
              ${escapeHtml(file?.path || '')}
              ${file?.size ? ` · ${escapeHtml(formatBytes(file.size))}` : ''}
              ${(file?.modifiedAt || file?.mtimeIso || file?.mtimeMs) ? ` · ${escapeHtml(formatDateTime(file.modifiedAt || file.mtimeIso || file.mtimeMs))}` : ''}
            </div>
            ${provenanceBarHtml}
          </div>
          <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
            <button
              type="button"
              class="rp-icon-btn"
              data-action="toggle-preview-wide"
              title="${p.wide ? '恢复默认宽度' : '放大至 75% 宽视图'}"
              aria-label="${p.wide ? '恢复默认宽度' : '放大宽视图'}"
            >
              ${svgIcon(p.wide ? 'shrink' : 'expand', 15)}
            </button>
            <button
              type="button"
              class="rp-icon-btn"
              data-action="close-preview"
              title="关闭预览 (Esc)"
              aria-label="关闭预览"
            >
              ${svgIcon('close', 16)}
            </button>
          </div>
        </div>

        <div class="rp-drawer-toolbar">
          ${mergedFile?.path ? `
            <button
              type="button"
              class="rp-btn rp-btn-xs ${isCoreDeliverable ? 'rp-btn-star-active' : 'rp-btn-secondary'}"
              data-action="toggle-mark-output"
              data-file-path="${escapeHtml(mergedFile.path)}"
              data-marked="${isCoreDeliverable ? 'true' : 'false'}"
              aria-pressed="${isCoreDeliverable ? 'true' : 'false'}"
              title="${isCoreDeliverable ? '取消标为核心产出' : '标为核心产出'}"
              ${isMarking ? 'disabled' : ''}
            >
              ${svgIcon(isCoreDeliverable ? 'star-filled' : 'star', 12)}
              <span>${isCoreDeliverable ? '取消核心产出' : '标为核心产出'}</span>
            </button>
          ` : ''}

          <button
            type="button"
            class="rp-btn rp-btn-xs rp-btn-secondary"
            data-action="copy-text"
            data-text="${escapeHtml(sidecarLink)}"
            title="复制标准 sidecar:// 预览胶囊"
          >
            ${svgIcon('link', 12)}
            <span>复制 Sidecar Studio 链接</span>
          </button>

          <button
            type="button"
            class="rp-btn rp-btn-xs rp-btn-primary"
            data-action="discuss-preview-file"
            ${p.creatingConv ? 'disabled' : ''}
          >
            ${svgIcon('sparkle', 12)}
            <span>${p.creatingConv ? '创建中…' : '新对话预览并讨论'}</span>
          </button>

          ${canSendMessage ? `
            <button
              type="button"
              class="rp-btn rp-btn-xs rp-btn-secondary"
              data-action="send-preview-to-chat"
              ${p.sendingChat ? 'disabled' : ''}
            >
              ${svgIcon('send', 12)}
              <span>${p.sendingChat ? '发送中…' : '发到当前对话并用 Sidecar Studio 打开'}</span>
            </button>
          ` : ''}

          <button
            type="button"
            class="rp-btn rp-btn-xs rp-btn-ghost"
            data-action="open-local-file"
            data-file-path="${escapeHtml(file?.path || '')}"
          >
            ${svgIcon('external', 12)}
            <span>本机软件打开</span>
          </button>

          <button
            type="button"
            class="rp-btn rp-btn-xs rp-btn-ghost"
            data-action="reveal-local-file"
            data-file-path="${escapeHtml(file?.path || '')}"
          >
            ${svgIcon('folder-open', 12)}
            <span>Finder 显示</span>
          </button>
        </div>
      </div>

      <div class="rp-drawer-body">
        ${fallbackHtml}
        ${bodyHtml}
      </div>
    </aside>
  `;
}

export function renderManualCopyModal(state) {
  if (!state.manualCopyText) return '';
  return `
    <div class="rp-modal-backdrop" data-action="close-manual-copy" role="dialog" aria-modal="true" aria-labelledby="rp-copy-modal-title">
      <div class="rp-modal" data-stop-prop="true">
        <div class="rp-modal-head">
          <h2 id="rp-copy-modal-title" class="rp-modal-title">请手动复制以下内容</h2>
          <button type="button" class="rp-icon-btn" data-action="close-manual-copy" aria-label="关闭">
            ${svgIcon('close', 16)}
          </button>
        </div>
        <p style="margin:0 0 8px;font-size:12.5px;color:var(--rp-text-secondary);">当前沙盒环境限制了自动写入剪贴板，请选中下方内容后按 ⌘C / Ctrl+C 复制：</p>
        <textarea
          id="rp-manual-copy-textarea"
          class="rp-textarea"
          readonly
          style="min-height:110px;font-family:var(--rp-font-mono);font-size:12px;"
        >${escapeHtml(state.manualCopyText)}</textarea>
        <div class="rp-modal-foot">
          <button type="button" class="rp-btn rp-btn-primary" data-action="close-manual-copy">完成</button>
        </div>
      </div>
    </div>
  `;
}
