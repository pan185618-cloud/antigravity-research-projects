import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

function safeRealpath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return '';
  const abs = resolve(targetPath.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function detectGitFolderInfo(folderPath) {
  let current = safeRealpath(folderPath);
  if (!current) return { isGit: false, defaultBranch: null };

  for (let depth = 0; depth < 10; depth += 1) {
    const gitEntry = join(current, '.git');
    if (existsSync(gitEntry)) {
      let defaultBranch = 'main';
      try {
        const originHeadPath = join(gitEntry, 'refs', 'remotes', 'origin', 'HEAD');
        if (existsSync(originHeadPath)) {
          const headText = readFileSync(originHeadPath, 'utf8').trim();
          const m = headText.match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
          if (m && m[1] && m[1].trim()) {
            defaultBranch = m[1].trim();
          }
        }
      } catch {
        // Fallback to 'main'
      }
      return { isGit: true, defaultBranch };
    }
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }

  return { isGit: false, defaultBranch: null };
}

export function ensureNativeProjectForFolder({ name, folderPath, projectsDir } = {}) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    const err = new Error('folderPath is required.');
    err.code = 'EINVAL';
    throw err;
  }

  const resolvedInput = resolve(folderPath.trim());
  let realFolderPath;
  try {
    realFolderPath = realpathSync(resolvedInput);
    if (!statSync(realFolderPath).isDirectory()) {
      const err = new Error(`目标路径不是有效文件夹：${resolvedInput}`);
      err.code = 'EINVAL';
      throw err;
    }
  } catch (err) {
    if (err?.code === 'EINVAL') throw err;
    const notDirErr = new Error(`目标文件夹不存在或无法访问：${resolvedInput}`);
    notDirErr.code = 'ENOENT';
    throw notDirErr;
  }

  const targetDir = projectsDir || getDefaultProjectsDir();
  const existingProjects = loadNativeProjects({ projectsDir: targetDir });
  for (const existing of existingProjects) {
    if (!existing || existing.isSystemProject) continue;
    const matched = (existing.folders || []).some((f) => {
      if (!f || !f.path || f.exists === false) return false;
      return safeRealpath(f.path) === realFolderPath;
    });
    if (matched) {
      return {
        project: existing,
        created: false,
        filePath: null,
      };
    }
  }

  mkdirSync(targetDir, { recursive: true });
  const id = randomUUID();
  const cleanName = String(name || basename(realFolderPath) || id).trim().slice(0, 200) || id;
  const gitInfo = detectGitFolderInfo(realFolderPath);
  const folderUri = pathToFileURL(realFolderPath).href;
  const resource = gitInfo.isGit
    ? {
        gitFolder: {
          folderUri,
          defaultBranch: gitInfo.defaultBranch || 'main',
        },
      }
    : {
        folderUri,
      };

  const payload = {
    id,
    name: cleanName,
    projectResources: {
      resources: [resource],
    },
    permissionGrants: {
      v2Migrated: true,
    },
    settings: {},
    isWorkspaceOnly: false,
  };

  const filePath = join(targetDir, `${id}.json`);
  const tmpPath = join(
    targetDir,
    `.${id}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o644,
  });
  try {
    chmodSync(tmpPath, 0o644);
  } catch {
    // Best effort
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o644);
  } catch {
    // Best effort
  }

  const parsed = parseNativeProjectFile(filePath);
  return {
    project: parsed,
    created: true,
    filePath,
  };
}
