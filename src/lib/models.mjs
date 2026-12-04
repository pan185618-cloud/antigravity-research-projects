import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CACHE_TTL_MS = 10 * 60 * 1000;
const AGY_TIMEOUT_MS = 6000;

export const DEFAULT_MODEL_OPTION = Object.freeze({
  id: '',
  label: '默认（跟随 Antigravity 设置）',
  group: '默认',
  isDefault: true,
});

export const FALLBACK_MODELS = Object.freeze([
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', group: 'Gemini 4 Carbon' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', group: 'Gemini 4 Hydrogen' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', group: 'Orchestrator' },
  { id: 'pro', label: 'Gemini Pro (pro)', group: '其他模型' },
  { id: 'flash', label: 'Gemini Flash (flash)', group: '其他模型' },
]);

let cachedModels = null;
let cachedAt = 0;

/**
 * 根据模型 ID 前缀智能分组。
 */
export function getModelGroup(id) {
  const lower = String(id || '').trim().toLowerCase();
  if (lower.startsWith('gemini-4-neon')) return 'Gemini 4 Neon';
  if (lower.startsWith('gemini-4-carbon')) return 'Gemini 4 Carbon';
  if (lower.startsWith('gemini-4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (lower.startsWith('gemini-pro-orchestrator')) return 'Orchestrator';
  if (lower.startsWith('claude-')) return 'Claude';
  return '其他模型';
}

function stripAnsiSequences(text) {
  return String(text || '')
    // OSC sequences (BEL or ST terminated)
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    // CSI sequences
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    // Other 2-byte ESC sequences
    .replace(/\x1B[@-Z\\-_]/g, '')
    // Other C0 control chars except \t, \n, \r
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/**
 * 解析 `agy models` 终端输出，剥离 ANSI 控制符与 `\r` spinner 残留行。
 */
export function parseAgyModelsOutput(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return [];
  }

  const cleanText = stripAnsiSequences(rawText).replace(/\r\n/g, '\n');
  const lines = cleanText.split('\n');
  const seen = new Set();
  const models = [];

  for (const rawLine of lines) {
    // 处理同一行内的 `\r` spinner 覆写：仅保留最后一个 `\r` 后的内容
    const resolvedLine = rawLine.includes('\r')
      ? rawLine.slice(rawLine.lastIndexOf('\r') + 1)
      : rawLine;
    const line = resolvedLine.trim();
    if (!line) continue;

    // 跳过常见 spinner / 状态提示 / 表格分隔线
    if (/^[\u2800-\u28FF]/.test(line)) continue;
    if (/^(?:Fetching|Loading|Available|Error|Warning)\b/i.test(line)) continue;
    if (/^[-=]+$/.test(line)) continue;

    const match = line.match(/^([a-z0-9][a-z0-9._:/-]*)(\t+|\s+)(.+)$/);
    if (!match) continue;

    const id = match[1].trim();
    const sep = match[2];
    const label = match[3].trim();
    if (!id || !label || /^[-=]+$/.test(label)) continue;

    // 若为单空格分隔，仅接受典型模型 ID（含连字符或已知别名），避免误匹配英文提示句
    const hasWideSep = sep.includes('\t') || sep.length >= 2;
    if (!hasWideSep && !id.includes('-') && !['pro', 'flash'].includes(id)) {
      continue;
    }

    if (seen.has(id)) continue;
    seen.add(id);

    models.push({
      id,
      label,
      group: getModelGroup(id),
    });
  }

  return models;
}

function getAgyCandidates() {
  const raw = [
    process.env.AGY_BIN && process.env.AGY_BIN.trim() ? process.env.AGY_BIN.trim() : null,
    join(homedir(), '.local', 'bin', 'agy'),
    'agy',
  ].filter(Boolean);

  const seen = new Set();
  const out = [];
  for (const bin of raw) {
    if (seen.has(bin)) continue;
    seen.add(bin);
    out.push(bin);
  }
  return out;
}

function runAgyModelsSync() {
  const candidates = getAgyCandidates();
  for (const bin of candidates) {
    if (bin.includes('/') && !existsSync(bin)) {
      continue;
    }
    try {
      const stdout = execFileSync(bin, ['models'], {
        encoding: 'utf8',
        timeout: AGY_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        return parsed;
      }
    } catch {
      // 捕获异常不崩溃，继续尝试下一候选或回退兜底列表
    }
  }
  return [];
}

function cloneModelsList(list) {
  return list.map((item) => ({ ...item }));
}

function buildFinalModelsList(parsedModels) {
  const body = Array.isArray(parsedModels) && parsedModels.length > 0
    ? parsedModels
    : FALLBACK_MODELS;
  return cloneModelsList([DEFAULT_MODEL_OPTION, ...body]);
}

export function clearModelsCache() {
  cachedModels = null;
  cachedAt = 0;
}

/**
 * 列出可用模型清单（始终在第 0 项包含默认项，带 10 分钟内存缓存与异常兜底）。
 */
export function listAvailableModels({ force = false, runner } = {}) {
  if (typeof runner === 'function') {
    try {
      const result = runner();
      const rawText = typeof result === 'string' ? result : result?.stdout || '';
      return buildFinalModelsList(parseAgyModelsOutput(rawText));
    } catch {
      return buildFinalModelsList([]);
    }
  }

  if (process.env.RESEARCH_PROJECTS_SKIP_AGY_MODELS === '1') {
    return buildFinalModelsList([]);
  }

  const now = Date.now();
  if (!force && cachedModels && now - cachedAt < CACHE_TTL_MS) {
    return cloneModelsList(cachedModels);
  }

  const parsed = runAgyModelsSync();
  const finalList = buildFinalModelsList(parsed);
  cachedModels = cloneModelsList(finalList);
  cachedAt = now;
  return finalList;
}
