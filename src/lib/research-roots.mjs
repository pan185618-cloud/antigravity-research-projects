import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const DEFAULT_RESEARCH_ROOT = join(
  homedir(),
  'Desktop',
  '本地工作流（小研）',
  '科研工作流',
  'projects'
);

export const AUXILIARY_DIR_NAMES = new Set([
  '99_audit',
  'codex_figure',
  'pss_qa',
  'ophtho-site-audit',
  'archive',
  'tmp',
  'temp',
]);

const MAX_CHILDREN_MTIME_SCAN = 80;

export function isAuxiliaryDirName(name) {
  if (typeof name !== 'string' || !name) return false;
  return AUXILIARY_DIR_NAMES.has(name) || name.startsWith('_');
}

export function getDefaultResearchRoots() {
  if (process.env.RESEARCH_PROJECTS_ROOTS !== undefined) {
    const raw = String(process.env.RESEARCH_PROJECTS_ROOTS).trim();
    if (!raw) return [];
    const parts = raw
      .split(/[:;]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const part of parts) {
      if (!isAbsolute(part)) continue;
      const resolved = resolve(part);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      out.push(resolved);
    }
    return out;
  }

  try {
    if (existsSync(DEFAULT_RESEARCH_ROOT) && statSync(DEFAULT_RESEARCH_ROOT).isDirectory()) {
      return [DEFAULT_RESEARCH_ROOT];
    }
  } catch {
    // Ignore filesystem errors when checking default root
  }
  return [];
}

function computeDirMtimeMs(realDir, baseMtimeMs) {
  let maxMtimeMs = Number.isFinite(baseMtimeMs) ? baseMtimeMs : 0;
  let children;
  try {
    children = readdirSync(realDir);
  } catch {
    return maxMtimeMs;
  }

  let scanned = 0;
  for (const childName of children) {
    if (!childName || childName === '.DS_Store') continue;
    scanned += 1;
    if (scanned > MAX_CHILDREN_MTIME_SCAN) break;
    try {
      const childStat = statSync(join(realDir, childName));
      if (Number.isFinite(childStat.mtimeMs) && childStat.mtimeMs > maxMtimeMs) {
        maxMtimeMs = childStat.mtimeMs;
      }
    } catch {
      // Skip broken symlinks or unreadable entries
    }
  }
  return maxMtimeMs;
}

export function scanResearchRootProjects(researchRoots = []) {
  if (!Array.isArray(researchRoots) || researchRoots.length === 0) {
    return [];
  }

  const seenRealDirs = new Set();
  const projects = [];

  for (const rawRoot of researchRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const candidate = rawRoot.trim();
    if (!isAbsolute(candidate)) continue;

    let realRoot;
    try {
      const resolvedRoot = resolve(candidate);
      if (!existsSync(resolvedRoot)) continue;
      realRoot = realpathSync(resolvedRoot);
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }

    let entries;
    try {
      entries = readdirSync(realRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const name = entry.name;
      if (!name || name.startsWith('.')) continue;

      const entryPath = join(realRoot, name);
      if (!entry.isDirectory()) {
        if (!entry.isSymbolicLink()) continue;
        try {
          if (!statSync(entryPath).isDirectory()) continue;
        } catch {
          continue;
        }
      }

      let realDir;
      let dirStat;
      try {
        realDir = realpathSync(entryPath);
        dirStat = statSync(realDir);
        if (!dirStat.isDirectory()) continue;
      } catch {
        continue;
      }

      if (seenRealDirs.has(realDir)) continue;
      seenRealDirs.add(realDir);

      const id = `dir-${createHash('sha1').update(realDir).digest('hex').slice(0, 12)}`;
      const dirMtimeMs = computeDirMtimeMs(realDir, dirStat.mtimeMs);
      const isAuxiliaryDir = isAuxiliaryDirName(name);
      const isGit = existsSync(join(realDir, '.git'));
      const hasAgentsMd = existsSync(join(realDir, 'AGENTS.md'));

      projects.push({
        id,
        name,
        source: 'research_dir',
        rootPath: realRoot,
        folderPath: realDir,
        isAuxiliaryDir,
        isGit,
        hasAgentsMd,
        dirMtimeMs,
        exists: true,
      });
    }
  }

  projects.sort((a, b) => (b.dirMtimeMs || 0) - (a.dirMtimeMs || 0));
  return projects;
}
