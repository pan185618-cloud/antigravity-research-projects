import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as XLSX from 'xlsx';

import { startBridgeServer } from '../sidecars/bridge/bridge.mjs';
import { loadAutomations, matchAutomationsForProject } from '../src/lib/automations.mjs';
import {
  buildSidecarLinks,
  createConversationViaBridge,
  extractConversationDeliverables,
  getBridgeStatus,
  loadConversationsByProject,
} from '../src/lib/conversations.mjs';
import {
  clearModelsCache,
  DEFAULT_MODEL_OPTION,
  FALLBACK_MODELS,
  listAvailableModels,
  parseAgyModelsOutput,
} from '../src/lib/models.mjs';
import { loadNativeProjects } from '../src/lib/native-projects.mjs';
import {
  groupOutputsWithVersions,
  markOutputManual,
  readOutputsIndex,
  syncObservedOutputs,
  unmarkOutput,
} from '../src/lib/outputs-index.mjs';
import {
  generateFilePreview,
  openLocalPath,
} from '../src/lib/preview-engine.mjs';
import {
  PROGRESS_TEMPLATES,
  computeProgressStats,
  extractLatestConversationSteps,
  readProjectProgress,
  readProjectProgressSummary,
  updateProjectProgress,
} from '../src/lib/progress.mjs';
import {
  addExtraFolder,
  addResearchRoot,
  createCustomProject,
  deleteCustomProject,
  getEffectiveResearchRoots,
  getPreferredModel,
  getUiState,
  mergeProjects,
  readProjectStore,
  removeExtraFolder,
  removeResearchRoot,
  resetResearchRoots,
  setPreferredModel,
  updateProjectMeta,
  updateUiState,
} from '../src/lib/project-store.mjs';
import {
  AUXILIARY_DIR_NAMES,
  DEFAULT_RESEARCH_ROOT,
  getDefaultResearchRoots,
  scanResearchRootProjects,
} from '../src/lib/research-roots.mjs';
import {
  assertPathInProject,
  buildProjectOutputsView,
  classifyDeliverable,
  readInstructions,
  readMemory,
  scanProjectOutputs,
  updateMemory,
  writeInstructions,
} from '../src/lib/workspace-docs.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = dirname(__dirname);

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function startMockLanguageServer(expectedCsrf, options = {}) {
  const receivedRequests = [];
  let seq = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};
    receivedRequests.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body,
    });

    if (
      req.url === '/product.v1.ConversationService/CreateConversation' &&
      req.headers['connect-protocol-version'] === '1' &&
      req.headers['x-antigravity-csrf-token'] === expectedCsrf
    ) {
      seq += 1;
      if (typeof options.onCreateConversation === 'function') {
        const custom = options.onCreateConversation({ body, seq });
        if (custom) {
          res.writeHead(custom.status || 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(custom.body));
          return;
        }
      }
      const convId = options.sequentialIds
        ? `conv-created-${String(seq).padStart(3, '0')}`
        : 'conv-created-001';
      const responsePayload = {
        conversation: {
          id: convId,
          metadata: {
            projectId: body.projectId || '',
            createTime: '2026-12-04T10:00:00.000Z',
            tags: body.tags || [],
          },
          annotations: {
            title: body.title || '自动创建对话',
          },
          state: {
            summary: body.title || '自动创建对话',
            runState: 'RUN_STATE_RUNNING',
          },
        },
      };
      const out = JSON.stringify(responsePayload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(out);
      return;
    }

    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden CSRF or path' }));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    address: `127.0.0.1:${port}`,
    receivedRequests,
    close: () => new Promise((r) => server.close(r)),
  };
}

let passed = 0;
async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

const rootTmp = mkdtempSync(join(tmpdir(), 'rp-self-test-'));

try {
  console.log(`\nRunning Research Projects backend self-test in ${rootTmp}\n`);

  // Build isolated fixture directories
  const projectsDir = join(rootTmp, 'native-projects');
  const dataDir = join(rootTmp, 'plugin-data');
  const brainDir = join(rootTmp, 'brain');
  const sidecarsDir = join(rootTmp, 'sidecars');
  const pluginsDir = join(rootTmp, 'plugins');
  const configJsonPath = join(rootTmp, 'config.json');
  const summariesDbPath = join(rootTmp, 'conversation_summaries.db');

  const researchDirA = join(rootTmp, 'workspaces', '眼科队列（CHARLS #1）');
  const researchDirB = join(rootTmp, 'workspaces', 'extra-data');
  const outsideDir = join(rootTmp, 'outside-secret');

  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(sidecarsDir, { recursive: true });
  mkdirSync(pluginsDir, { recursive: true });
  mkdirSync(researchDirA, { recursive: true });
  mkdirSync(researchDirB, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(join(researchDirA, 'reports'), { recursive: true });
  mkdirSync(join(researchDirA, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(researchDirA, '.git'), { recursive: true });

  // Fixture documents
  const mdPath = join(researchDirA, 'reports', '基线分析 (v1) #final.md');
  writeFileSync(mdPath, '# 基线特征分析\n\n样本量 **N = 4,210**，OR = 1.42 (95% CI: 1.15–1.76)。\n', 'utf8');

  const csvPath = join(researchDirA, 'reports', 'table1.csv');
  writeFileSync(csvPath, '变量,总体,暴露组,非暴露组\n年龄,62.4,63.1,61.8\n男性(%),48.2,49.0,47.5\n', 'utf8');

  const xlsxPath = join(researchDirA, 'reports', 'sensitivity.xlsx');
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Model', 'HR', 'CI_Low', 'CI_High'],
    ['Model 1', 1.38, 1.12, 1.71],
    ['Model 2', 1.29, 1.04, 1.60],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Cox回归');
  writeFileSync(xlsxPath, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

  const pngPath = join(researchDirA, 'reports', 'forest_plot.png');
  writeFileSync(pngPath, Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'));

  const rScriptPath = join(researchDirA, 'analysis.R');
  writeFileSync(rScriptPath, 'library(survival)\nfit <- coxph(Surv(time, status) ~ exposure, data = df)\n', 'utf8');

  const dangerousShPath = join(researchDirA, 'danger.sh');
  writeFileSync(dangerousShPath, '#!/bin/sh\necho hi\n', 'utf8');

  // Ignored files
  writeFileSync(join(researchDirA, 'reports', '~$temp.docx'), 'temp', 'utf8');
  writeFileSync(join(researchDirA, 'node_modules', 'pkg', 'ignored.md'), '# ignored', 'utf8');
  writeFileSync(join(researchDirA, 'GEMINI.md'), '# existing gemini instructions', 'utf8');

  // Outside secret file + symlink escape attempt
  const secretFilePath = join(outsideDir, 'secret.md');
  writeFileSync(secretFilePath, 'TOP SECRET OUTSIDE PROJECT', 'utf8');
  const evilSymlinkPath = join(researchDirA, 'reports', 'evil-link.md');
  symlinkSync(secretFilePath, evilSymlinkPath);

  // Native project JSON fixtures
  const nativeProjId = 'proj-native-001';
  const nativeProjFile = join(projectsDir, `${nativeProjId}.json`);
  writeFileSync(
    nativeProjFile,
    JSON.stringify(
      {
        id: nativeProjId,
        name: '眼科流行病学主课题',
        isWorkspaceOnly: false,
        projectResources: {
          resources: [
            {
              gitFolder: {
                folderUri: pathToFileURL(researchDirA).href,
                defaultBranch: 'main',
              },
            },
            {
              folderUri: pathToFileURL(join(rootTmp, 'workspaces', 'missing-dir')).href,
            },
          ],
        },
      },
      null,
      2
    ),
    'utf8'
  );

  // System placeholder projects
  const sysProj1File = join(projectsDir, 'default-cli-project.json');
  writeFileSync(
    sysProj1File,
    JSON.stringify({ id: 'default-cli-project', name: 'CLI Default', projectResources: { resources: [] } }),
    'utf8'
  );
  const sysProj2File = join(projectsDir, 'sidecar-placeholder.json');
  writeFileSync(
    sysProj2File,
    JSON.stringify({
      id: 'sidecar-placeholder',
      name: 'antigravity-sidecar-studio/studio',
      projectResources: { resources: [] },
    }),
    'utf8'
  );

  const nativeHashBefore = sha256File(nativeProjFile);

  // Mock SQLite conversation_summaries.db
  const db = new DatabaseSync(summariesDbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0,
      last_user_input_time datetime NOT NULL,
      group_id text NOT NULL DEFAULT ""
    );
  `);
  const insertStmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, parent_conversation_id,
      killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertStmt.run(
    'conv-main-1',
    'CHARLS 轨迹模型拟合',
    '已完成 3 组潜类别轨迹模型拟合',
    24,
    '2026-12-03 10:00:00+00:00',
    JSON.stringify([pathToFileURL(researchDirA).href]),
    'CASCADE_RUN_STATUS_IDLE',
    '',
    nativeProjId,
    '',
    0,
    '2026-12-03 09:58:00+00:00'
  );
  insertStmt.run(
    'conv-sub-1',
    '子代理任务应被过滤',
    'subagent',
    5,
    '2026-12-03 11:00:00+00:00',
    '[]',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    nativeProjId,
    'conv-main-1',
    0,
    '2026-12-03 10:59:00+00:00'
  );
  insertStmt.run(
    'conv-killed-1',
    '已终止对话应被过滤',
    'killed',
    2,
    '2026-12-03 12:00:00+00:00',
    '[]',
    'CASCADE_RUN_STATUS_IDLE',
    '',
    nativeProjId,
    '',
    1,
    '2026-12-03 11:59:00+00:00'
  );
  db.close();
  const dbHashBefore = sha256File(summariesDbPath);

  // Brain outputs for conv-main-1 + forbidden .system_generated
  const convBrainDir = join(brainDir, 'conv-main-1');
  mkdirSync(join(convBrainDir, '.system_generated', 'logs'), { recursive: true });
  const brainReportPath = join(convBrainDir, 'trajectory_summary.md');
  writeFileSync(brainReportPath, '# 轨迹模型汇报\n\nBIC 最优为 3 组。', 'utf8');
  writeFileSync(join(convBrainDir, '.hidden.md'), 'hidden', 'utf8');
  const sysLogPath = join(convBrainDir, '.system_generated', 'logs', 'transcript.jsonl');
  writeFileSync(sysLogPath, '{"secret":true}\n', 'utf8');

  // Sidecar automation + config.json fixtures (include decoy secret field to verify it never leaks)
  mkdirSync(join(sidecarsDir, 'weekly-pubmed'), { recursive: true });
  writeFileSync(
    join(sidecarsDir, 'weekly-pubmed', 'sidecar.json'),
    JSON.stringify({
      display_name: '每周 PubMed 文献追踪',
      description: '自动检索眼科青光眼与老龄队列新文献',
      builtin: 'schedule',
      args: ['0 9 * * 1', 'fetch pubmed'],
      cwd: researchDirA,
    }),
    'utf8'
  );
  writeFileSync(
    configJsonPath,
    JSON.stringify({
      secretApiKey: 'SHOULD_NEVER_BE_READ_OR_EXPOSED',
      sidecars: {
        'weekly-pubmed': {
          enabled: true,
          projectId: nativeProjId,
          extraPrivateField: 'PRIVATE_VAL',
        },
      },
    }),
    'utf8'
  );
  const configHashBefore = sha256File(configJsonPath);

  // Mock sidecar-studio installed
  mkdirSync(join(pluginsDir, 'antigravity-sidecar-studio'), { recursive: true });
  writeFileSync(join(pluginsDir, 'antigravity-sidecar-studio', 'plugin.json'), '{"name":"antigravity-sidecar-studio"}');

  // 1. Native projects tests
  await runTest('native-projects: parses gitFolder, folderUri, and flags system placeholders', () => {
    const native = loadNativeProjects({ projectsDir });
    assert.equal(native.length, 3);
    const main = native.find((p) => p.id === nativeProjId);
    assert.ok(main);
    assert.equal(main.isSystemProject, false);
    assert.equal(main.folders.length, 2);
    assert.equal(main.folders[0].isGit, true);
    assert.equal(main.folders[0].defaultBranch, 'main');
    assert.equal(main.folders[0].exists, true);
    assert.equal(main.folders[1].isGit, false);
    assert.equal(main.folders[1].exists, false);

    const sys1 = native.find((p) => p.id === 'default-cli-project');
    const sys2 = native.find((p) => p.id === 'sidecar-placeholder');
    assert.equal(sys1.isSystemProject, true);
    assert.equal(sys2.isSystemProject, true);
  });

  // 2. Project store tests
  await runTest('project-store: CRUD, extra folders, stage validation, read-only native protection', () => {
    const custom = createCustomProject(
      {
        name: '自定义基金申报课题',
        stage: 'writing',
        description: '国自然青年基金',
        tags: ['基金', '眼科', '基金'],
        folders: [researchDirB],
        pinned: true,
      },
      { dataDir }
    );
    assert.ok(custom.id.startsWith('custom-'));
    assert.deepEqual(custom.tags, ['基金', '眼科']);
    assert.equal(custom.stage, 'writing');

    updateProjectMeta(
      nativeProjId,
      { pinned: true, stage: 'revision', customName: 'CHARLS 眼科主课题（返修中）', tags: ['CHARLS'] },
      { dataDir }
    );
    addExtraFolder(nativeProjId, researchDirB, { dataDir });

    const native = loadNativeProjects({ projectsDir });
    const merged = mergeProjects(native, readProjectStore({ dataDir }));
    const mergedNative = merged.find((p) => p.id === nativeProjId);
    assert.equal(mergedNative.name, 'CHARLS 眼科主课题（返修中）');
    assert.equal(mergedNative.stage, 'revision');
    assert.equal(mergedNative.pinned, true);
    assert.equal(mergedNative.extraFolders.length, 1);

    // Cannot remove native folder
    assert.throws(() => removeExtraFolder(nativeProjId, researchDirA, { dataDir }));
    // Can remove extra folder
    removeExtraFolder(nativeProjId, researchDirB, { dataDir });
    // Cannot delete native project
    assert.throws(() => deleteCustomProject(nativeProjId, { dataDir }));
    // Can delete custom project
    const del = deleteCustomProject(custom.id, { dataDir });
    assert.equal(del.deletedId, custom.id);

    // preferredModel persistence
    assert.equal(getPreferredModel(readProjectStore({ dataDir })), '');
    setPreferredModel(dataDir, 'gemini-4-neon-high');
    assert.equal(getPreferredModel(readProjectStore({ dataDir })), 'gemini-4-neon-high');
    setPreferredModel(dataDir, '');
    assert.equal(getPreferredModel(readProjectStore({ dataDir })), '');

    // UI state persistence: projectOrder + overviewSort + validation
    const uiDataDir = join(rootTmp, 'ui-state-unit-data');
    mkdirSync(uiDataDir, { recursive: true });
    assert.deepEqual(getUiState(readProjectStore({ dataDir: uiDataDir })), {
      pinnedOrder: [],
      expandedProjectIds: [],
      projectOrder: [],
      overviewSort: 'recent',
    });

    const uiUpdated = updateUiState(uiDataDir, {
      pinnedOrder: ['p-b', 'p-a', 'p-b'],
      expandedProjectIds: ['p-a', '  '],
      projectOrder: ['p-c', 'p-a', 'p-b', 'p-a', '', 42],
      overviewSort: 'manual',
    });
    assert.deepEqual(uiUpdated, {
      pinnedOrder: ['p-b', 'p-a'],
      expandedProjectIds: ['p-a'],
      projectOrder: ['p-c', 'p-a', 'p-b'],
      overviewSort: 'manual',
    });
    assert.deepEqual(getUiState(readProjectStore({ dataDir: uiDataDir })), uiUpdated);

    // Partial update preserves existing projectOrder
    const uiPartial = updateUiState(uiDataDir, { overviewSort: 'conversations' });
    assert.deepEqual(uiPartial.projectOrder, ['p-c', 'p-a', 'p-b']);
    assert.equal(uiPartial.overviewSort, 'conversations');

    // Invalid overviewSort is rejected without mutating stored state
    assert.throws(
      () => updateUiState(uiDataDir, { overviewSort: 'invalid_sort' }),
      (err) => err.code === 'EINVAL'
    );
    assert.throws(
      () => updateUiState(uiDataDir, { overviewSort: '' }),
      (err) => err.code === 'EINVAL'
    );
    assert.equal(getUiState(readProjectStore({ dataDir: uiDataDir })).overviewSort, 'conversations');

    // projectOrder caps at 500 unique items
    const manyIds = Array.from({ length: 525 }, (_, i) => `proj-${i}`);
    const uiCapped = updateUiState(uiDataDir, { projectOrder: manyIds });
    assert.equal(uiCapped.projectOrder.length, 500);
    assert.equal(uiCapped.projectOrder[0], 'proj-0');
    assert.equal(uiCapped.projectOrder[499], 'proj-499');

    // deleteCustomProject cleans up projectOrder as well
    const tempCustom = createCustomProject({ name: '临时排序清理课题' }, { dataDir: uiDataDir });
    updateUiState(uiDataDir, { projectOrder: [tempCustom.id, 'p-a'] });
    deleteCustomProject(tempCustom.id, { dataDir: uiDataDir });
    assert.deepEqual(getUiState(readProjectStore({ dataDir: uiDataDir })).projectOrder, ['p-a']);
  });

  // 2b. Models parser & listAvailableModels tests
  await runTest('models: parses agy models output, strips ANSI/\\r spinner, groups & falls back cleanly', () => {
    const rawWithSpinner = [
      '\x1b[?25l\x1b[36m⠋\x1b[0m Fetching available models...\r\x1b[36m⠙\x1b[0m Fetching available models...\r\x1b[2K\x1b[?25hFetching available models...',
      '\x1b[32mgemini-4-neon-high\x1b[0m             Gemini 4 Neon (High)',
      '⠋ loading...\rgemini-4-carbon-high\tGemini 4 Carbon (High)',
      'gemini-4-hydrogen-xhigh   Gemini 4 Hydrogen (XHigh)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'claude-sonnet-5-5-high    Claude Sonnet 5.5 (High)',
      'custom-local-model        Custom Local Model',
      'gemini-4-neon-high        Duplicate Should Ignore',
      '⠙ still spinning...\r',
    ].join('\r\n');

    const parsed = parseAgyModelsOutput(rawWithSpinner);
    assert.deepEqual(parsed, [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', group: 'Gemini 4 Neon' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', group: 'Gemini 4 Carbon' },
      { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)', group: 'Gemini 4 Hydrogen' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', group: 'Orchestrator' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', group: 'Claude' },
      { id: 'custom-local-model', label: 'Custom Local Model', group: '其他模型' },
    ]);

    const fromRunner = listAvailableModels({ runner: () => rawWithSpinner });
    assert.deepEqual(fromRunner[0], DEFAULT_MODEL_OPTION);
    assert.equal(fromRunner.length, 7);
    assert.equal(fromRunner[1].id, 'gemini-4-neon-high');

    const fallbackFromEmpty = listAvailableModels({ runner: () => 'Fetching available models...\n' });
    assert.deepEqual(fallbackFromEmpty[0], DEFAULT_MODEL_OPTION);
    assert.deepEqual(
      fallbackFromEmpty.slice(1).map((m) => m.id),
      FALLBACK_MODELS.map((m) => m.id)
    );

    const fallbackFromThrow = listAvailableModels({
      runner: () => {
        throw new Error('agy not found');
      },
    });
    assert.deepEqual(fallbackFromThrow[0], DEFAULT_MODEL_OPTION);
    assert.equal(fallbackFromThrow.length, 1 + FALLBACK_MODELS.length);
    clearModelsCache();
  });

  // 3. Conversations & Sidecar link encoding tests
  await runTest('conversations: read-only SQLite query, brain outputs, strict Sidecar URL encoding', () => {
    const convData = loadConversationsByProject({ summariesDbPath, brainDir });
    assert.equal(convData.dbAvailable, true);
    assert.equal(convData.totalCount, 1);
    const list = convData.byProject.get(nativeProjId);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'conv-main-1');
    assert.equal(list[0].outputs.length, 1);
    assert.equal(list[0].outputs[0].name, 'trajectory_summary.md');

    const links = buildSidecarLinks('/Users/researcher/眼科队列 (v1)/报告 #2?a=1&b=2.docx');
    assert.ok(links.sidecarUrl.startsWith('sidecar://antigravity-sidecar-studio/studio/?file=/Users/researcher/'));
    assert.ok(links.sidecarUrl.includes('%28v1%29'));
    assert.ok(links.sidecarUrl.includes('%232'));
    assert.ok(links.sidecarUrl.includes('%3Fa%3D1%26b%3D2'));
    assert.ok(links.sidecarUrl.includes('%20'));
    assert.ok(!links.sidecarUrl.includes('('));
    assert.ok(!links.sidecarUrl.includes(')'));
    assert.ok(links.sidecarMarkdownLink.startsWith('[在 Sidecar Studio 中打开 报告 #2?a=1&b=2.docx](sidecar://'));
  });

  // 4. Workspace docs, path security, instructions & memory
  await runTest('workspace-docs: output scan dedup, path traversal & symlink block, AGENTS.md & memory', () => {
    const convData = loadConversationsByProject({ summariesDbPath, brainDir });
    const brainOutputs = convData.byProject.get(nativeProjId)[0].outputs;
    const scanned = scanProjectOutputs([researchDirA], brainOutputs, { limit: 80 });
    const names = scanned.items.map((x) => x.name);
    assert.ok(names.includes('基线分析 (v1) #final.md'));
    assert.ok(names.includes('table1.csv'));
    assert.ok(names.includes('sensitivity.xlsx'));
    assert.ok(names.includes('forest_plot.png'));
    assert.ok(names.includes('trajectory_summary.md'));
    assert.ok(!names.includes('~$temp.docx'));
    assert.ok(!names.includes('ignored.md'));
    assert.ok(!names.includes('evil-link.md'));

    const allowedRoots = [researchDirA, convBrainDir];
    assert.ok(assertPathInProject(mdPath, allowedRoots));
    assert.ok(assertPathInProject(brainReportPath, allowedRoots));

    // Path traversal attack
    assert.throws(
      () => assertPathInProject(join(researchDirA, '..', '..', 'outside-secret', 'secret.md'), allowedRoots),
      (err) => err.code === 'EACCES_OUT_OF_SCOPE'
    );
    // Symlink escape attack
    assert.throws(
      () => assertPathInProject(evilSymlinkPath, allowedRoots),
      (err) => err.code === 'EACCES_OUT_OF_SCOPE'
    );
    // .system_generated access block
    assert.throws(
      () => assertPathInProject(sysLogPath, allowedRoots),
      (err) => err.code === 'EACCES_OUT_OF_SCOPE'
    );

    // Instructions
    const insBefore = readInstructions(researchDirA);
    assert.equal(insBefore.exists, false);
    assert.equal(insBefore.geminiMdExists, true);
    const insAfter = writeInstructions(researchDirA, '# 眼科科研规范\n- 所有效应量附 95% CI\n');
    assert.equal(insAfter.exists, true);
    assert.ok(insAfter.content.includes('95% CI'));

    // Memory (workspace + fallback)
    const mem1 = updateMemory(researchDirA, nativeProjId, {
      action: 'add',
      tag: '样本口径',
      text: '排除基线缺失视力记录者 182 人',
    }, { dataDir });
    assert.equal(mem1.location, 'workspace');
    assert.equal(mem1.entries.length, 1);
    assert.equal(mem1.entries[0].tag, '样本口径');

    const mem2 = updateMemory(researchDirA, nativeProjId, {
      action: 'remove',
      entryId: mem1.entries[0].id,
    }, { dataDir });
    assert.equal(mem2.entries.length, 0);

    const fallbackMem = updateMemory(null, 'custom-no-folder', {
      action: 'add',
      tag: '构思',
      text: '待确认多国队列协变量对齐表',
    }, { dataDir });
    assert.equal(fallbackMem.location, 'plugin_data');
    assert.equal(fallbackMem.entries.length, 1);
  });

  // 5. Preview engine & openLocalPath executable block
  await runTest('preview-engine: previews md/csv/xlsx/png/code and blocks executable open types', async () => {
    const mdPrev = await generateFilePreview(mdPath, { dataDir, pluginsDir });
    assert.equal(mdPrev.kind, 'html');
    assert.ok(mdPrev.html.includes('基线特征分析'));

    const csvPrev = await generateFilePreview(csvPath, { dataDir, pluginsDir });
    assert.equal(csvPrev.kind, 'sheets');
    assert.equal(csvPrev.sheets.length, 1);
    assert.equal(csvPrev.sheets[0].rows[0][0], '变量');

    const xlsxPrev = await generateFilePreview(xlsxPath, { dataDir, pluginsDir });
    assert.equal(xlsxPrev.kind, 'sheets');
    assert.equal(xlsxPrev.sheets[0].name, 'Cox回归');
    assert.equal(xlsxPrev.sheets[0].rows[1][0], 'Model 1');

    const imgPrev = await generateFilePreview(pngPath, { dataDir, pluginsDir });
    assert.equal(imgPrev.kind, 'image');
    assert.ok(imgPrev.dataUrl.startsWith('data:image/png;base64,'));

    const codePrev = await generateFilePreview(rScriptPath, { dataDir, pluginsDir });
    assert.equal(codePrev.kind, 'code');
    assert.equal(codePrev.language, 'r');

    // Executable blacklist check
    for (const blockedName of [
      'a.app',
      'a.dmg',
      'a.pkg',
      'a.command',
      'a.sh',
      'a.exe',
      'a.bat',
      'a.cmd',
      'a.vbs',
      'a.js',
      'a.mjs',
      'MyApp.app/Contents/MacOS/run',
    ]) {
      assert.throws(
        () => openLocalPath(join(researchDirA, blockedName), { dryRun: true }),
        (err) => err.code === 'EACCES_BLOCKED_TYPE'
      );
    }

    const okOpen = openLocalPath(mdPath, { dryRun: true, revealInFinder: true });
    assert.equal(okOpen.ok, true);
    assert.equal(okOpen.revealInFinder, true);
  });

  // 6. Automations read-only scanner
  await runTest('automations: reads schedule sidecars and config without leaking unrelated secrets', () => {
    const automations = loadAutomations({ sidecarsDir, configJsonPath });
    assert.equal(automations.length, 1);
    assert.equal(automations[0].isSchedule, true);
    assert.equal(automations[0].cron, '0 9 * * 1');
    assert.equal(automations[0].enabled, true);
    assert.equal(automations[0].projectId, nativeProjId);
    const serialized = JSON.stringify(automations);
    assert.ok(!serialized.includes('SHOULD_NEVER_BE_READ_OR_EXPOSED'));
    assert.ok(!serialized.includes('PRIVATE_VAL'));

    const matched = matchAutomationsForProject(
      { id: nativeProjId, folders: [{ path: researchDirA }] },
      automations
    );
    assert.equal(matched.length, 1);
  });

  // 7. Bridge sidecar security, forwarding, and SIGTERM cleanup
  await runTest('bridge sidecar: 0600 auth file, Bearer auth, CSRF forwarding, secret non-leak & SIGTERM cleanup', async () => {
    const fakeCsrf = 'csrf-super-secret-token-987654321';
    const mockLs = await startMockLanguageServer(fakeCsrf);
    const bridgeDataDir = join(rootTmp, 'bridge-subproc-data');
    mkdirSync(bridgeDataDir, { recursive: true });

    const bridgeProc = spawn(process.execPath, [join(PLUGIN_ROOT, 'sidecars', 'bridge', 'bridge.mjs')], {
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: bridgeDataDir,
        ANTIGRAVITY_LS_ADDRESS: mockLs.address,
        ANTIGRAVITY_CSRF_TOKEN: fakeCsrf,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const bridgeFile = join(bridgeDataDir, 'bridge.json');
    try {
      let stdoutBuf = '';
      let stderrBuf = '';
      bridgeProc.stdout.on('data', (d) => { stdoutBuf += d.toString(); });
      bridgeProc.stderr.on('data', (d) => { stderrBuf += d.toString(); });

      for (let i = 0; i < 40; i += 1) {
        if (existsSync(bridgeFile)) break;
        await wait(50);
      }
      assert.ok(existsSync(bridgeFile), 'bridge.json should be created');

      const mode = statSync(bridgeFile).mode & 0o777;
      assert.equal(mode, 0o600, `bridge.json permissions should be 0600, got ${mode.toString(8)}`);

      const bridgeInfo = JSON.parse(readFileSync(bridgeFile, 'utf8'));
      assert.equal(typeof bridgeInfo.token, 'string');
      assert.equal(bridgeInfo.token.length, 64);

      // Unauthorized request must fail with 401
      const unauth = await fetch(`http://127.0.0.1:${bridgeInfo.port}/health`);
      assert.equal(unauth.status, 401);

      const badAuth = await fetch(`http://127.0.0.1:${bridgeInfo.port}/health`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(badAuth.status, 401);

      // Health via conversations helper
      const status = await getBridgeStatus({ dataDir: bridgeDataDir });
      assert.equal(status.available, true);
      assert.equal(status.ready, true);
      assert.ok(!JSON.stringify(status).includes(bridgeInfo.token));
      assert.ok(!JSON.stringify(status).includes(fakeCsrf));

      // Create conversation via bridge
      const created = await createConversationViaBridge(
        {
          projectId: nativeProjId,
          title: '桥接集成测试对话',
          prompt: '请帮我核查 Table 1',
          model: 'flash',
        },
        { dataDir: bridgeDataDir, bridgeOnly: true }
      );
      assert.equal(created.ok, true);
      assert.equal(created.conversation.id, 'conv-created-001');
      assert.equal(mockLs.receivedRequests.length, 1);
      assert.equal(mockLs.receivedRequests[0].headers['x-antigravity-csrf-token'], fakeCsrf);
      assert.equal(mockLs.receivedRequests[0].body.projectId, nativeProjId);
      assert.ok(!JSON.stringify(created).includes(fakeCsrf));
      assert.ok(!JSON.stringify(created).includes(bridgeInfo.token));
      assert.ok(!stdoutBuf.includes(fakeCsrf) && !stdoutBuf.includes(bridgeInfo.token));
      assert.ok(!stderrBuf.includes(fakeCsrf) && !stderrBuf.includes(bridgeInfo.token));

      // SIGTERM must clean up bridge.json
      const exitPromise = new Promise((r) => bridgeProc.once('exit', r));
      bridgeProc.kill('SIGTERM');
      await exitPromise;
      assert.equal(existsSync(bridgeFile), false, 'bridge.json should be removed on SIGTERM');
    } finally {
      if (bridgeProc.exitCode === null) bridgeProc.kill('SIGKILL');
      await mockLs.close();
    }
  });

  // 8. End-to-end MCP Server test via StdioClientTransport
  await runTest('MCP server E2E: resource + all 18 tools + tool name length guard + security rejections over StdioClientTransport', async () => {
    const fakeCsrf = 'csrf-e2e-secret-xyz123456';
    const mockLs = await startMockLanguageServer(fakeCsrf);
    const bridge = await startBridgeServer({
      dataDir,
      lsAddress: mockLs.address,
      csrfToken: fakeCsrf,
    });

    const client = new Client({ name: 'self-test-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(PLUGIN_ROOT, 'src', 'server.mjs')],
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: dataDir,
        RESEARCH_PROJECTS_PROJECTS_DIR: projectsDir,
        RESEARCH_PROJECTS_SUMMARIES_DB: summariesDbPath,
        RESEARCH_PROJECTS_BRAIN_DIR: brainDir,
        RESEARCH_PROJECTS_SIDECARS_DIR: sidecarsDir,
        RESEARCH_PROJECTS_CONFIG_JSON: configJsonPath,
        RESEARCH_PROJECTS_PLUGINS_DIR: pluginsDir,
        RESEARCH_PROJECTS_ROOTS: '',
        RESEARCH_PROJECTS_OPEN_DRY_RUN: '1',
        RESEARCH_PROJECTS_SKIP_AGY_MODELS: '1',
        ANTIGRAVITY_LS_ADDRESS: '',
        ANTIGRAVITY_CSRF_TOKEN: '',
      },
    });

    try {
      await client.connect(transport);

      // Resource check
      const { resources } = await client.listResources();
      assert.ok(resources.some((r) => r.uri === 'ui://antigravity-research-projects/app.html'));
      const resRead = await client.readResource({ uri: 'ui://antigravity-research-projects/app.html' });
      assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');

      // 18 Tools check + Antigravity internal full tool name <= 64 guard
      const { tools } = await client.listTools();
      const expectedTools = [
        'open_research_projects',
        'rp_bootstrap',
        'rp_get_project_detail',
        'rp_create_project',
        'rp_update_project',
        'rp_delete_custom_project',
        'rp_manage_folder',
        'rp_save_instructions',
        'rp_manage_memory',
        'rp_preview_file',
        'rp_open_local',
        'rp_create_conversation',
        'rp_manage_roots',
        'rp_mark_output',
        'rp_list_project_convs',
        'rp_update_ui_state',
        'rp_manage_progress',
        'rp_bind_native_project',
      ];
      assert.equal(tools.length, 18, `Expected 18 tools, got ${tools.length}`);
      for (const tool of tools) {
        const fullName = `mcp_antigravity-research-projects_rp_${tool.name}`;
        assert.ok(
          fullName.length <= 64,
          `Tool full name exceeds 64 chars (${fullName.length}): ${fullName}`
        );
        assert.match(
          fullName,
          /^[a-zA-Z0-9_-]{1,64}$/,
          `Tool full name has invalid characters: ${fullName}`
        );
      }
      for (const name of expectedTools) {
        const tool = tools.find((t) => t.name === name);
        assert.ok(tool, `Missing tool: ${name}`);
        if (name === 'open_research_projects') {
          assert.equal(tool._meta?.ui?.resourceUri, 'ui://antigravity-research-projects/app.html');
          const eps = tool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
          assert.ok(eps.some((e) => e.type === 'global' && e.title === '科研项目'));
          assert.ok(eps.some((e) => e.type === 'aux_pane' && e.title === '科研项目'));
        } else {
          assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${name} should be app-only`);
        }
      }

      // 1. open_research_projects
      const openRes = await client.callTool({ name: 'open_research_projects', arguments: {} });
      assert.ok(!openRes.isError);
      assert.ok(openRes.structuredContent.visibleProjectCount >= 1);
      assert.equal(openRes.structuredContent.systemProjectCount, 2);
      assert.deepEqual(openRes.structuredContent.researchRoots, []);
      assert.ok(Array.isArray(openRes.structuredContent.availableModels));
      assert.equal(openRes.structuredContent.availableModels[0].id, '');
      assert.equal(openRes.structuredContent.availableModels[0].isDefault, true);
      assert.equal(openRes.structuredContent.preferredModel, '');
      assert.ok(Array.isArray(openRes.structuredContent.pinnedOrder));
      assert.ok(Array.isArray(openRes.structuredContent.expandedProjectIds));
      assert.ok(Array.isArray(openRes.structuredContent.projectOrder));
      assert.equal(openRes.structuredContent.overviewSort, 'recent');

      // 2. rp_bootstrap
      const bootRes = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      assert.equal(bootRes.structuredContent.capabilities.sidecarStudioInstalled, true);
      assert.equal(bootRes.structuredContent.bridgeStatus.ready, true);
      assert.equal(bootRes.structuredContent.counts.nativeOther, 1);
      assert.equal(bootRes.structuredContent.counts.system, 2);
      assert.ok(Array.isArray(bootRes.structuredContent.availableModels));
      assert.equal(bootRes.structuredContent.availableModels[0].id, '');
      assert.equal(bootRes.structuredContent.preferredModel, '');
      assert.ok(Array.isArray(bootRes.structuredContent.pinnedOrder));
      assert.ok(Array.isArray(bootRes.structuredContent.expandedProjectIds));
      assert.ok(Array.isArray(bootRes.structuredContent.projectOrder));
      assert.equal(bootRes.structuredContent.overviewSort, 'recent');

      // 3. rp_get_project_detail
      const detailRes = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: nativeProjId },
      });
      assert.equal(detailRes.structuredContent.ok, true);
      assert.equal(detailRes.structuredContent.conversations.length, 1);
      assert.ok(detailRes.structuredContent.outputs.length >= 4);
      assert.ok(detailRes.structuredContent.allFiles.length >= 5);
      assert.ok(detailRes.structuredContent.outputsMeta.totalFound >= 5);
      assert.equal(detailRes.structuredContent.automations.length, 1);
      assert.equal(typeof detailRes.structuredContent.contextSummary.folderCount, 'number');
      assert.equal(detailRes.structuredContent.contextSummary.automationCount, 1);

      // 4. rp_create_project
      const createRes = await client.callTool({
        name: 'rp_create_project',
        arguments: { name: 'E2E 临时研究项目', stage: 'ideation', folders: [researchDirB] },
      });
      assert.equal(createRes.structuredContent.ok, true);
      const customId = createRes.structuredContent.project.id;

      // 5. rp_update_project
      const updRes = await client.callTool({
        name: 'rp_update_project',
        arguments: { projectId: customId, stage: 'analysis', pinned: true },
      });
      assert.equal(updRes.structuredContent.project.stage, 'analysis');
      assert.equal(updRes.structuredContent.project.pinned, true);

      // 6. rp_manage_folder
      const addFolderRes = await client.callTool({
        name: 'rp_manage_folder',
        arguments: { projectId: customId, action: 'add', folderPath: researchDirA },
      });
      assert.equal(addFolderRes.structuredContent.ok, true);
      const rmFolderRes = await client.callTool({
        name: 'rp_manage_folder',
        arguments: { projectId: customId, action: 'remove', folderPath: researchDirA },
      });
      assert.equal(rmFolderRes.structuredContent.ok, true);

      // 7. rp_save_instructions
      const saveInsRes = await client.callTool({
        name: 'rp_save_instructions',
        arguments: { projectId: nativeProjId, content: '# Updated via MCP\n严谨报告效应量。\n' },
      });
      assert.equal(saveInsRes.structuredContent.ok, true);
      assert.ok(saveInsRes.structuredContent.instructions.content.includes('Updated via MCP'));

      // 8. rp_manage_memory
      const memRes = await client.callTool({
        name: 'rp_manage_memory',
        arguments: { projectId: nativeProjId, action: 'add', tag: '敏感性分析', text: '剔除前2年结局后 HR 仍稳健' },
      });
      assert.equal(memRes.structuredContent.ok, true);
      assert.equal(memRes.structuredContent.memory.entries.length, 1);

      // 9. rp_preview_file (allowed + out-of-scope blocked)
      const prevOk = await client.callTool({
        name: 'rp_preview_file',
        arguments: { projectId: nativeProjId, filePath: xlsxPath },
      });
      assert.equal(prevOk.structuredContent.kind, 'sheets');

      const prevBlocked = await client.callTool({
        name: 'rp_preview_file',
        arguments: { projectId: nativeProjId, filePath: secretFilePath },
      });
      assert.equal(prevBlocked.isError, true);
      assert.equal(prevBlocked.structuredContent.code, 'EACCES_OUT_OF_SCOPE');

      // 10. rp_open_local (allowed dryRun + executable .sh blocked)
      const openOk = await client.callTool({
        name: 'rp_open_local',
        arguments: { projectId: nativeProjId, filePath: mdPath, revealInFinder: true },
      });
      assert.equal(openOk.structuredContent.ok, true);

      const openBlocked = await client.callTool({
        name: 'rp_open_local',
        arguments: { projectId: nativeProjId, filePath: dangerousShPath },
      });
      assert.equal(openBlocked.isError, true);
      assert.equal(openBlocked.structuredContent.code, 'EACCES_BLOCKED_TYPE');

      // 11. rp_create_conversation (with focusFilePath + bridge forwarding + model/title omission)
      const convRes = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: nativeProjId,
          title: '复核基线表',
          model: 'gemini-4-neon-high',
          prompt: '请检查这篇基线分析报告',
          focusFilePath: mdPath,
        },
      });
      assert.equal(convRes.structuredContent.ok, true);
      assert.equal(convRes.structuredContent.conversation.id, 'conv-created-001');
      assert.ok(convRes.structuredContent.focusSidecarLink.includes('sidecar://antigravity-sidecar-studio/studio/?file='));
      assert.ok(mockLs.receivedRequests[0].body.prompt[0].text.includes('sidecar://antigravity-sidecar-studio/studio/?file='));
      assert.equal(mockLs.receivedRequests[0].body.title, '复核基线表');
      assert.equal(mockLs.receivedRequests[0].body.model, 'gemini-4-neon-high');
      assert.ok(!JSON.stringify(convRes).includes(fakeCsrf));

      // Verify preferredModel persisted and returned in rp_bootstrap
      const bootAfterModel = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      assert.equal(bootAfterModel.structuredContent.preferredModel, 'gemini-4-neon-high');

      // Omitted title and empty model "" must NOT send title/model to bridge and must update preferredModel to ""
      const convNativeAuto = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: nativeProjId,
          model: '',
          prompt: '请自动拟定标题并使用默认模型',
        },
      });
      assert.equal(convNativeAuto.structuredContent.ok, true);
      const reqAuto = mockLs.receivedRequests[1].body;
      assert.equal(Object.hasOwn(reqAuto, 'title'), false, 'omitted title must not be forwarded');
      assert.equal(Object.hasOwn(reqAuto, 'model'), false, 'empty model must not be forwarded');
      assert.equal(reqAuto.projectId, nativeProjId);

      const bootAfterResetModel = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      assert.equal(bootAfterResetModel.structuredContent.preferredModel, '');

      // 12. rp_delete_custom_project (custom succeeds, native rejected)
      const delNative = await client.callTool({
        name: 'rp_delete_custom_project',
        arguments: { projectId: nativeProjId },
      });
      assert.equal(delNative.isError, true);

      const delCustom = await client.callTool({
        name: 'rp_delete_custom_project',
        arguments: { projectId: customId },
      });
      assert.equal(delCustom.structuredContent.ok, true);
      assert.equal(delCustom.structuredContent.deletedId, customId);
    } finally {
      await client.close();
      await bridge.close();
      await mockLs.close();
    }
  });

  // Final read-only invariant check
  await runTest('read-only invariants: native project JSON, SQLite DB, and config.json untouched', () => {
    assert.equal(sha256File(nativeProjFile), nativeHashBefore);
    assert.equal(sha256File(summariesDbPath), dbHashBefore);
    assert.equal(sha256File(configJsonPath), configHashBefore);
  });

  // 10. Research roots scanning, auxiliary filtering, native absorption & multi-native merge
  await runTest('research-roots: scans subdirs, computes dirMtimeMs, flags auxiliary dirs, absorbs native projects', () => {
    assert.equal(
      DEFAULT_RESEARCH_ROOT,
      join(homedir(), 'Desktop', '本地工作流（小研）', '科研工作流', 'projects')
    );
    assert.ok(AUXILIARY_DIR_NAMES.has('99_audit'));
    assert.ok(AUXILIARY_DIR_NAMES.has('codex_figure'));

    const prevRootsEnv = process.env.RESEARCH_PROJECTS_ROOTS;
    try {
      process.env.RESEARCH_PROJECTS_ROOTS = '';
      assert.deepEqual(getDefaultResearchRoots(), []);

      const simRoot = join(rootTmp, 'sim-research-root');
      const simRoot2 = join(rootTmp, 'sim-research-root-2');
      mkdirSync(simRoot, { recursive: true });
      mkdirSync(simRoot2, { recursive: true });

      process.env.RESEARCH_PROJECTS_ROOTS = `${simRoot}:${simRoot2};${simRoot}`;
      const envRoots = getDefaultResearchRoots();
      assert.deepEqual(envRoots, [resolve(simRoot), resolve(simRoot2)]);

      const topicA = join(simRoot, 'CHARLS青光眼队列');
      const topicASub = join(topicA, 'sub-trajectory');
      const topicB = join(simRoot, '独立课题B');
      const auxValidation = join(simRoot, '_validation');
      const auxAudit = join(simRoot, '99_audit');
      const hiddenDir = join(simRoot, '.hidden-cache');
      mkdirSync(topicASub, { recursive: true });
      mkdirSync(join(topicA, '.git'), { recursive: true });
      mkdirSync(topicB, { recursive: true });
      mkdirSync(auxValidation, { recursive: true });
      mkdirSync(auxAudit, { recursive: true });
      mkdirSync(hiddenDir, { recursive: true });
      writeFileSync(join(topicA, 'AGENTS.md'), '# 课题A规范\n', 'utf8');
      writeFileSync(join(simRoot, 'readme.txt'), 'not a dir', 'utf8');

      // Make topicB child newer than directory's own older mtime
      const childFile = join(topicB, 'recent-output.md');
      writeFileSync(childFile, '# 最新结果\n', 'utf8');
      const oldSec = Math.floor(Date.now() / 1000) - 3600;
      const newSec = Math.floor(Date.now() / 1000) + 120;
      utimesSync(topicB, oldSec, oldSec);
      utimesSync(childFile, newSec, newSec);

      const scanned = scanResearchRootProjects([simRoot]);
      const names = scanned.map((x) => x.name);
      assert.ok(names.includes('CHARLS青光眼队列'));
      assert.ok(names.includes('独立课题B'));
      assert.ok(names.includes('_validation'));
      assert.ok(names.includes('99_audit'));
      assert.ok(!names.includes('.hidden-cache'));
      assert.ok(!names.includes('readme.txt'));

      const rpA = scanned.find((x) => x.name === 'CHARLS青光眼队列');
      const rpB = scanned.find((x) => x.name === '独立课题B');
      const rpVal = scanned.find((x) => x.name === '_validation');
      const rpAudit = scanned.find((x) => x.name === '99_audit');

      assert.equal(rpA.source, 'research_dir');
      assert.equal(rpA.isAuxiliaryDir, false);
      assert.equal(rpA.isGit, true);
      assert.equal(rpA.hasAgentsMd, true);
      assert.equal(
        rpA.id,
        `dir-${createHash('sha1').update(realpathSync(topicA)).digest('hex').slice(0, 12)}`
      );
      assert.ok(rpB.dirMtimeMs >= newSec * 1000 - 1000);
      assert.equal(rpVal.isAuxiliaryDir, true);
      assert.equal(rpAudit.isAuxiliaryDir, true);

      // Native absorption & primaryNativeProjectId selection
      const fakeNatives = [
        {
          id: 'native-sub',
          name: 'sub-trajectory',
          source: 'native',
          isSystemProject: false,
          folders: [{ path: topicASub, exists: true, isGit: false, defaultBranch: null }],
        },
        {
          id: 'native-exact',
          name: 'CHARLS青光眼队列',
          source: 'native',
          isSystemProject: false,
          folders: [{ path: topicA, exists: true, isGit: true, defaultBranch: 'main' }],
        },
        {
          id: 'native-other-1',
          name: 'antigravity改造',
          source: 'native',
          isSystemProject: false,
          folders: [{ path: researchDirB, exists: true, isGit: false, defaultBranch: null }],
        },
        {
          id: 'default-cli-project',
          name: 'CLI Default',
          source: 'native',
          isSystemProject: true,
          folders: [],
        },
      ];

      const merged = mergeProjects(
        fakeNatives,
        {
          version: 1,
          researchRoots: null,
          nativeMeta: {
            [rpA.id]: { pinned: true, stage: 'writing', tags: ['青光眼'] },
          },
          customProjects: {},
        },
        { researchDirProjects: scanned }
      );

      const mergedA = merged.find((p) => p.id === rpA.id);
      assert.equal(mergedA.scope, 'research');
      assert.equal(mergedA.source, 'research_dir');
      assert.equal(mergedA.pinned, true);
      assert.equal(mergedA.stage, 'writing');
      assert.deepEqual(mergedA.tags, ['青光眼']);
      assert.equal(mergedA.primaryNativeProjectId, 'native-exact');
      assert.deepEqual(mergedA.linkedNativeProjectIds, ['native-exact', 'native-sub']);

      const absorbedExact = merged.find((p) => p.id === 'native-exact');
      const absorbedSub = merged.find((p) => p.id === 'native-sub');
      assert.equal(absorbedExact.absorbedByResearchId, rpA.id);
      assert.equal(absorbedSub.absorbedByResearchId, rpA.id);

      const unabsorbed = merged.find((p) => p.id === 'native-other-1');
      assert.equal(unabsorbed.scope, 'native_other');
      assert.equal(unabsorbed.source, 'native');
      assert.equal(unabsorbed.absorbedByResearchId, null);

      const sysProj = merged.find((p) => p.id === 'default-cli-project');
      assert.equal(sysProj.scope, 'system');
      assert.equal(sysProj.isSystemProject, true);

      // Root management & createDirInRoot
      const rootDataDir = join(rootTmp, 'roots-store-data');
      mkdirSync(rootDataDir, { recursive: true });
      assert.deepEqual(getEffectiveResearchRoots(readProjectStore({ dataDir: rootDataDir })), [
        resolve(simRoot),
        resolve(simRoot2),
      ]);
      assert.throws(() => addResearchRoot(rootDataDir, 'relative/path'));
      assert.throws(() => addResearchRoot(rootDataDir, join(rootTmp, 'non-existent-dir')));
      const rmRes = removeResearchRoot(rootDataDir, simRoot2);
      assert.deepEqual(rmRes.researchRoots, [resolve(simRoot)]);
      const addRes = addResearchRoot(rootDataDir, simRoot2);
      assert.deepEqual(addRes.researchRoots, [resolve(simRoot), resolve(simRoot2)]);

      assert.throws(() =>
        createCustomProject({ name: '../bad-name', createDirInRoot: true }, { dataDir: rootDataDir })
      );
      assert.throws(() =>
        createCustomProject({ name: 'bad/name', createDirInRoot: true }, { dataDir: rootDataDir })
      );
      const createdInRoot = createCustomProject(
        { name: '新立项队列', stage: 'ideation', createDirInRoot: true },
        { dataDir: rootDataDir }
      );
      assert.equal(createdInRoot.folders.length, 1);
      assert.ok(existsSync(join(simRoot, '新立项队列')));

      const resetRes = resetResearchRoots(rootDataDir);
      assert.deepEqual(resetRes.researchRoots, [resolve(simRoot), resolve(simRoot2)]);
    } finally {
      if (prevRootsEnv === undefined) {
        delete process.env.RESEARCH_PROJECTS_ROOTS;
      } else {
        process.env.RESEARCH_PROJECTS_ROOTS = prevRootsEnv;
      }
    }
  });

  // 11. End-to-end MCP test with active research root: multi-native conversations, scope filtering, rp_manage_roots, rp_create_conversation
  await runTest('MCP E2E with research roots: multi-native conversation merge, auxiliary toggle, rp_manage_roots & research_dir conversation creation', async () => {
    const e2eRoot = join(rootTmp, 'e2e-research-root');
    const e2eRootExtra = join(rootTmp, 'e2e-research-root-extra');
    const e2eDataDir = join(rootTmp, 'e2e-root-data');
    const e2eProjectsDir = join(rootTmp, 'e2e-native-projects');
    const e2eDbPath = join(rootTmp, 'e2e-summaries.db');
    const e2eBrainDir = join(rootTmp, 'e2e-brain');
    const e2eTopicA = join(e2eRoot, '热浪暴露与白内障');
    const e2eTopicASub = join(e2eTopicA, 'sub-sensitivity');
    const e2eTopicB = join(e2eRoot, '无原生绑定课题');
    const e2eAux = join(e2eRoot, '_validation');
    const e2eOtherDir = join(rootTmp, 'e2e-other-workspace');

    mkdirSync(e2eRoot, { recursive: true });
    mkdirSync(e2eRootExtra, { recursive: true });
    mkdirSync(e2eDataDir, { recursive: true });
    mkdirSync(e2eProjectsDir, { recursive: true });
    mkdirSync(e2eBrainDir, { recursive: true });
    mkdirSync(e2eTopicASub, { recursive: true });
    mkdirSync(e2eTopicB, { recursive: true });
    mkdirSync(e2eAux, { recursive: true });
    mkdirSync(e2eOtherDir, { recursive: true });
    writeFileSync(join(e2eTopicA, 'manuscript.md'), '# 热浪暴露与白内障\n', 'utf8');

    // Native projects: exact + subfolder under e2eTopicA, plus an unrelated native_other and a system placeholder
    writeFileSync(
      join(e2eProjectsDir, 'nat-exact.json'),
      JSON.stringify({
        id: 'nat-exact',
        name: '热浪暴露与白内障',
        projectResources: { resources: [{ folderUri: pathToFileURL(e2eTopicA).href }] },
      }),
      'utf8'
    );
    writeFileSync(
      join(e2eProjectsDir, 'nat-sub.json'),
      JSON.stringify({
        id: 'nat-sub',
        name: 'sub-sensitivity',
        projectResources: { resources: [{ folderUri: pathToFileURL(e2eTopicASub).href }] },
      }),
      'utf8'
    );
    writeFileSync(
      join(e2eProjectsDir, 'nat-other.json'),
      JSON.stringify({
        id: 'nat-other',
        name: 'NAS改造',
        projectResources: { resources: [{ folderUri: pathToFileURL(e2eOtherDir).href }] },
      }),
      'utf8'
    );
    writeFileSync(
      join(e2eProjectsDir, 'default-cli-project.json'),
      JSON.stringify({ id: 'default-cli-project', name: 'CLI Default', projectResources: { resources: [] } }),
      'utf8'
    );

    const db2 = new DatabaseSync(e2eDbPath);
    db2.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL,
        group_id text NOT NULL DEFAULT ""
      );
    `);
    const ins2 = db2.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, parent_conversation_id,
        killed, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins2.run('c-exact', '主目录对话', 'exact', 10, '2026-12-01 10:00:00+00:00', '[]', 'IDLE', '', 'nat-exact', '', 0, '2026-12-01 09:59:00+00:00');
    ins2.run('c-sub', '子目录敏感性对话', 'sub', 8, '2026-12-04 08:00:00+00:00', '[]', 'IDLE', '', 'nat-sub', '', 0, '2026-12-04 07:59:00+00:00');
    ins2.run('c-other', 'NAS配置对话', 'other', 4, '2026-12-02 10:00:00+00:00', '[]', 'IDLE', '', 'nat-other', '', 0, '2026-12-02 09:59:00+00:00');
    db2.close();

    const fakeCsrf = 'csrf-root-e2e-token-999';
    const mockLs = await startMockLanguageServer(fakeCsrf);
    const bridge = await startBridgeServer({
      dataDir: e2eDataDir,
      lsAddress: mockLs.address,
      csrfToken: fakeCsrf,
    });

    const client = new Client({ name: 'self-test-roots-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(PLUGIN_ROOT, 'src', 'server.mjs')],
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: e2eDataDir,
        RESEARCH_PROJECTS_PROJECTS_DIR: e2eProjectsDir,
        RESEARCH_PROJECTS_SUMMARIES_DB: e2eDbPath,
        RESEARCH_PROJECTS_BRAIN_DIR: e2eBrainDir,
        RESEARCH_PROJECTS_SIDECARS_DIR: sidecarsDir,
        RESEARCH_PROJECTS_CONFIG_JSON: configJsonPath,
        RESEARCH_PROJECTS_PLUGINS_DIR: pluginsDir,
        RESEARCH_PROJECTS_ROOTS: e2eRoot,
        RESEARCH_PROJECTS_OPEN_DRY_RUN: '1',
        RESEARCH_PROJECTS_SKIP_AGY_MODELS: '1',
      },
    });

    try {
      await client.connect(transport);

      // Default rp_bootstrap returns research + native_other (no auxiliary, no system, no absorbed duplicates)
      const bootDefault = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      const b = bootDefault.structuredContent;
      assert.deepEqual(b.researchRoots, [resolve(e2eRoot)]);
      assert.deepEqual(b.counts, { research: 2, auxiliary: 1, nativeOther: 1, system: 1 });
      assert.equal(b.projects.length, 3);

      const topicAProj = b.projects.find((p) => p.name === '热浪暴露与白内障');
      const topicBProj = b.projects.find((p) => p.name === '无原生绑定课题');
      const otherProj = b.projects.find((p) => p.name === 'NAS改造');
      assert.ok(topicAProj && topicBProj && otherProj);
      assert.equal(topicAProj.source, 'research_dir');
      assert.equal(topicAProj.scope, 'research');
      assert.equal(topicAProj.primaryNativeProjectId, 'nat-exact');
      assert.deepEqual(topicAProj.linkedNativeProjectIds, ['nat-exact', 'nat-sub']);
      assert.equal(topicAProj.conversationCount, 2);
      assert.equal(topicAProj.recentConversations[0].id, 'c-sub');
      assert.equal(otherProj.scope, 'native_other');
      assert.equal(b.projects.some((p) => p.id === 'nat-exact' || p.id === 'nat-sub'), false);

      // includeAuxiliary & scope filter
      const bootAux = await client.callTool({
        name: 'rp_bootstrap',
        arguments: { includeAuxiliary: true, scope: 'research' },
      });
      assert.equal(bootAux.structuredContent.projects.length, 3);
      assert.ok(bootAux.structuredContent.projects.some((p) => p.name === '_validation' && p.isAuxiliaryDir));

      // rp_get_project_detail merges conversations from both nat-exact and nat-sub
      const detailA = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: topicAProj.id },
      });
      assert.equal(detailA.structuredContent.ok, true);
      assert.deepEqual(
        detailA.structuredContent.conversations.map((c) => c.id),
        ['c-sub', 'c-exact']
      );

      // rp_create_conversation on research_dir with primaryNativeProjectId forwards nat-exact
      const convA = await client.callTool({
        name: 'rp_create_conversation',
        arguments: { projectId: topicAProj.id, title: '课题A新对话', prompt: '分析热浪滞后效应' },
      });
      assert.equal(convA.structuredContent.ok, true);
      assert.equal(mockLs.receivedRequests[0].body.projectId, 'nat-exact');

      // rp_create_conversation on research_dir without native project auto-registers native project JSON
      const convB = await client.callTool({
        name: 'rp_create_conversation',
        arguments: { projectId: topicBProj.id, title: '课题B新对话', prompt: '梳理文献' },
      });
      assert.equal(convB.structuredContent.ok, true);
      assert.equal(convB.structuredContent.nativeProjectRegistered, true);
      const registeredBId = convB.structuredContent.nativeProjectId;
      assert.ok(typeof registeredBId === 'string' && registeredBId.length > 0);
      assert.equal(mockLs.receivedRequests[1].body.projectId, registeredBId);
      assert.ok(existsSync(join(e2eProjectsDir, `${registeredBId}.json`)));
      assert.ok(mockLs.receivedRequests[1].body.prompt[0].text.includes(realpathSync(e2eTopicB)));

      // Second call on same research_dir reuses the same native project id idempotently
      const convB2 = await client.callTool({
        name: 'rp_create_conversation',
        arguments: { projectId: topicBProj.id, title: '课题B二次对话', prompt: '继续梳理' },
      });
      assert.equal(convB2.structuredContent.ok, true);
      assert.equal(convB2.structuredContent.nativeProjectRegistered, false);
      assert.equal(convB2.structuredContent.nativeProjectId, registeredBId);
      assert.equal(mockLs.receivedRequests[2].body.projectId, registeredBId);

      // Custom project without autoRegisterNativeProject still links immediately via conversationLinks
      const customNoNative = await client.callTool({
        name: 'rp_create_project',
        arguments: { name: '无原生自动关联测试课题' },
      });
      const customNoNativeId = customNoNative.structuredContent.project.id;
      const convCustom = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: customNoNativeId,
          title: '自定义课题立即可见对话',
          prompt: '测试立即出现在工作台',
          autoRegisterNativeProject: false,
        },
      });
      assert.equal(convCustom.structuredContent.ok, true);
      assert.equal(mockLs.receivedRequests[3].body.projectId, undefined);
      const detailCustom = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: customNoNativeId },
      });
      assert.equal(detailCustom.structuredContent.conversations.length, 1);
      assert.equal(detailCustom.structuredContent.conversations[0].id, convCustom.structuredContent.conversation.id);
      assert.equal(detailCustom.structuredContent.conversations[0].title, '自定义课题立即可见对话');

      // rp_manage_roots list / add / remove / invalid / reset
      const rootsList = await client.callTool({ name: 'rp_manage_roots', arguments: { action: 'list' } });
      assert.deepEqual(rootsList.structuredContent.researchRoots, [resolve(e2eRoot)]);

      const rootsBad = await client.callTool({
        name: 'rp_manage_roots',
        arguments: { action: 'add', rootPath: 'not-absolute' },
      });
      assert.equal(rootsBad.isError, true);

      const rootsAdd = await client.callTool({
        name: 'rp_manage_roots',
        arguments: { action: 'add', rootPath: e2eRootExtra },
      });
      assert.equal(rootsAdd.structuredContent.ok, true);
      assert.deepEqual(rootsAdd.structuredContent.researchRoots, [resolve(e2eRoot), resolve(e2eRootExtra)]);

      const rootsRemove = await client.callTool({
        name: 'rp_manage_roots',
        arguments: { action: 'remove', rootPath: e2eRootExtra },
      });
      assert.equal(rootsRemove.structuredContent.ok, true);
      assert.deepEqual(rootsRemove.structuredContent.researchRoots, [resolve(e2eRoot)]);

      const rootsReset = await client.callTool({ name: 'rp_manage_roots', arguments: { action: 'reset' } });
      assert.equal(rootsReset.structuredContent.ok, true);
      assert.deepEqual(rootsReset.structuredContent.researchRoots, [resolve(e2eRoot)]);
    } finally {
      await client.close();
      await bridge.close();
      await mockLs.close();
    }
  });

  // 12. v1.1 P0-1 Unit & Index test: deliverable classification, noise filtering, manual mark/unmark, sha256 dedup & version groups
  await runTest('v1.1 P0-1: deliverable classification, noise filtering, manual mark/unmark, sha256 dedup & version grouping', () => {
    // Classification rules & false-positive guards
    assert.equal(classifyDeliverable({ name: 'handoff_2026_12.md', relPath: 'handoff_2026_12.md', ext: '.md' }).isNoise, true);
    assert.equal(classifyDeliverable({ name: '交接记录.md', relPath: '交接记录.md', ext: '.md' }).isNoise, true);
    assert.equal(classifyDeliverable({ name: 'draft_notes.md', relPath: 'draft_notes.md', ext: '.md' }).isNoise, true);
    assert.equal(classifyDeliverable({ name: 'check.md', relPath: '99_audit/check.md', ext: '.md' }).isNoise, true);
    assert.equal(classifyDeliverable({ name: 'ophthalmology_report.md', relPath: 'ophthalmology_report.md', ext: '.md' }).isNoise, false);
    assert.equal(classifyDeliverable({ name: 'ophthalmology_report.md', relPath: 'ophthalmology_report.md', ext: '.md' }).isDeliverable, true);
    assert.equal(classifyDeliverable({ name: 'threshold_table.csv', relPath: 'threshold_table.csv', ext: '.csv' }).isNoise, false);
    assert.equal(classifyDeliverable({ name: 'threshold_table.csv', relPath: 'threshold_table.csv', ext: '.csv' }).isDeliverable, true);
    assert.equal(classifyDeliverable({ name: 'random_notes.md', relPath: 'random_notes.md', ext: '.md' }).isDeliverable, false);

    const p01DataDir = join(rootTmp, 'p01-data');
    const p01WsDir = join(rootTmp, 'p01-workspace');
    const p01BrainDir = join(rootTmp, '.gemini', 'antigravity', 'brain', 'conv-p01');
    mkdirSync(p01DataDir, { recursive: true });
    mkdirSync(join(p01WsDir, 'outputs'), { recursive: true });
    mkdirSync(join(p01WsDir, '99_audit'), { recursive: true });
    mkdirSync(p01BrainDir, { recursive: true });

    const finalReportPath = join(p01WsDir, 'outputs', '临床预测模型终稿.md');
    const finalReportV1 = '# 临床预测模型终稿 v1\nAUC = 0.81 (95% CI: 0.77-0.85)\n';
    writeFileSync(finalReportPath, finalReportV1, 'utf8');

    // Duplicate content in brain dir should deduplicate via sha256 preferring workspace file
    const brainDupPath = join(p01BrainDir, '临床预测模型终稿.md');
    writeFileSync(brainDupPath, finalReportV1, 'utf8');

    const handoffPath = join(p01WsDir, 'handoff_session.md');
    writeFileSync(handoffPath, '# session handoff noise\n', 'utf8');
    const draftPath = join(p01WsDir, 'draft_ideas.md');
    writeFileSync(draftPath, '# rough draft\n', 'utf8');
    const auditNoisePath = join(p01WsDir, '99_audit', 'audit_report.md');
    writeFileSync(auditNoisePath, '# audit log\n', 'utf8');
    const refNotePath = join(p01WsDir, 'coding_notes.md');
    writeFileSync(refNotePath, '# 协变量清洗备忘\n', 'utf8');

    const fakeConvs = [
      {
        id: 'conv-p01',
        title: '预测模型初版',
        lastModifiedTime: '2026-12-04T09:00:00.000Z',
        outputs: [
          {
            path: brainDupPath,
            relativePath: '临床预测模型终稿.md',
            rootFolder: p01BrainDir,
            name: '临床预测模型终稿.md',
            ext: '.md',
            category: 'markdown',
            size: Buffer.byteLength(finalReportV1),
            mtimeMs: Date.now() - 5000,
            mtimeIso: new Date(Date.now() - 5000).toISOString(),
            source: 'brain',
            isBrain: true,
          },
        ],
        deliverables: [],
      },
    ];

    const view1 = buildProjectOutputsView({
      dataDir: p01DataDir,
      projectId: 'proj-p01',
      folders: [{ path: p01WsDir }],
      conversations: fakeConvs,
    });
    assert.equal(view1.deliverables.length, 1, 'Only non-noise core deliverable should be in deliverables');
    assert.equal(view1.deliverables[0].path, realpathSync(finalReportPath), 'sha256 dedup should prefer workspace path over brain copy');
    assert.equal(view1.outputsMeta.deliverableCount, 1);
    assert.ok(view1.outputsMeta.filteredCount >= 4);
    assert.equal(view1.outputsMeta.manualCount, 0);
    assert.equal(view1.deliverables.some((d) => d.name.includes('handoff') || d.name.includes('draft')), false);

    // Modify finalReportPath to trigger a new sha256 version group on same relPath
    writeFileSync(finalReportPath, '# 临床预测模型终稿 v2\nAUC = 0.83 (95% CI: 0.79-0.87)\n', 'utf8');
    const viewV2 = buildProjectOutputsView({
      dataDir: p01DataDir,
      projectId: 'proj-p01',
      folders: [{ path: p01WsDir }],
      conversations: [],
    });
    const versioned = viewV2.deliverables.find((d) => d.path === realpathSync(finalReportPath));
    assert.ok(versioned);
    assert.equal(versioned.versionCount, 2, 'Updated file with new sha256 should produce versionCount=2');
    assert.equal(versioned.previousVersions.length, 1);

    // Manual mark promotes reference note to deliverables; unmark hides it without bounce-back
    markOutputManual(p01DataDir, 'proj-p01', { path: refNotePath, relPath: 'coding_notes.md' }, { title: '关键清洗口径' });
    const viewMarked = buildProjectOutputsView({
      dataDir: p01DataDir,
      projectId: 'proj-p01',
      folders: [{ path: p01WsDir }],
      conversations: [],
    });
    const markedItem = viewMarked.deliverables.find((d) => d.path === realpathSync(refNotePath));
    assert.ok(markedItem, 'Manually marked file must appear in deliverables');
    assert.equal(markedItem.isManual, true);
    assert.equal(markedItem.source, 'manual');
    assert.equal(markedItem.title, '关键清洗口径');
    assert.equal(viewMarked.outputsMeta.manualCount, 1);

    unmarkOutput(p01DataDir, 'proj-p01', refNotePath);
    const viewUnmarked = buildProjectOutputsView({
      dataDir: p01DataDir,
      projectId: 'proj-p01',
      folders: [{ path: p01WsDir }],
      conversations: [],
    });
    assert.equal(viewUnmarked.deliverables.some((d) => d.path === realpathSync(refNotePath)), false);
    assert.equal(viewUnmarked.outputsMeta.manualCount, 0);

    // Direct groupOutputsWithVersions check for outputs-index module
    const idx = readOutputsIndex(p01DataDir, 'proj-p01');
    assert.ok(idx.entries.length >= 2);
    syncObservedOutputs(p01DataDir, 'proj-p01', []);
    const grouped = groupOutputsWithVersions(idx.entries);
    assert.ok(grouped.some((g) => g.versionCount === 2));
  });

  // 13. v1.1 E2E MCP test: P0-1 rp_mark_output, P0-2 Recents deliverables capsules, P0-3 pagination & ui state, P0-4 context injection + no-bridge fallback
  await runTest('v1.1 MCP E2E: rp_mark_output, P0-2 Recents deliverables, P0-3 conv pagination & ui_state, P0-4 context injection', async () => {
    const v11DataDir = join(rootTmp, 'v11-data');
    const v11ProjectsDir = join(rootTmp, 'v11-projects');
    const v11BrainDir = join(rootTmp, 'v11-brain');
    const v11DbPath = join(rootTmp, 'v11-summaries.db');
    const v11WsA = join(rootTmp, 'v11-ws-a');
    const v11WsB = join(rootTmp, 'v11-ws-b');
    mkdirSync(v11DataDir, { recursive: true });
    mkdirSync(v11ProjectsDir, { recursive: true });
    mkdirSync(v11BrainDir, { recursive: true });
    mkdirSync(join(v11WsA, 'reports'), { recursive: true });
    mkdirSync(v11WsB, { recursive: true });

    // Workspace A files: deliverables, noise, reference
    const wsAReport = join(v11WsA, 'reports', '最终分析报告.md');
    const wsATable = join(v11WsA, 'reports', 'table2_sensitivity.xlsx');
    const wsANoise = join(v11WsA, 'handoff_2026.md');
    const wsARef = join(v11WsA, 'covariates_memo.md');
    writeFileSync(wsAReport, '# 最终分析报告\nHR = 1.32 (95% CI: 1.09-1.60)\n', 'utf8');
    writeFileSync(wsATable, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    writeFileSync(wsANoise, '# handoff temp log\n', 'utf8');
    writeFileSync(wsARef, '# 普通协变量备忘\n', 'utf8');

    // Long AGENTS.md (> 800 chars) to test 800-char truncation in P0-4
    const longInstructions = `# 眼科流行病学项目规范\n${'核心原则：必须报告效应量与95%CI。'.repeat(60)}\nTAIL_MARKER_SHOULD_BE_TRUNCATED`;
    writeFileSync(join(v11WsA, 'AGENTS.md'), longInstructions, 'utf8');

    // 10 memory entries to test "recent 8 entries" slicing in P0-4
    for (let i = 1; i <= 10; i += 1) {
      updateMemory(
        v11WsA,
        'v11-proj-a',
        { action: 'add', tag: `口径${i}`, text: `科研记忆条目_${i}` },
        { dataDir: v11DataDir }
      );
    }

    // Two native projects for pinnedOrder & pagination tests
    writeFileSync(
      join(v11ProjectsDir, 'v11-proj-a.json'),
      JSON.stringify({
        id: 'v11-proj-a',
        name: '环境与白内障队列',
        projectResources: { resources: [{ folderUri: pathToFileURL(v11WsA).href }] },
      }),
      'utf8'
    );
    writeFileSync(
      join(v11ProjectsDir, 'v11-proj-b.json'),
      JSON.stringify({
        id: 'v11-proj-b',
        name: '晶状体OCT影像课题',
        projectResources: { resources: [{ folderUri: pathToFileURL(v11WsB).href }] },
      }),
      'utf8'
    );

    // 4 conversations for v11-proj-a
    const dbV11 = new DatabaseSync(v11DbPath);
    dbV11.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL,
        group_id text NOT NULL DEFAULT ""
      );
    `);
    const insV11 = dbV11.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, parent_conversation_id,
        killed, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const wsAUri = JSON.stringify([pathToFileURL(v11WsA).href]);
    insV11.run('v11-c1', '对话1-终稿撰写', '完成最终报告与敏感性分析表', 12, '2026-12-04 12:00:00+00:00', wsAUri, 'IDLE', '', 'v11-proj-a', '', 0, '2026-12-04 11:59:00+00:00');
    insV11.run('v11-c2', '对话2-模型校准', '检查校准曲线', 8, '2026-12-03 12:00:00+00:00', wsAUri, 'IDLE', '', 'v11-proj-a', '', 0, '2026-12-03 11:59:00+00:00');
    insV11.run('v11-c3', '对话3-数据清洗', '剔除缺失基线', 6, '2026-12-02 12:00:00+00:00', wsAUri, 'IDLE', '', 'v11-proj-a', '', 0, '2026-12-02 11:59:00+00:00');
    insV11.run('v11-c4', '对话4-立项讨论', '拟定研究假设', 4, '2026-12-01 12:00:00+00:00', wsAUri, 'IDLE', '', 'v11-proj-a', '', 0, '2026-12-01 11:59:00+00:00');
    dbV11.close();

    // Transcript for v11-c1 referencing deliverable, noise handoff, and out-of-scope secret
    const c1LogsDir = join(v11BrainDir, 'v11-c1', '.system_generated', 'logs');
    mkdirSync(c1LogsDir, { recursive: true });
    const c1Transcript = [
      JSON.stringify({
        tool_calls: [
          { name: 'write_file', args: { Path: JSON.stringify(wsAReport) } },
          { name: 'write_file', args: { Path: wsANoise } },
          { name: 'write_file', args: { Path: secretFilePath } },
        ],
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content: `已生成表格：${buildSidecarLinks(wsATable).sidecarMarkdownLink}`,
      }),
    ].join('\n');
    writeFileSync(join(c1LogsDir, 'transcript.jsonl'), `${c1Transcript}\n`, 'utf8');

    // Direct unit check on extractConversationDeliverables
    const extracted = extractConversationDeliverables('v11-c1', {
      brainDir: v11BrainDir,
      allowedRoots: [v11WsA],
      conversationTitle: '对话1-终稿撰写',
    });
    assert.equal(extracted.deliverableCount, 2);
    const extractedNames = extracted.deliverables.map((d) => d.name);
    assert.ok(extractedNames.includes('最终分析报告.md'));
    assert.ok(extractedNames.includes('table2_sensitivity.xlsx'));
    assert.ok(!extractedNames.includes('handoff_2026.md'));
    assert.ok(!extractedNames.includes('secret.md'));

    // Start MCP server WITHOUT bridge first to verify P0-4 no-bridge fallback still injects [项目上下文],
    // then start bridge to verify live forwarding + P0-1/P0-2/P0-3/P0-4 E2E.
    const client = new Client({ name: 'self-test-v11-client', version: '1.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(PLUGIN_ROOT, 'src', 'server.mjs')],
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: v11DataDir,
        RESEARCH_PROJECTS_PROJECTS_DIR: v11ProjectsDir,
        RESEARCH_PROJECTS_SUMMARIES_DB: v11DbPath,
        RESEARCH_PROJECTS_BRAIN_DIR: v11BrainDir,
        RESEARCH_PROJECTS_SIDECARS_DIR: sidecarsDir,
        RESEARCH_PROJECTS_CONFIG_JSON: configJsonPath,
        RESEARCH_PROJECTS_PLUGINS_DIR: pluginsDir,
        RESEARCH_PROJECTS_ROOTS: '',
        RESEARCH_PROJECTS_OPEN_DRY_RUN: '1',
        RESEARCH_PROJECTS_SKIP_AGY_MODELS: '1',
        ANTIGRAVITY_LS_ADDRESS: '',
        ANTIGRAVITY_CSRF_TOKEN: '',
      },
    });

    const fakeCsrf = 'csrf-v11-secret-token-456';
    const mockLs = await startMockLanguageServer(fakeCsrf);
    let bridge = null;

    try {
      await client.connect(transport);

      // P0-4 No-bridge fallback check: composedPrompt must include [项目上下文], truncated AGENTS.md (<=800), and recent 8 memories
      const noBridgeConv = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: 'v11-proj-a',
          prompt: '请帮我核查 Table 2 的敏感性分析结果',
        },
      });
      assert.equal(noBridgeConv.isError, true);
      const composed = noBridgeConv.structuredContent.composedPrompt;
      assert.ok(composed.includes('[项目上下文]'));
      assert.ok(composed.includes('环境与白内障队列'));
      assert.ok(composed.includes(v11WsA));
      assert.ok(composed.includes('眼科流行病学项目规范'));
      assert.ok(!composed.includes('TAIL_MARKER_SHOULD_BE_TRUNCATED'), 'AGENTS.md should be truncated to 800 chars');
      assert.ok(composed.includes('科研记忆条目_10'));
      assert.ok(composed.includes('科研记忆条目_3'));
      assert.ok(!composed.includes('科研记忆条目_2'), 'Only recent 8 memories should be injected');
      assert.equal(noBridgeConv.structuredContent.contextSummary.hasInstructions, true);
      assert.equal(noBridgeConv.structuredContent.contextSummary.memoryCount, 10);
      assert.equal(noBridgeConv.structuredContent.contextInjected, true);
      assert.ok(typeof noBridgeConv.structuredContent.openHint === 'string' && noBridgeConv.structuredContent.openHint.length > 0);

      // Start bridge for live E2E tests
      bridge = await startBridgeServer({
        dataDir: v11DataDir,
        lsAddress: mockLs.address,
        csrfToken: fakeCsrf,
      });

      // P0-1 & P0-2: rp_get_project_detail returns filtered deliverables, allFiles, outputsMeta, contextSummary, and precise conv deliverables
      const detail = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: 'v11-proj-a' },
      });
      const d = detail.structuredContent;
      assert.equal(d.ok, true);
      assert.equal(d.outputs.length, 2);
      assert.equal(d.allFiles.length, 5);
      assert.deepEqual(d.outputsMeta, {
        totalFound: 5,
        deliverableCount: 2,
        filteredCount: 3,
        manualCount: 0,
      });
      assert.equal(d.outputs.some((o) => o.name === 'handoff_2026.md'), false);
      assert.equal(d.contextSummary.folderCount, 1);
      assert.equal(d.contextSummary.hasInstructions, true);
      assert.equal(d.contextSummary.instructionsChars, longInstructions.trim().length);
      assert.equal(d.contextSummary.memoryCount, 10);

      const conv1 = d.conversations.find((c) => c.id === 'v11-c1');
      assert.ok(conv1);
      assert.equal(conv1.deliverableCount, 2);
      assert.equal(conv1.deliverables.length, 2);

      // includeAllFiles: false suppresses allFiles while preserving outputsMeta
      const detailNoAll = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: 'v11-proj-a', includeAllFiles: false },
      });
      assert.deepEqual(detailNoAll.structuredContent.allFiles, []);
      assert.equal(detailNoAll.structuredContent.outputsMeta.totalFound, 5);

      // P0-1 rp_mark_output: mark, unmark, and path-scope security rejection
      const markOutOfScope = await client.callTool({
        name: 'rp_mark_output',
        arguments: { projectId: 'v11-proj-a', filePath: secretFilePath, action: 'mark' },
      });
      assert.equal(markOutOfScope.isError, true);
      assert.equal(markOutOfScope.structuredContent.code, 'EACCES_OUT_OF_SCOPE');

      const markRes = await client.callTool({
        name: 'rp_mark_output',
        arguments: { projectId: 'v11-proj-a', filePath: wsARef, action: 'mark', title: '协变量定稿备忘' },
      });
      assert.equal(markRes.structuredContent.ok, true);
      assert.equal(markRes.structuredContent.outputsMeta.deliverableCount, 3);
      assert.equal(markRes.structuredContent.outputsMeta.manualCount, 1);
      const markedOutput = markRes.structuredContent.outputs.find((o) => o.name === 'covariates_memo.md');
      assert.ok(markedOutput && markedOutput.isManual === true && markedOutput.title === '协变量定稿备忘');

      const unmarkRes = await client.callTool({
        name: 'rp_mark_output',
        arguments: { projectId: 'v11-proj-a', filePath: wsARef, action: 'unmark' },
      });
      assert.equal(unmarkRes.structuredContent.ok, true);
      assert.equal(unmarkRes.structuredContent.outputsMeta.deliverableCount, 2);
      assert.equal(unmarkRes.structuredContent.outputsMeta.manualCount, 0);

      // P0-3 rp_list_project_convs pagination
      const page1 = await client.callTool({
        name: 'rp_list_project_convs',
        arguments: { projectId: 'v11-proj-a', limit: 2, offset: 0 },
      });
      assert.equal(page1.structuredContent.ok, true);
      assert.equal(page1.structuredContent.projectId, 'v11-proj-a');
      assert.equal(page1.structuredContent.total, 4);
      assert.equal(page1.structuredContent.hasMore, true);
      assert.deepEqual(
        page1.structuredContent.conversations.map((c) => c.id),
        ['v11-c1', 'v11-c2']
      );
      assert.equal(page1.structuredContent.conversations[0].deliverableCount, 2);

      const page2 = await client.callTool({
        name: 'rp_list_project_convs',
        arguments: { projectId: 'v11-proj-a', limit: 2, offset: 2 },
      });
      assert.equal(page2.structuredContent.ok, true);
      assert.equal(page2.structuredContent.total, 4);
      assert.equal(page2.structuredContent.hasMore, false);
      assert.deepEqual(
        page2.structuredContent.conversations.map((c) => c.id),
        ['v11-c3', 'v11-c4']
      );

      // P0-3 rp_update_ui_state persistence + pinnedOrder/projectOrder/overviewSort in rp_bootstrap & open_research_projects
      await client.callTool({ name: 'rp_update_project', arguments: { projectId: 'v11-proj-a', pinned: true } });
      await client.callTool({ name: 'rp_update_project', arguments: { projectId: 'v11-proj-b', pinned: true } });
      const uiRes = await client.callTool({
        name: 'rp_update_ui_state',
        arguments: {
          pinnedOrder: ['v11-proj-b', 'v11-proj-a'],
          expandedProjectIds: ['v11-proj-a'],
          projectOrder: ['v11-proj-b', 'v11-proj-a', 'v11-proj-b'],
          overviewSort: 'manual',
        },
      });
      assert.equal(uiRes.structuredContent.ok, true);
      assert.deepEqual(uiRes.structuredContent.pinnedOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.deepEqual(uiRes.structuredContent.expandedProjectIds, ['v11-proj-a']);
      assert.deepEqual(uiRes.structuredContent.projectOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.equal(uiRes.structuredContent.overviewSort, 'manual');

      // Invalid overviewSort must be rejected by MCP schema/handler without corrupting stored state
      let invalidOverviewSortRejected = false;
      try {
        const badSortRes = await client.callTool({
          name: 'rp_update_ui_state',
          arguments: { overviewSort: 'invalid_sort_mode' },
        });
        invalidOverviewSortRejected = Boolean(badSortRes.isError);
      } catch {
        invalidOverviewSortRejected = true;
      }
      assert.equal(invalidOverviewSortRejected, true, 'Invalid overviewSort must be rejected');

      const uiStateDirect = getUiState(readProjectStore({ dataDir: v11DataDir }));
      assert.deepEqual(uiStateDirect.pinnedOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.deepEqual(uiStateDirect.expandedProjectIds, ['v11-proj-a']);
      assert.deepEqual(uiStateDirect.projectOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.equal(uiStateDirect.overviewSort, 'manual');
      updateUiState(v11DataDir, { expandedProjectIds: ['v11-proj-a', 'v11-proj-b'] });

      const bootV11 = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      assert.deepEqual(bootV11.structuredContent.pinnedOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.deepEqual(bootV11.structuredContent.expandedProjectIds, ['v11-proj-a', 'v11-proj-b']);
      assert.deepEqual(bootV11.structuredContent.projectOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.equal(bootV11.structuredContent.overviewSort, 'manual');
      assert.deepEqual(
        bootV11.structuredContent.projects.slice(0, 2).map((p) => p.id),
        ['v11-proj-b', 'v11-proj-a']
      );

      const openV11 = await client.callTool({ name: 'open_research_projects', arguments: {} });
      assert.deepEqual(openV11.structuredContent.pinnedOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.deepEqual(openV11.structuredContent.expandedProjectIds, ['v11-proj-a', 'v11-proj-b']);
      assert.deepEqual(openV11.structuredContent.projectOrder, ['v11-proj-b', 'v11-proj-a']);
      assert.equal(openV11.structuredContent.overviewSort, 'manual');

      // P0-4 live bridge create_conversation: default inject, avoid duplicate inject, and opt-out injectProjectContext: false
      const liveConvInject = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: 'v11-proj-a',
          prompt: '请评估异质性',
        },
      });
      assert.equal(liveConvInject.structuredContent.ok, true);
      assert.equal(liveConvInject.structuredContent.contextInjected, true);
      assert.ok(liveConvInject.structuredContent.openHint.includes('左侧原生项目栏'));
      assert.ok(mockLs.receivedRequests[0].body.prompt[0].text.includes('[项目上下文]'));

      const liveConvNoDup = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: 'v11-proj-a',
          prompt: '[项目上下文]\n自定义上下文\n\n继续分析',
        },
      });
      assert.equal(liveConvNoDup.structuredContent.ok, true);
      assert.equal(liveConvNoDup.structuredContent.contextInjected, false);
      const noDupText = mockLs.receivedRequests[1].body.prompt[0].text;
      assert.equal(noDupText.split('[项目上下文]').length - 1, 1, 'Should not duplicate [项目上下文] block');

      const liveConvOptOut = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: 'v11-proj-a',
          prompt: '纯问题不带上下文',
          injectProjectContext: false,
        },
      });
      assert.equal(liveConvOptOut.structuredContent.ok, true);
      assert.equal(liveConvOptOut.structuredContent.contextInjected, false);
      assert.equal(mockLs.receivedRequests[2].body.prompt[0].text, '纯问题不带上下文');
    } finally {
      await client.close();
      if (bridge) await bridge.close();
      await mockLs.close();
    }
  });

  // 14. v1.1.1 Unit test: progress.mjs (extractLatestConversationSteps, templates, toggle cycle, takeover, persistence & fallback)
  await runTest('v1.1.1 progress unit: update_steps parsing (string & array), templates, toggle cycle, seamless takeover & persistence', () => {
    assert.equal(PROGRESS_TEMPLATES.length, 3);
    assert.equal(PROGRESS_TEMPLATES.find((t) => t.id === 'research_paper').steps.length, 7);
    assert.equal(PROGRESS_TEMPLATES.find((t) => t.id === 'grant_proposal').steps.length, 7);
    assert.equal(PROGRESS_TEMPLATES.find((t) => t.id === 'data_analysis').steps.length, 5);

    const progBrainDir = join(rootTmp, 'prog-unit-brain');
    const progDataDir = join(rootTmp, 'prog-unit-data');
    const progWsDir = join(rootTmp, 'prog-unit-ws');
    mkdirSync(progBrainDir, { recursive: true });
    mkdirSync(progDataDir, { recursive: true });
    mkdirSync(progWsDir, { recursive: true });

    // Conv 1: update_steps with JSON string args.steps (multiple records -> last wins)
    const cStrLogs = join(progBrainDir, 'conv-steps-str', '.system_generated', 'logs');
    mkdirSync(cStrLogs, { recursive: true });
    const firstSteps = [
      { title: '旧步骤1', status: 'done' },
      { title: '旧步骤2', status: 'pending' },
    ];
    const latestSteps = [
      { title: '清洗 CHARLS 基线', status: 'done' },
      { title: '跳过冗余探索', status: 'skipped' },
      { title: '拟合主效应 Cox 模型', status: 'in_progress' },
      { title: '失败重试的敏感性分析', status: 'failed' },
      { title: '非法状态应被忽略', status: 'bogus_status' },
      { title: '撰写结果段', status: 'pending' },
    ];
    writeFileSync(
      join(cStrLogs, 'transcript.jsonl'),
      [
        JSON.stringify({
          timestamp: '2026-12-04T08:00:00.000Z',
          tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify(firstSteps) } }],
        }),
        JSON.stringify({
          timestamp: '2026-12-04T09:30:00.000Z',
          tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify(latestSteps) } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    // Conv 2: update_steps with array args.steps
    const cArrLogs = join(progBrainDir, 'conv-steps-arr', '.system_generated', 'logs');
    mkdirSync(cArrLogs, { recursive: true });
    writeFileSync(
      join(cArrLogs, 'transcript.jsonl'),
      JSON.stringify({
        timestamp: '2026-12-04T07:00:00.000Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: '数组步骤A', status: 'done' },
                { title: '数组步骤B', status: 'pending' },
              ],
            },
          },
        ],
      }) + '\n',
      'utf8'
    );

    // String format extraction
    const extractedStr = extractLatestConversationSteps(
      [
        { id: 'conv-no-steps', title: '空对话', lastModifiedTime: '2026-12-04T10:00:00.000Z' },
        { id: 'conv-steps-str', title: '主分析对话', lastModifiedTime: '2026-12-04T09:30:00.000Z' },
        { id: 'conv-steps-arr', title: '较早对话', lastModifiedTime: '2026-12-04T07:00:00.000Z' },
      ],
      { brainDir: progBrainDir }
    );
    assert.ok(extractedStr);
    assert.equal(extractedStr.conversationId, 'conv-steps-str');
    assert.equal(extractedStr.conversationTitle, '主分析对话');
    assert.equal(extractedStr.steps.length, 5, 'Invalid status item should be excluded');
    assert.deepEqual(
      extractedStr.steps.map((s) => ({ title: s.title, status: s.status })),
      [
        { title: '清洗 CHARLS 基线', status: 'done' },
        { title: '跳过冗余探索', status: 'done' },
        { title: '拟合主效应 Cox 模型', status: 'in_progress' },
        { title: '失败重试的敏感性分析', status: 'pending' },
        { title: '撰写结果段', status: 'pending' },
      ]
    );

    // Array format extraction
    const extractedArr = extractLatestConversationSteps(
      [{ id: 'conv-steps-arr', title: '数组对话', lastModifiedTime: '2026-12-04T07:00:00.000Z' }],
      { brainDir: progBrainDir }
    );
    assert.ok(extractedArr);
    assert.equal(extractedArr.steps.length, 2);
    assert.equal(extractedArr.steps[0].title, '数组步骤A');
    assert.equal(extractedArr.steps[0].status, 'done');

    // Stats check
    const stats = computeProgressStats(extractedStr.steps);
    assert.deepEqual(stats, {
      total: 5,
      done: 2,
      inProgress: 1,
      pending: 2,
      percent: 40,
      currentStepTitle: '拟合主效应 Cox 模型',
    });
    const pendingOnlyStats = computeProgressStats([
      { id: '1', title: '已完成步', status: 'done' },
      { id: '2', title: '待办第一步', status: 'pending' },
    ]);
    assert.equal(pendingOnlyStats.currentStepTitle, '待办第一步');
    assert.equal(pendingOnlyStats.percent, 50);

    // Only scans at most 8 conversations
    const manyConvs = [];
    for (let i = 0; i < 8; i += 1) {
      manyConvs.push({ id: `conv-empty-${i}`, title: `空${i}` });
    }
    manyConvs.push({ id: 'conv-steps-arr', title: '第9条应不扫' });
    assert.equal(extractLatestConversationSteps(manyConvs, { brainDir: progBrainDir }), null);

    // Auto read from conversation before manual file exists
    const convList = [{ id: 'conv-steps-arr', title: '数组对话', lastModifiedTime: '2026-12-04T07:00:00.000Z' }];
    const ctx = {
      primaryFolder: progWsDir,
      dataDir: progDataDir,
      projectId: 'proj-prog-unit',
      conversations: convList,
      brainDir: progBrainDir,
    };
    const initial = readProjectProgress(ctx);
    assert.equal(initial.source, 'conversation');
    assert.equal(initial.steps.length, 2);
    assert.equal(initial.filePath, join(realpathSync(progWsDir), '.agents', 'research-progress.json'));
    assert.equal(existsSync(initial.filePath), false);

    // Seamless takeover when toggling from source === 'conversation'
    const stepBId = initial.steps[1].id;
    const afterTakeover = updateProjectProgress(ctx, { action: 'toggle', stepId: stepBId });
    assert.equal(afterTakeover.source, 'manual');
    assert.equal(existsSync(afterTakeover.filePath), true);
    assert.equal(statSync(afterTakeover.filePath).mode & 0o777, 0o600);
    assert.equal(afterTakeover.steps[1].status, 'in_progress');
    assert.equal(afterTakeover.stats.currentStepTitle, '数组步骤B');

    // Toggle cycle: in_progress -> done -> pending -> in_progress
    const tDone = updateProjectProgress(ctx, { action: 'toggle', stepId: stepBId });
    assert.equal(tDone.steps[1].status, 'done');
    assert.equal(tDone.stats.percent, 100);
    const tPending = updateProjectProgress(ctx, { action: 'toggle', stepId: stepBId });
    assert.equal(tPending.steps[1].status, 'pending');
    const tInProg = updateProjectProgress(ctx, { action: 'toggle', stepId: stepBId });
    assert.equal(tInProg.steps[1].status, 'in_progress');

    // Apply template + add + edit + set_status + move + delete + sync_from_conversation + clear
    const tplRes = updateProjectProgress(ctx, { action: 'apply_template', templateId: 'data_analysis' });
    assert.equal(tplRes.source, 'manual');
    assert.equal(tplRes.steps.length, 5);
    assert.equal(tplRes.steps[0].title, '明确研究设计与变量口径');

    const added = updateProjectProgress(ctx, { action: 'add', title: '补充亚组交互项检验', status: 'in_progress' });
    assert.equal(added.steps.length, 6);
    const newStepId = added.steps[5].id;
    assert.equal(added.stats.currentStepTitle, '补充亚组交互项检验');

    const edited = updateProjectProgress(ctx, { action: 'edit', stepId: newStepId, title: '补充敏感性与交互项检验' });
    assert.equal(edited.steps[5].title, '补充敏感性与交互项检验');

    const movedUp = updateProjectProgress(ctx, { action: 'move', stepId: newStepId, direction: 'up' });
    assert.equal(movedUp.steps[4].id, newStepId);
    const movedDown = updateProjectProgress(ctx, { action: 'move', stepId: newStepId, direction: 'down' });
    assert.equal(movedDown.steps[5].id, newStepId);

    const setDone = updateProjectProgress(ctx, { action: 'set_status', stepId: newStepId, status: 'done' });
    assert.equal(setDone.steps[5].status, 'done');

    const deleted = updateProjectProgress(ctx, { action: 'delete', stepId: newStepId });
    assert.equal(deleted.steps.length, 5);

    const syncedBack = updateProjectProgress(ctx, { action: 'sync_from_conversation' });
    assert.equal(syncedBack.source, 'manual');
    assert.equal(syncedBack.steps.length, 2);
    assert.equal(syncedBack.steps[0].title, '数组步骤A');

    const cleared = updateProjectProgress(ctx, { action: 'clear' });
    assert.equal(cleared.source, 'empty');
    assert.equal(cleared.steps.length, 0);

    // Fallback to dataDir when primaryFolder is absent
    const fallbackCtx = {
      primaryFolder: null,
      dataDir: progDataDir,
      projectId: 'proj/fallback:01',
      conversations: [],
      brainDir: progBrainDir,
    };
    const fbApplied = updateProjectProgress(fallbackCtx, { action: 'apply_template', templateId: 'research_paper' });
    assert.equal(fbApplied.source, 'manual');
    assert.equal(fbApplied.steps.length, 7);
    assert.ok(fbApplied.filePath.startsWith(join(progDataDir, 'projects')));
    assert.equal(statSync(fbApplied.filePath).mode & 0o777, 0o600);
    const fbSummary = readProjectProgressSummary(fallbackCtx);
    assert.equal(fbSummary.total, 7);
    assert.equal(fbSummary.currentStepTitle, '文献调研与选题口径');
  });

  // 15. v1.1.1 E2E MCP test: rp_manage_progress, progressSummary in bootstrap, contextSummary & [项目上下文] progress injection
  await runTest('v1.1.1 MCP E2E: rp_manage_progress, bootstrap progressSummary, detail progress & context prompt injection', async () => {
    const pDataDir = join(rootTmp, 'v111-data');
    const pProjectsDir = join(rootTmp, 'v111-projects');
    const pBrainDir = join(rootTmp, 'v111-brain');
    const pDbPath = join(rootTmp, 'v111-summaries.db');
    const pWsDir = join(rootTmp, 'v111-ws');
    mkdirSync(pDataDir, { recursive: true });
    mkdirSync(pProjectsDir, { recursive: true });
    mkdirSync(pBrainDir, { recursive: true });
    mkdirSync(pWsDir, { recursive: true });

    writeFileSync(
      join(pProjectsDir, 'v111-proj.json'),
      JSON.stringify({
        id: 'v111-proj',
        name: '多国队列进度验证课题',
        projectResources: { resources: [{ folderUri: pathToFileURL(pWsDir).href }] },
      }),
      'utf8'
    );

    const dbP = new DatabaseSync(pDbPath);
    dbP.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL,
        group_id text NOT NULL DEFAULT ""
      );
    `);
    dbP
      .prepare(`
        INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, parent_conversation_id,
          killed, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        'v111-conv-1',
        '队列步骤同步对话',
        '推进中',
        9,
        '2026-12-04 11:00:00+00:00',
        JSON.stringify([pathToFileURL(pWsDir).href]),
        'IDLE',
        '',
        'v111-proj',
        '',
        0,
        '2026-12-04 10:55:00+00:00'
      );
    dbP.close();

    const pConvLogs = join(pBrainDir, 'v111-conv-1', '.system_generated', 'logs');
    mkdirSync(pConvLogs, { recursive: true });
    writeFileSync(
      join(pConvLogs, 'transcript.jsonl'),
      JSON.stringify({
        timestamp: '2026-12-04T11:00:00.000Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: '基线变量对齐', status: 'done' },
                { title: 'Cox 比例风险主模型', status: 'in_progress' },
                { title: '敏感性检验与绘图', status: 'pending' },
              ]),
            },
          },
        ],
      }) + '\n',
      'utf8'
    );

    const fakeCsrf = 'csrf-v111-secret-token-789';
    const mockLs = await startMockLanguageServer(fakeCsrf);
    const bridge = await startBridgeServer({
      dataDir: pDataDir,
      lsAddress: mockLs.address,
      csrfToken: fakeCsrf,
    });

    const client = new Client({ name: 'self-test-v111-client', version: '1.1.1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(PLUGIN_ROOT, 'src', 'server.mjs')],
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: pDataDir,
        RESEARCH_PROJECTS_PROJECTS_DIR: pProjectsDir,
        RESEARCH_PROJECTS_SUMMARIES_DB: pDbPath,
        RESEARCH_PROJECTS_BRAIN_DIR: pBrainDir,
        RESEARCH_PROJECTS_SIDECARS_DIR: sidecarsDir,
        RESEARCH_PROJECTS_CONFIG_JSON: configJsonPath,
        RESEARCH_PROJECTS_PLUGINS_DIR: pluginsDir,
        RESEARCH_PROJECTS_ROOTS: '',
        RESEARCH_PROJECTS_OPEN_DRY_RUN: '1',
        RESEARCH_PROJECTS_SKIP_AGY_MODELS: '1',
      },
    });

    try {
      await client.connect(transport);

      // 1. rp_bootstrap & open_research_projects include progressSummary
      const bootRes = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      const bootProj = bootRes.structuredContent.projects.find((p) => p.id === 'v111-proj');
      assert.ok(bootProj && bootProj.progressSummary);
      assert.equal(bootProj.progressSummary.total, 3);
      assert.equal(bootProj.progressSummary.done, 1);
      assert.equal(bootProj.progressSummary.inProgress, 1);
      assert.equal(bootProj.progressSummary.percent, 33);
      assert.equal(bootProj.progressSummary.currentStepTitle, 'Cox 比例风险主模型');

      const openRes = await client.callTool({ name: 'open_research_projects', arguments: {} });
      const openProj = openRes.structuredContent.projects.find((p) => p.id === 'v111-proj');
      assert.equal(openProj.progressSummary.total, 3);

      // 2. rp_get_project_detail returns progress (source: 'conversation') and enriched contextSummary
      const detailRes = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: 'v111-proj' },
      });
      const detail = detailRes.structuredContent;
      assert.equal(detail.progress.source, 'conversation');
      assert.equal(detail.progress.steps.length, 3);
      assert.equal(detail.progress.templates.length, 3);
      assert.equal(detail.contextSummary.progressDone, 1);
      assert.equal(detail.contextSummary.progressTotal, 3);
      assert.equal(detail.contextSummary.currentStepTitle, 'Cox 比例风险主模型');

      // 3. rp_manage_progress seamless takeover via toggle + add + move + delete + apply_template + sync_from_conversation
      const step2Id = detail.progress.steps[1].id;
      const togRes = await client.callTool({
        name: 'rp_manage_progress',
        arguments: { projectId: 'v111-proj', action: 'toggle', stepId: step2Id },
      });
      assert.equal(togRes.structuredContent.ok, true);
      assert.equal(togRes.structuredContent.progress.source, 'manual');
      assert.equal(togRes.structuredContent.progress.stats.done, 2);
      assert.equal(togRes.structuredContent.progress.stats.currentStepTitle, '敏感性检验与绘图');

      // 4. rp_create_conversation injects progress summary into [项目上下文]
      const convWithProgress = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: 'v111-proj',
          prompt: '请开始执行敏感性检验',
        },
      });
      assert.equal(convWithProgress.structuredContent.ok, true);
      assert.equal(convWithProgress.structuredContent.contextInjected, true);
      const sentPrompt = mockLs.receivedRequests[0].body.prompt[0].text;
      assert.ok(sentPrompt.includes('[项目上下文]'));
      assert.ok(
        sentPrompt.includes('- 当前推进进度：已完成 2/3 步（当前：敏感性检验与绘图）'),
        `Expected progress line in prompt, got:\n${sentPrompt}`
      );
      assert.equal(convWithProgress.structuredContent.contextSummary.progressDone, 2);
      assert.equal(convWithProgress.structuredContent.contextSummary.progressTotal, 3);

      // 5. Apply template via rp_manage_progress & verify persistence
      const tplRes = await client.callTool({
        name: 'rp_manage_progress',
        arguments: { projectId: 'v111-proj', action: 'apply_template', templateId: 'grant_proposal' },
      });
      assert.equal(tplRes.structuredContent.ok, true);
      assert.equal(tplRes.structuredContent.progress.steps.length, 7);
      assert.equal(tplRes.structuredContent.progress.steps[0].title, '梳理申报指南与评分口径');

      // 6. Sync back from conversation, then clear, then verify no progress line when empty
      const syncRes = await client.callTool({
        name: 'rp_manage_progress',
        arguments: { projectId: 'v111-proj', action: 'sync_from_conversation' },
      });
      assert.equal(syncRes.structuredContent.ok, true);
      assert.equal(syncRes.structuredContent.progress.steps.length, 3);

      const clearRes = await client.callTool({
        name: 'rp_manage_progress',
        arguments: { projectId: 'v111-proj', action: 'clear' },
      });
      assert.equal(clearRes.structuredContent.ok, true);
      assert.equal(clearRes.structuredContent.progress.source, 'empty');
      assert.equal(clearRes.structuredContent.progress.steps.length, 0);

      const convAfterClear = await client.callTool({
        name: 'rp_create_conversation',
        arguments: {
          projectId: 'v111-proj',
          prompt: '清空进度后的对话',
        },
      });
      assert.equal(convAfterClear.structuredContent.ok, true);
      const sentAfterClear = mockLs.receivedRequests[1].body.prompt[0].text;
      assert.ok(!sentAfterClear.includes('当前推进进度：'));
    } finally {
      await client.close();
      await bridge.close();
      await mockLs.close();
    }
  });

  // 16. Outside-of-project transcript recovery, fallback retry on LS 404, & rp_bind_native_project
  await runTest('v1.2 outside-of-project transcript recovery, LS 404 retry fallback & rp_bind_native_project', async () => {
    const v12Root = join(rootTmp, 'v12-root');
    const v12DataDir = join(rootTmp, 'v12-data');
    const v12ProjectsDir = join(rootTmp, 'v12-projects');
    const v12BrainDir = join(rootTmp, 'v12-brain');
    const v12DbPath = join(rootTmp, 'v12-summaries.db');
    const v12TopicA = join(v12Root, '白内障生信（测试）');
    const v12TopicB = join(v12Root, '热浪队列（测试）');
    mkdirSync(v12TopicA, { recursive: true });
    mkdirSync(v12TopicB, { recursive: true });
    mkdirSync(v12DataDir, { recursive: true });
    mkdirSync(v12ProjectsDir, { recursive: true });
    mkdirSync(v12BrainDir, { recursive: true });

    // Parent root also registered as a native project to confirm parent does NOT steal child inferred conversations
    writeFileSync(
      join(v12ProjectsDir, 'nat-root.json'),
      JSON.stringify({
        id: 'nat-root',
        name: '科研根工作区',
        projectResources: { resources: [{ folderUri: pathToFileURL(v12Root).href }] },
      }),
      'utf8'
    );

    const db12 = new DatabaseSync(v12DbPath);
    db12.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL,
        group_id text NOT NULL DEFAULT ""
      );
    `);
    const ins12 = db12.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, parent_conversation_id,
        killed, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins12.run('out-a', 'Cataract Review', '检查代码', 12, '2026-12-05 10:25:00+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', 'outside-of-project', '', 0, '2026-12-05 10:25:00+00:00');
    ins12.run('out-b', '热浪交接', '检查进度', 8, '2026-12-05 09:50:00+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', 'outside-of-project', '', 0, '2026-12-05 09:50:00+00:00');
    ins12.run('out-unrelated', '无关闲聊', '闲聊', 2, '2026-12-05 08:00:00+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', 'outside-of-project', '', 0, '2026-12-05 08:00:00+00:00');
    db12.close();

    // Transcripts for out-a ([项目上下文]) and out-b (no-context prefix) and out-unrelated
    mkdirSync(join(v12BrainDir, 'out-a', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(v12BrainDir, 'out-a', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n[项目上下文]\n项目名称：白内障生信（测试）\n课题目录：\n- ${realpathSync(v12TopicA)}\n\n读取交接文档\n</USER_REQUEST>`,
      }) + '\n',
      'utf8'
    );
    mkdirSync(join(v12BrainDir, 'out-b', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(v12BrainDir, 'out-b', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: `[科研课题：热浪队列（测试）（本地目录：${realpathSync(v12TopicB)}）]\n\n看看进度`,
      }) + '\n',
      'utf8'
    );
    mkdirSync(join(v12BrainDir, 'out-unrelated', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(v12BrainDir, 'out-unrelated', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '今天天气不错',
      }) + '\n',
      'utf8'
    );

    const fakeCsrf = 'csrf-v12-secret-token-321';
    const mockLs = await startMockLanguageServer(fakeCsrf, {
      sequentialIds: true,
      onCreateConversation: ({ body }) => {
        // Simulate running LS not recognizing freshly written native project JSON yet
        if (body.projectId && body.projectId !== 'nat-root') {
          return {
            status: 404,
            body: { message: 'project not found in running LS' },
          };
        }
        return null;
      },
    });
    const bridge = await startBridgeServer({
      dataDir: v12DataDir,
      lsAddress: mockLs.address,
      csrfToken: fakeCsrf,
    });

    const client = new Client({ name: 'self-test-v12-client', version: '1.2.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(PLUGIN_ROOT, 'src', 'server.mjs')],
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: v12DataDir,
        RESEARCH_PROJECTS_PROJECTS_DIR: v12ProjectsDir,
        RESEARCH_PROJECTS_SUMMARIES_DB: v12DbPath,
        RESEARCH_PROJECTS_BRAIN_DIR: v12BrainDir,
        RESEARCH_PROJECTS_SIDECARS_DIR: sidecarsDir,
        RESEARCH_PROJECTS_CONFIG_JSON: configJsonPath,
        RESEARCH_PROJECTS_PLUGINS_DIR: pluginsDir,
        RESEARCH_PROJECTS_ROOTS: v12Root,
        RESEARCH_PROJECTS_OPEN_DRY_RUN: '1',
        RESEARCH_PROJECTS_SKIP_AGY_MODELS: '1',
      },
    });

    try {
      await client.connect(transport);

      const boot = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      const projA = boot.structuredContent.projects.find((p) => p.name === '白内障生信（测试）');
      const projB = boot.structuredContent.projects.find((p) => p.name === '热浪队列（测试）');
      const rootProj = boot.structuredContent.projects.find((p) => p.id === 'nat-root');
      assert.ok(projA && projB && rootProj);
      assert.equal(projA.conversationCount, 1);
      assert.equal(projB.conversationCount, 1);
      assert.equal(rootProj.conversationCount, 0, 'Parent native project must not match child inferred conversations');

      const detA = await client.callTool({ name: 'rp_get_project_detail', arguments: { projectId: projA.id } });
      assert.deepEqual(detA.structuredContent.conversations.map((c) => c.id), ['out-a']);
      const detB = await client.callTool({ name: 'rp_get_project_detail', arguments: { projectId: projB.id } });
      assert.deepEqual(detB.structuredContent.conversations.map((c) => c.id), ['out-b']);

      // rp_bind_native_project: create, idempotent reuse, and no-folder rejection (when LS returns 404)
      const bindB1 = await client.callTool({ name: 'rp_bind_native_project', arguments: { projectId: projB.id } });
      assert.equal(bindB1.structuredContent.ok, true);
      assert.equal(bindB1.structuredContent.created, true);
      assert.equal(bindB1.structuredContent.alreadyLinked, false);
      assert.equal(bindB1.structuredContent.sidebarInitialized, false);
      assert.equal(bindB1.structuredContent.sidebarPendingReload, true);
      assert.ok(existsSync(bindB1.structuredContent.filePath));
      const parsedBJson = JSON.parse(readFileSync(bindB1.structuredContent.filePath, 'utf8'));
      assert.equal(parsedBJson.id, bindB1.structuredContent.nativeProjectId);
      assert.equal(parsedBJson.name, '热浪队列（测试）');
      assert.equal(parsedBJson.permissionGrants.v2Migrated, true);

      const bindB2 = await client.callTool({ name: 'rp_bind_native_project', arguments: { projectId: projB.id } });
      assert.equal(bindB2.structuredContent.ok, true);
      assert.equal(bindB2.structuredContent.created, false);
      assert.equal(bindB2.structuredContent.alreadyLinked, true);
      assert.equal(bindB2.structuredContent.nativeProjectId, bindB1.structuredContent.nativeProjectId);

      const noFolderProj = await client.callTool({
        name: 'rp_create_project',
        arguments: { name: '无目录测试项目' },
      });
      const bindNoFolder = await client.callTool({
        name: 'rp_bind_native_project',
        arguments: { projectId: noFolderProj.structuredContent.project.id },
      });
      assert.equal(bindNoFolder.isError, true);
      assert.equal(bindNoFolder.structuredContent.code, 'EINVAL');

      // rp_create_conversation on projA: auto-registers native JSON, gets 404 from running LS, retries without projectId,
      // persists conversationLinks, and appears immediately in rp_get_project_detail and rp_list_project_convs
      const beforeConvAReqs = mockLs.receivedRequests.length;
      const convA = await client.callTool({
        name: 'rp_create_conversation',
        arguments: { projectId: projA.id, title: '重试兜底测试对话', prompt: '请立即出现在工作台' },
      });
      assert.equal(convA.structuredContent.ok, true);
      assert.equal(convA.structuredContent.nativeProjectRegistered, true);
      assert.equal(convA.structuredContent.nativeProjectPendingReload, true);
      assert.ok(convA.structuredContent.openHint.includes('刷新或重启 Antigravity'));
      assert.equal(mockLs.receivedRequests.length, beforeConvAReqs + 2);
      assert.equal(mockLs.receivedRequests[beforeConvAReqs].body.projectId, convA.structuredContent.nativeProjectId);
      assert.equal(mockLs.receivedRequests[beforeConvAReqs + 1].body.projectId, undefined);

      const detAAfter = await client.callTool({ name: 'rp_get_project_detail', arguments: { projectId: projA.id } });
      assert.equal(detAAfter.structuredContent.conversations.length, 2);
      assert.equal(detAAfter.structuredContent.conversations[0].id, convA.structuredContent.conversation.id);
      assert.equal(detAAfter.structuredContent.conversations[0].title, '重试兜底测试对话');

      const listConvsA = await client.callTool({
        name: 'rp_list_project_convs',
        arguments: { projectId: projA.id, limit: 10, offset: 0 },
      });
      assert.equal(listConvsA.structuredContent.total, 2);
      assert.equal(listConvsA.structuredContent.conversations[0].id, convA.structuredContent.conversation.id);
    } finally {
      await client.close();
      await bridge.close();
      await mockLs.close();
    }
  });

  // 17. rp_bind_native_project: empty seed conversation initialization & idempotency
  await runTest('v1.2 rp_bind_native_project: empty seed conversation initialization & idempotency', async () => {
    const seedRoot = join(rootTmp, 'seed-root');
    const seedDataDir = join(rootTmp, 'seed-data');
    const seedProjectsDir = join(rootTmp, 'seed-projects');
    const seedBrainDir = join(rootTmp, 'seed-brain');
    const seedDbPath = join(rootTmp, 'seed-summaries.db');
    const seedTopic = join(seedRoot, '眼底队列初始化课题');
    mkdirSync(seedTopic, { recursive: true });
    mkdirSync(seedDataDir, { recursive: true });
    mkdirSync(seedProjectsDir, { recursive: true });
    mkdirSync(seedBrainDir, { recursive: true });

    const dbSeed = new DatabaseSync(seedDbPath);
    dbSeed.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL,
        group_id text NOT NULL DEFAULT ""
      );
    `);
    dbSeed.close();

    const fakeCsrf = 'csrf-seed-secret-token-654';
    const mockLs = await startMockLanguageServer(fakeCsrf, { sequentialIds: true });
    const bridge = await startBridgeServer({
      dataDir: seedDataDir,
      lsAddress: mockLs.address,
      csrfToken: fakeCsrf,
    });

    const client = new Client({ name: 'self-test-seed-client', version: '1.2.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(PLUGIN_ROOT, 'src', 'server.mjs')],
      env: {
        ...process.env,
        RESEARCH_PROJECTS_DATA_DIR: seedDataDir,
        RESEARCH_PROJECTS_PROJECTS_DIR: seedProjectsDir,
        RESEARCH_PROJECTS_SUMMARIES_DB: seedDbPath,
        RESEARCH_PROJECTS_BRAIN_DIR: seedBrainDir,
        RESEARCH_PROJECTS_SIDECARS_DIR: sidecarsDir,
        RESEARCH_PROJECTS_CONFIG_JSON: configJsonPath,
        RESEARCH_PROJECTS_PLUGINS_DIR: pluginsDir,
        RESEARCH_PROJECTS_ROOTS: seedRoot,
        RESEARCH_PROJECTS_OPEN_DRY_RUN: '1',
        RESEARCH_PROJECTS_SKIP_AGY_MODELS: '1',
      },
    });

    try {
      await client.connect(transport);
      const boot = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      const seedProj = boot.structuredContent.projects.find((p) => p.name === '眼底队列初始化课题');
      assert.ok(seedProj);

      const bind1 = await client.callTool({
        name: 'rp_bind_native_project',
        arguments: { projectId: seedProj.id },
      });
      assert.equal(bind1.structuredContent.ok, true);
      assert.equal(bind1.structuredContent.created, true);
      assert.equal(bind1.structuredContent.sidebarInitialized, true);
      assert.equal(bind1.structuredContent.sidebarPendingReload, false);
      assert.ok(bind1.structuredContent.seedConversation?.id);
      assert.equal(mockLs.receivedRequests.length, 1);
      assert.equal(mockLs.receivedRequests[0].body.projectId, bind1.structuredContent.nativeProjectId);
      assert.equal(mockLs.receivedRequests[0].body.prompt, undefined, 'Seed conversation must NOT send prompt');

      const detSeed = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: seedProj.id },
      });
      assert.equal(detSeed.structuredContent.conversations.length, 1);
      assert.equal(detSeed.structuredContent.conversations[0].id, bind1.structuredContent.seedConversation.id);
      assert.equal(detSeed.structuredContent.conversations[0].status, 'CASCADE_RUN_STATUS_IDLE');
      assert.equal(detSeed.structuredContent.conversations[0].notFullyIdle, false);

      // Second call must be idempotent and NOT call CreateConversation again
      const bind2 = await client.callTool({
        name: 'rp_bind_native_project',
        arguments: { projectId: seedProj.id },
      });
      assert.equal(bind2.structuredContent.ok, true);
      assert.equal(bind2.structuredContent.created, false);
      assert.equal(bind2.structuredContent.alreadyLinked, true);
      assert.equal(mockLs.receivedRequests.length, 1);
    } finally {
      await client.close();
      await bridge.close();
      await mockLs.close();
    }
  });

  console.log(`\nAll ${passed} backend & E2E tests passed!\n`);
} finally {
  try {
    rmSync(rootTmp, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}
