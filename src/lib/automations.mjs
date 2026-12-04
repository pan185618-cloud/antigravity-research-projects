import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export function getDefaultSidecarsDir(options = {}) {
  if (options.sidecarsDir) return resolve(options.sidecarsDir);
  return join(homedir(), '.gemini', 'config', 'sidecars');
}

export function getDefaultConfigJsonPath(options = {}) {
  if (options.configJsonPath) return resolve(options.configJsonPath);
  return join(homedir(), '.gemini', 'config', 'config.json');
}

function readSidecarConfigMap(configJsonPath) {
  const result = {};
  if (!existsSync(configJsonPath)) return result;
  try {
    const parsed = JSON.parse(readFileSync(configJsonPath, 'utf8'));
    const sidecars = parsed?.sidecars;
    if (!sidecars || typeof sidecars !== 'object') return result;

    for (const [key, val] of Object.entries(sidecars)) {
      if (!val || typeof val !== 'object') continue;
      // Strictly pick ONLY enabled and projectId — never expose any other config fields
      result[key] = {
        enabled: typeof val.enabled === 'boolean' ? val.enabled : null,
        projectId: typeof val.projectId === 'string' && val.projectId.trim() ? val.projectId.trim() : null,
      };
    }
  } catch {
    // Ignore malformed config
  }
  return result;
}

export function loadAutomations(options = {}) {
  const sidecarsDir = getDefaultSidecarsDir(options);
  const configJsonPath = getDefaultConfigJsonPath(options);
  const configMap = readSidecarConfigMap(configJsonPath);

  if (!existsSync(sidecarsDir)) return [];

  let entries;
  try {
    entries = readdirSync(sidecarsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const automations = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const manifestPath = join(sidecarsDir, id, 'sidecar.json');
    if (!existsSync(manifestPath)) continue;

    let raw;
    try {
      raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;

    const cfgEntry = configMap[id] || {};
    const builtin = typeof raw.builtin === 'string' ? raw.builtin : null;
    const isSchedule = builtin === 'schedule';
    const cron =
      isSchedule && Array.isArray(raw.args) && raw.args.length > 0
        ? String(raw.args[0] ?? '').trim() || null
        : null;
    const cwdRaw = raw.cwd || raw.working_dir || raw.workingDir || null;
    const cwd = typeof cwdRaw === 'string' && cwdRaw.trim() ? resolve(cwdRaw.trim()) : null;

    automations.push({
      id,
      displayName:
        typeof raw.display_name === 'string' && raw.display_name.trim()
          ? raw.display_name.trim()
          : typeof raw.name === 'string' && raw.name.trim()
            ? raw.name.trim()
            : id,
      description: typeof raw.description === 'string' ? raw.description.trim() : '',
      builtin,
      isSchedule,
      cron,
      cwd,
      enabled: cfgEntry.enabled !== undefined ? cfgEntry.enabled : null,
      projectId: cfgEntry.projectId || (typeof raw.projectId === 'string' ? raw.projectId.trim() : null),
    });
  }

  automations.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-Hans-CN'));
  return automations;
}

function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isFolderRelated(targetPath, projectFolderPath) {
  if (!targetPath || !projectFolderPath) return false;
  const t = canonicalPath(targetPath);
  const p = canonicalPath(projectFolderPath);
  if (t === p) return true;
  const prefix = p.endsWith(sep) ? p : `${p}${sep}`;
  return t.startsWith(prefix);
}

export function matchAutomationsForProject(project, automations = []) {
  if (!project || !Array.isArray(automations) || automations.length === 0) return [];
  const folderPaths = (project.folders || []).map((f) => f.path).filter(Boolean);
  const linkedIds = new Set(
    [project.id, ...(Array.isArray(project.linkedNativeProjectIds) ? project.linkedNativeProjectIds : [])]
      .filter(Boolean)
  );

  return automations.filter((item) => {
    if (item.projectId && linkedIds.has(item.projectId)) return true;
    if (item.cwd && folderPaths.some((fp) => isFolderRelated(item.cwd, fp))) return true;
    return false;
  });
}
