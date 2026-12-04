import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function getDefaultProjectsDir() {
  return join(homedir(), '.gemini', 'config', 'projects');
}

export function decodeFolderUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return null;
  const trimmed = uri.trim();
  if (trimmed.startsWith('file://')) {
    try {
      return resolve(fileURLToPath(trimmed));
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith('/')) {
    return resolve(trimmed);
  }
  return null;
}

function extractFoldersFromResources(resources) {
  if (!Array.isArray(resources)) return [];
  const seen = new Set();
  const folders = [];

  for (const resource of resources) {
    if (!resource || typeof resource !== 'object') continue;
    const candidates = [];
    if (typeof resource.folderUri === 'string' && resource.folderUri.trim()) {
      candidates.push({
        uri: resource.folderUri.trim(),
        isGit: false,
        defaultBranch: null,
      });
    }
    if (
      resource.gitFolder &&
      typeof resource.gitFolder === 'object' &&
      typeof resource.gitFolder.folderUri === 'string' &&
      resource.gitFolder.folderUri.trim()
    ) {
      candidates.push({
        uri: resource.gitFolder.folderUri.trim(),
        isGit: true,
        defaultBranch:
          typeof resource.gitFolder.defaultBranch === 'string' &&
          resource.gitFolder.defaultBranch.trim()
            ? resource.gitFolder.defaultBranch.trim()
            : null,
      });
    }

    for (const candidate of candidates) {
      const folderPath = decodeFolderUri(candidate.uri);
      if (!folderPath) continue;
      if (seen.has(folderPath)) {
        const existing = folders.find((f) => f.path === folderPath);
        if (existing && candidate.isGit) {
          existing.isGit = true;
          if (candidate.defaultBranch) existing.defaultBranch = candidate.defaultBranch;
        }
        continue;
      }
      seen.add(folderPath);

      let exists = false;
      try {
        exists = existsSync(folderPath) && statSync(folderPath).isDirectory();
      } catch {
        exists = false;
      }

      folders.push({
        path: folderPath,
        uri: candidate.uri,
        name: basename(folderPath) || folderPath,
        isGit: candidate.isGit,
        defaultBranch: candidate.defaultBranch,
        exists,
        source: 'native',
      });
    }
  }

  return folders;
}

export function parseNativeProjectFile(filePath) {
  let raw;
  try {
    const content = readFileSync(filePath, 'utf8');
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;

  const fallbackId = basename(filePath, '.json');
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fallbackId;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  const isWorkspaceOnly = Boolean(raw.isWorkspaceOnly);
  const folders = extractFoldersFromResources(raw.projectResources?.resources);
  const isSystemProject =
    id === 'default-cli-project' || (folders.length === 0 && name.includes('/'));
  const primaryFolder =
    folders.find((f) => f.exists)?.path || (folders.length > 0 ? folders[0].path : null);

  return {
    id,
    name,
    source: 'native',
    isWorkspaceOnly,
    isSystemProject,
    folders,
    primaryFolder,
  };
}

export function loadNativeProjects(options = {}) {
  const projectsDir = options.projectsDir || getDefaultProjectsDir();
  if (!existsSync(projectsDir)) return [];

  let entries;
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const projects = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.endsWith('.json')) continue;
    const fullPath = join(projectsDir, entry.name);
    const parsed = parseNativeProjectFile(fullPath);
    if (parsed) {
      projects.push(parsed);
    }
  }

  projects.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return projects;
}
