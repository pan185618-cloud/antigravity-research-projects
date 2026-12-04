import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { getDefaultResearchRoots } from './research-roots.mjs';

export const VALID_STAGES = Object.freeze([
  'ideation',
  'analysis',
  'writing',
  'revision',
  'archived',
]);

export const STAGE_LABELS = Object.freeze({
  ideation: '构思立项',
  analysis: '数据分析',
  writing: '文稿撰写',
  revision: '投稿返修',
  archived: '已归档',
});

export const DEFAULT_STAGE = 'analysis';

function toStoreOptions(dataDirOrOptions) {
  if (typeof dataDirOrOptions === 'string' && dataDirOrOptions.trim()) {
    return { dataDir: dataDirOrOptions.trim() };
  }
  if (dataDirOrOptions && typeof dataDirOrOptions === 'object') {
    return dataDirOrOptions;
  }
  return {};
}

export function resolveDataDir(options = {}) {
  if (options.dataDir && String(options.dataDir).trim()) {
    return resolve(String(options.dataDir).trim());
  }
  if (process.env.RESEARCH_PROJECTS_DATA_DIR && process.env.RESEARCH_PROJECTS_DATA_DIR.trim()) {
    return resolve(process.env.RESEARCH_PROJECTS_DATA_DIR.trim());
  }
  return join(
    homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'antigravity-research-projects'
  );
}

export function getStorePath(options = {}) {
  return join(resolveDataDir(options), 'projects-store.json');
}

export function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best effort
  }
  renameSync(tmpPath, filePath);
}

function emptyStore() {
  return {
    version: 1,
    researchRoots: null,
    preferredModel: '',
    nativeMeta: {},
    customProjects: {},
  };
}

export function normalizeStage(stage, fallback = DEFAULT_STAGE) {
  if (typeof stage === 'string' && VALID_STAGES.includes(stage)) {
    return stage;
  }
  return fallback;
}

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const tag of tags) {
    const clean = String(tag ?? '').trim().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
}

function normalizeFolderPath(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    throw new Error('Folder path is required.');
  }
  const trimmed = folderPath.trim();
  if (trimmed.includes('\0')) {
    throw new Error('Folder path contains invalid characters.');
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`Folder path must be an absolute path: ${trimmed}`);
  }
  return resolve(trimmed);
}

function normalizeFolderList(folders) {
  if (!Array.isArray(folders)) return [];
  const seen = new Set();
  const out = [];
  for (const item of folders) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    if (!isAbsolute(rawPath.trim())) continue;
    const normalized = resolve(rawPath.trim());
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function canonicalPath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const abs = resolve(p.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrSubPath(candidatePath, rootPath) {
  const c = canonicalPath(candidatePath);
  const r = canonicalPath(rootPath);
  if (!c || !r) return false;
  if (c === r) return true;
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return c.startsWith(prefix);
}

function buildFolderObject(folderPath, source) {
  let exists = false;
  let isGit = false;
  try {
    exists = existsSync(folderPath) && statSync(folderPath).isDirectory();
    if (exists) {
      isGit = existsSync(join(folderPath, '.git'));
    }
  } catch {
    exists = false;
  }
  return {
    path: folderPath,
    uri: null,
    name: basename(folderPath) || folderPath,
    isGit,
    defaultBranch: null,
    exists,
    source,
  };
}

function normalizeResearchRootsArray(roots) {
  if (!Array.isArray(roots)) return [];
  const seenCanon = new Set();
  const out = [];
  for (const r of roots) {
    if (typeof r !== 'string' || !r.trim()) continue;
    if (!isAbsolute(r.trim())) continue;
    const abs = resolve(r.trim());
    const canon = canonicalPath(abs);
    if (seenCanon.has(canon)) continue;
    seenCanon.add(canon);
    out.push(abs);
  }
  return out;
}

export function readProjectStore(options = {}) {
  const storePath = getStorePath(options);
  if (!existsSync(storePath)) {
    return emptyStore();
  }
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
    const researchRoots =
      parsed && Array.isArray(parsed.researchRoots)
        ? normalizeResearchRootsArray(parsed.researchRoots)
        : null;
    const preferredModel =
      parsed && typeof parsed.preferredModel === 'string'
        ? parsed.preferredModel.trim().slice(0, 100)
        : '';
    return {
      version: 1,
      researchRoots,
      preferredModel,
      nativeMeta:
        parsed && typeof parsed.nativeMeta === 'object' && parsed.nativeMeta !== null
          ? parsed.nativeMeta
          : {},
      customProjects:
        parsed && typeof parsed.customProjects === 'object' && parsed.customProjects !== null
          ? parsed.customProjects
          : {},
    };
  } catch {
    return emptyStore();
  }
}

export function writeProjectStore(store, options = {}) {
  const storePath = getStorePath(options);
  const researchRoots = Array.isArray(store?.researchRoots)
    ? normalizeResearchRootsArray(store.researchRoots)
    : null;
  const preferredModel =
    typeof store?.preferredModel === 'string'
      ? store.preferredModel.trim().slice(0, 100)
      : '';
  const safeStore = {
    version: 1,
    researchRoots,
    preferredModel,
    nativeMeta: store?.nativeMeta || {},
    customProjects: store?.customProjects || {},
  };
  atomicWriteJson(storePath, safeStore);
  return safeStore;
}

export function getPreferredModel(storeData) {
  if (storeData && typeof storeData.preferredModel === 'string') {
    return storeData.preferredModel.trim().slice(0, 100);
  }
  return '';
}

export function setPreferredModel(dataDir, modelId) {
  const opts = toStoreOptions(dataDir);
  const normalized = String(modelId ?? '').trim().slice(0, 100);
  const store = readProjectStore(opts);
  store.preferredModel = normalized;
  writeProjectStore(store, opts);
  return normalized;
}

export function getEffectiveResearchRoots(storeData) {
  if (storeData && Array.isArray(storeData.researchRoots)) {
    return normalizeResearchRootsArray(storeData.researchRoots);
  }
  return getDefaultResearchRoots();
}

export function addResearchRoot(dataDir, rootPath) {
  const opts = toStoreOptions(dataDir);
  const normalized = normalizeFolderPath(rootPath);
  let isDir = false;
  try {
    isDir = existsSync(normalized) && statSync(normalized).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error(`科研课题根目录不存在或不是文件夹：${normalized}`);
  }

  const store = readProjectStore(opts);
  const current = getEffectiveResearchRoots(store);
  const targetCanon = canonicalPath(normalized);
  const alreadyExists = current.some((r) => canonicalPath(r) === targetCanon);
  const next = alreadyExists ? current : [...current, normalized];

  store.researchRoots = next;
  writeProjectStore(store, opts);
  return {
    rootPath: normalized,
    researchRoots: getEffectiveResearchRoots(store),
  };
}

export function removeResearchRoot(dataDir, rootPath) {
  const opts = toStoreOptions(dataDir);
  const normalized = normalizeFolderPath(rootPath);
  const targetCanon = canonicalPath(normalized);

  const store = readProjectStore(opts);
  const current = getEffectiveResearchRoots(store);
  const next = current.filter((r) => r !== normalized && canonicalPath(r) !== targetCanon);
  if (next.length === current.length) {
    throw new Error(`未在科研课题根目录列表中找到：${normalized}`);
  }

  store.researchRoots = next;
  writeProjectStore(store, opts);
  return {
    rootPath: normalized,
    researchRoots: getEffectiveResearchRoots(store),
  };
}

export function resetResearchRoots(dataDir) {
  const opts = toStoreOptions(dataDir);
  const store = readProjectStore(opts);
  store.researchRoots = null;
  writeProjectStore(store, opts);
  return {
    researchRoots: getEffectiveResearchRoots(store),
  };
}

export function mergeProjects(nativeProjects = [], store = emptyStore(), options = {}) {
  const nativeMeta = store?.nativeMeta || {};
  const customProjects = store?.customProjects || {};
  const researchDirProjects = Array.isArray(options?.researchDirProjects)
    ? options.researchDirProjects
    : [];
  const merged = [];

  // Index custom projects by exact canonical folder path to avoid duplicates when
  // a custom project was created inside a research root (e.g. createDirInRoot: true).
  const customByExactFolder = new Map();
  for (const custom of Object.values(customProjects)) {
    if (!custom || typeof custom !== 'object' || !custom.id) continue;
    for (const p of normalizeFolderList(custom.folders)) {
      const canon = canonicalPath(p);
      if (canon && !customByExactFolder.has(canon)) {
        customByExactFolder.set(canon, custom);
      }
    }
  }

  const absorbedByNativeId = new Map();
  const customEnrichment = new Map();

  for (const rp of researchDirProjects) {
    if (!rp || !rp.id || !rp.folderPath) continue;
    const rpCanon = canonicalPath(rp.folderPath);
    const claimingCustom = customByExactFolder.get(rpCanon) || null;
    const claimingId = claimingCustom ? claimingCustom.id : rp.id;

    const matchedNatives = [];
    let matchedGit = false;
    let matchedDefaultBranch = null;

    for (const native of nativeProjects) {
      if (!native || native.isSystemProject) continue;
      const validFolders = (native.folders || []).filter(
        (f) => f && f.path && f.exists !== false && isSameOrSubPath(f.path, rpCanon)
      );
      if (validFolders.length === 0) continue;

      let bestDist = Number.POSITIVE_INFINITY;
      for (const vf of validFolders) {
        const vfCanon = canonicalPath(vf.path);
        const dist = vfCanon === rpCanon ? 0 : Math.max(1, vfCanon.length - rpCanon.length);
        if (dist < bestDist) {
          bestDist = dist;
        }
        if (vfCanon === rpCanon && vf.isGit) {
          matchedGit = true;
          if (!matchedDefaultBranch && vf.defaultBranch) {
            matchedDefaultBranch = vf.defaultBranch;
          }
        }
      }

      matchedNatives.push({ id: native.id, dist: bestDist });
      if (!absorbedByNativeId.has(native.id)) {
        absorbedByNativeId.set(native.id, claimingId);
      }
    }

    matchedNatives.sort((a, b) => a.dist - b.dist);
    const linkedNativeProjectIds = matchedNatives.map((m) => m.id);
    const primaryNativeProjectId = linkedNativeProjectIds[0] || null;

    if (claimingCustom) {
      customEnrichment.set(claimingCustom.id, {
        linkedNativeProjectIds,
        primaryNativeProjectId,
        dirMtimeMs: typeof rp.dirMtimeMs === 'number' ? rp.dirMtimeMs : null,
        isGit: Boolean(rp.isGit || matchedGit),
        defaultBranch: matchedDefaultBranch,
      });
      continue;
    }

    const meta = nativeMeta[rp.id] || {};
    const customName =
      typeof meta.customName === 'string' && meta.customName.trim()
        ? meta.customName.trim()
        : null;
    const stage = normalizeStage(meta.stage, DEFAULT_STAGE);
    const archived = typeof meta.archived === 'boolean' ? meta.archived : stage === 'archived';
    const extraPaths = normalizeFolderList(meta.extraFolders);

    const primaryFolderObj = {
      path: rp.folderPath,
      uri: null,
      name: rp.name,
      isGit: Boolean(rp.isGit || matchedGit),
      defaultBranch: matchedDefaultBranch || null,
      exists: rp.exists !== false,
      source: 'research_dir',
    };

    const seenPaths = new Set([rpCanon]);
    const extraFolders = [];
    for (const p of extraPaths) {
      const pCanon = canonicalPath(p);
      if (seenPaths.has(pCanon)) continue;
      seenPaths.add(pCanon);
      extraFolders.push(buildFolderObject(p, 'extra'));
    }

    const folders = [primaryFolderObj, ...extraFolders];
    const primaryFolder =
      folders.find((f) => f.exists)?.path || (folders.length > 0 ? folders[0].path : null);

    merged.push({
      id: rp.id,
      name: customName || rp.name,
      nativeName: rp.name,
      customName,
      source: 'research_dir',
      scope: 'research',
      rootPath: rp.rootPath || null,
      isAuxiliaryDir: Boolean(rp.isAuxiliaryDir),
      dirMtimeMs: typeof rp.dirMtimeMs === 'number' ? rp.dirMtimeMs : null,
      linkedNativeProjectIds,
      primaryNativeProjectId,
      absorbedByResearchId: null,
      isWorkspaceOnly: false,
      isSystemProject: false,
      pinned: Boolean(meta.pinned),
      archived,
      stage,
      description: typeof meta.description === 'string' ? meta.description : '',
      tags: normalizeTags(meta.tags),
      folders,
      nativeFolders: [primaryFolderObj],
      extraFolders,
      primaryFolder,
      createdAt: null,
      updatedAt: meta.updatedAt || null,
    });
  }

  for (const native of nativeProjects) {
    const meta = nativeMeta[native.id] || {};
    const customName =
      typeof meta.customName === 'string' && meta.customName.trim()
        ? meta.customName.trim()
        : null;
    const stage = normalizeStage(meta.stage, DEFAULT_STAGE);
    const archived = typeof meta.archived === 'boolean' ? meta.archived : stage === 'archived';
    const extraPaths = normalizeFolderList(meta.extraFolders);

    const nativeFolders = Array.isArray(native.folders) ? native.folders : [];
    const seenPaths = new Set(nativeFolders.map((f) => f.path));
    const extraFolders = [];
    for (const p of extraPaths) {
      if (seenPaths.has(p)) continue;
      seenPaths.add(p);
      extraFolders.push(buildFolderObject(p, 'extra'));
    }

    const folders = [...nativeFolders, ...extraFolders];
    const primaryFolder =
      folders.find((f) => f.exists)?.path || (folders.length > 0 ? folders[0].path : null);
    const isSystem = Boolean(native.isSystemProject);
    const absorbedByResearchId = !isSystem ? absorbedByNativeId.get(native.id) || null : null;
    const scope = isSystem ? 'system' : absorbedByResearchId ? 'absorbed' : 'native_other';

    merged.push({
      id: native.id,
      name: customName || native.name,
      nativeName: native.name,
      customName,
      source: 'native',
      scope,
      isAuxiliaryDir: false,
      dirMtimeMs: null,
      linkedNativeProjectIds: [],
      primaryNativeProjectId: null,
      absorbedByResearchId,
      isWorkspaceOnly: Boolean(native.isWorkspaceOnly),
      isSystemProject: isSystem,
      pinned: Boolean(meta.pinned),
      archived,
      stage,
      description: typeof meta.description === 'string' ? meta.description : '',
      tags: normalizeTags(meta.tags),
      folders,
      nativeFolders,
      extraFolders,
      primaryFolder,
      createdAt: null,
      updatedAt: meta.updatedAt || null,
    });
  }

  for (const custom of Object.values(customProjects)) {
    if (!custom || typeof custom !== 'object' || !custom.id) continue;
    const enrichment = customEnrichment.get(custom.id) || null;
    const folderPaths = normalizeFolderList(custom.folders);
    const folders = folderPaths.map((p, idx) => {
      const f = buildFolderObject(p, 'custom');
      if (idx === 0 && enrichment) {
        f.isGit = Boolean(f.isGit || enrichment.isGit);
        if (enrichment.defaultBranch) f.defaultBranch = enrichment.defaultBranch;
      }
      return f;
    });
    const stage = normalizeStage(custom.stage, DEFAULT_STAGE);
    const archived = typeof custom.archived === 'boolean' ? custom.archived : stage === 'archived';
    const primaryFolder =
      folders.find((f) => f.exists)?.path || (folders.length > 0 ? folders[0].path : null);

    merged.push({
      id: custom.id,
      name: String(custom.name || custom.id),
      nativeName: null,
      customName: null,
      source: 'custom',
      scope: 'research',
      isAuxiliaryDir: false,
      dirMtimeMs: enrichment?.dirMtimeMs ?? null,
      linkedNativeProjectIds: enrichment?.linkedNativeProjectIds || [],
      primaryNativeProjectId: enrichment?.primaryNativeProjectId || null,
      absorbedByResearchId: null,
      isWorkspaceOnly: false,
      isSystemProject: false,
      pinned: Boolean(custom.pinned),
      archived,
      stage,
      description: typeof custom.description === 'string' ? custom.description : '',
      tags: normalizeTags(custom.tags),
      folders,
      nativeFolders: [],
      extraFolders: folders,
      primaryFolder,
      createdAt: custom.createdAt || null,
      updatedAt: custom.updatedAt || custom.createdAt || null,
    });
  }

  return merged;
}

function assertSafeDirName(name) {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name.includes('\0') ||
    name === '.' ||
    name.startsWith('.')
  ) {
    throw new Error('项目名称包含非法路径字符（禁止包含 /、\\、.. 或以 . 开头）。');
  }
  return name.trim();
}

export function createCustomProject(input, options = {}) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name) {
    throw new Error('Project name is required.');
  }
  const stage = normalizeStage(input?.stage, DEFAULT_STAGE);
  const archived =
    typeof input?.archived === 'boolean' ? input.archived : stage === 'archived';
  const folders = [];
  if (Array.isArray(input?.folders)) {
    for (const f of input.folders) {
      if (typeof f === 'string' && f.trim()) {
        const norm = normalizeFolderPath(f);
        if (!folders.includes(norm)) folders.push(norm);
      }
    }
  }

  const store = readProjectStore(options);

  if (input?.createDirInRoot === true && folders.length === 0) {
    const safeName = assertSafeDirName(name).slice(0, 200);
    const roots = getEffectiveResearchRoots(store);
    const firstRoot = roots.find((r) => {
      try {
        return existsSync(r) && statSync(r).isDirectory();
      } catch {
        return false;
      }
    });
    if (firstRoot) {
      const targetDir = resolve(join(firstRoot, safeName));
      const rootResolved = resolve(firstRoot);
      const prefix = rootResolved.endsWith(sep) ? rootResolved : `${rootResolved}${sep}`;
      if (!targetDir.startsWith(prefix)) {
        throw new Error('目标目录越界，禁止在科研根目录外创建文件夹。');
      }
      mkdirSync(targetDir, { recursive: true });
      let finalDir = targetDir;
      try {
        finalDir = realpathSync(targetDir);
      } catch {
        finalDir = targetDir;
      }
      if (!folders.includes(finalDir)) {
        folders.push(finalDir);
      }
    }
  }

  const now = new Date().toISOString();
  const id = `custom-${randomUUID()}`;

  const record = {
    id,
    name: name.slice(0, 200),
    pinned: Boolean(input?.pinned),
    archived,
    stage,
    description: typeof input?.description === 'string' ? input.description.slice(0, 2000) : '',
    tags: normalizeTags(input?.tags),
    folders,
    createdAt: now,
    updatedAt: now,
  };

  store.customProjects[id] = record;
  writeProjectStore(store, options);

  return mergeProjects([], { nativeMeta: {}, customProjects: { [id]: record } })[0];
}

export function updateProjectMeta(projectId, patch = {}, options = {}) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('projectId is required.');
  }
  const id = projectId.trim();
  const store = readProjectStore(options);
  const now = new Date().toISOString();

  if (store.customProjects[id]) {
    const current = { ...store.customProjects[id] };
    const nextName =
      typeof patch.name === 'string'
        ? patch.name.trim()
        : typeof patch.customName === 'string'
          ? patch.customName.trim()
          : undefined;
    if (nextName !== undefined && nextName.length > 0) {
      current.name = nextName.slice(0, 200);
    }
    if (typeof patch.pinned === 'boolean') current.pinned = patch.pinned;
    if (typeof patch.description === 'string') {
      current.description = patch.description.slice(0, 2000);
    }
    if (Array.isArray(patch.tags)) current.tags = normalizeTags(patch.tags);
    if (patch.stage !== undefined) {
      if (!VALID_STAGES.includes(patch.stage)) {
        throw new Error(`Invalid stage: ${patch.stage}`);
      }
      current.stage = patch.stage;
      if (typeof patch.archived !== 'boolean') {
        current.archived = patch.stage === 'archived';
      }
    }
    if (typeof patch.archived === 'boolean') {
      current.archived = patch.archived;
      if (patch.archived && patch.stage === undefined) {
        current.stage = 'archived';
      } else if (!patch.archived && patch.stage === undefined && current.stage === 'archived') {
        current.stage = DEFAULT_STAGE;
      }
    }
    if (Array.isArray(patch.folders)) {
      const nextFolders = [];
      for (const f of patch.folders) {
        if (typeof f === 'string' && f.trim()) {
          const norm = normalizeFolderPath(f);
          if (!nextFolders.includes(norm)) nextFolders.push(norm);
        }
      }
      current.folders = nextFolders;
    }
    current.updatedAt = now;
    store.customProjects[id] = current;
    writeProjectStore(store, options);
    return { kind: 'custom', record: current };
  }

  const current = {
    pinned: false,
    archived: false,
    stage: DEFAULT_STAGE,
    description: '',
    tags: [],
    extraFolders: [],
    customName: null,
    ...(store.nativeMeta[id] || {}),
  };

  if (typeof patch.pinned === 'boolean') current.pinned = patch.pinned;
  if (typeof patch.description === 'string') {
    current.description = patch.description.slice(0, 2000);
  }
  if (Array.isArray(patch.tags)) current.tags = normalizeTags(patch.tags);
  if (patch.customName !== undefined || patch.name !== undefined) {
    const rawName = patch.customName !== undefined ? patch.customName : patch.name;
    current.customName =
      typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 200) : null;
  }
  if (patch.stage !== undefined) {
    if (!VALID_STAGES.includes(patch.stage)) {
      throw new Error(`Invalid stage: ${patch.stage}`);
    }
    current.stage = patch.stage;
    if (typeof patch.archived !== 'boolean') {
      current.archived = patch.stage === 'archived';
    }
  }
  if (typeof patch.archived === 'boolean') {
    current.archived = patch.archived;
    if (patch.archived && patch.stage === undefined) {
      current.stage = 'archived';
    } else if (!patch.archived && patch.stage === undefined && current.stage === 'archived') {
      current.stage = DEFAULT_STAGE;
    }
  }
  current.updatedAt = now;
  store.nativeMeta[id] = current;
  writeProjectStore(store, options);
  return { kind: 'native', record: current };
}

export function deleteCustomProject(projectId, options = {}) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('projectId is required.');
  }
  const id = projectId.trim();
  const store = readProjectStore(options);
  if (!store.customProjects[id]) {
    throw new Error('只能删除自定义科研项目，原生 Antigravity 项目为只读不可删除。');
  }
  delete store.customProjects[id];
  writeProjectStore(store, options);
  return { deletedId: id };
}

export function addExtraFolder(projectId, folderPath, options = {}) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('projectId is required.');
  }
  const id = projectId.trim();
  const normalized = normalizeFolderPath(folderPath);
  const store = readProjectStore(options);
  const now = new Date().toISOString();

  if (store.customProjects[id]) {
    const current = { ...store.customProjects[id] };
    const list = normalizeFolderList(current.folders);
    if (!list.includes(normalized)) {
      list.push(normalized);
    }
    current.folders = list;
    current.updatedAt = now;
    store.customProjects[id] = current;
    writeProjectStore(store, options);
    return { kind: 'custom', folderPath: normalized, folders: list };
  }

  const current = {
    pinned: false,
    archived: false,
    stage: DEFAULT_STAGE,
    description: '',
    tags: [],
    extraFolders: [],
    customName: null,
    ...(store.nativeMeta[id] || {}),
  };
  const list = normalizeFolderList(current.extraFolders);
  if (!list.includes(normalized)) {
    list.push(normalized);
  }
  current.extraFolders = list;
  current.updatedAt = now;
  store.nativeMeta[id] = current;
  writeProjectStore(store, options);
  return { kind: 'native', folderPath: normalized, extraFolders: list };
}

export function removeExtraFolder(projectId, folderPath, options = {}) {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('projectId is required.');
  }
  const id = projectId.trim();
  const normalized = normalizeFolderPath(folderPath);
  const store = readProjectStore(options);
  const now = new Date().toISOString();

  if (store.customProjects[id]) {
    const current = { ...store.customProjects[id] };
    const list = normalizeFolderList(current.folders);
    const next = list.filter((p) => p !== normalized);
    if (next.length === list.length) {
      throw new Error(`未在项目中找到目录：${normalized}`);
    }
    current.folders = next;
    current.updatedAt = now;
    store.customProjects[id] = current;
    writeProjectStore(store, options);
    return { kind: 'custom', folderPath: normalized, folders: next };
  }

  const current = store.nativeMeta[id];
  const list = normalizeFolderList(current?.extraFolders);
  const next = list.filter((p) => p !== normalized);
  if (next.length === list.length) {
    throw new Error('原生项目绑定的目录为只读，仅支持移除通过工作台额外添加的参考目录。');
  }
  store.nativeMeta[id] = {
    ...current,
    extraFolders: next,
    updatedAt: now,
  };
  writeProjectStore(store, options);
  return { kind: 'native', folderPath: normalized, extraFolders: next };
}
