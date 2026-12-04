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
  generateFilePreview,
  openLocalPath,
} from '../src/lib/preview-engine.mjs';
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
  setPreferredModel,
  updateProjectMeta,
} from '../src/lib/project-store.mjs';
import {
  AUXILIARY_DIR_NAMES,
  DEFAULT_RESEARCH_ROOT,
  getDefaultResearchRoots,
  scanResearchRootProjects,
} from '../src/lib/research-roots.mjs';
import {
  assertPathInProject,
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

async function startMockLanguageServer(expectedCsrf) {
  const receivedRequests = [];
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
      const responsePayload = {
        conversation: {
          id: 'conv-created-001',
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
  await runTest('MCP server E2E: resource + all 13 tools + security rejections over StdioClientTransport', async () => {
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

      // 13 Tools check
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
      ];
      assert.equal(tools.length, 13, `Expected 13 tools, got ${tools.length}`);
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

      // 2. rp_bootstrap
      const bootRes = await client.callTool({ name: 'rp_bootstrap', arguments: {} });
      assert.equal(bootRes.structuredContent.capabilities.sidecarStudioInstalled, true);
      assert.equal(bootRes.structuredContent.bridgeStatus.ready, true);
      assert.equal(bootRes.structuredContent.counts.nativeOther, 1);
      assert.equal(bootRes.structuredContent.counts.system, 2);
      assert.ok(Array.isArray(bootRes.structuredContent.availableModels));
      assert.equal(bootRes.structuredContent.availableModels[0].id, '');
      assert.equal(bootRes.structuredContent.preferredModel, '');

      // 3. rp_get_project_detail
      const detailRes = await client.callTool({
        name: 'rp_get_project_detail',
        arguments: { projectId: nativeProjId },
      });
      assert.equal(detailRes.structuredContent.ok, true);
      assert.equal(detailRes.structuredContent.conversations.length, 1);
      assert.ok(detailRes.structuredContent.outputs.length >= 5);
      assert.equal(detailRes.structuredContent.automations.length, 1);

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

      // rp_create_conversation on research_dir without native project prepends local folder hint
      const convB = await client.callTool({
        name: 'rp_create_conversation',
        arguments: { projectId: topicBProj.id, title: '课题B新对话', prompt: '梳理文献' },
      });
      assert.equal(convB.structuredContent.ok, true);
      assert.equal(mockLs.receivedRequests[1].body.projectId, undefined);
      assert.ok(mockLs.receivedRequests[1].body.prompt[0].text.includes(realpathSync(e2eTopicB)));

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

  console.log(`\nAll ${passed} backend & E2E tests passed!\n`);
} finally {
  try {
    rmSync(rootTmp, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}
