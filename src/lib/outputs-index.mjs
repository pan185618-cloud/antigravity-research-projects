import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { buildSidecarLinks, classifyDocCategory } from './conversations.mjs';
import { atomicWriteJson, resolveDataDir } from './project-store.mjs';

export const DEFAULT_MAX_GROUPED_OUTPUTS = 96;
const MAX_STORED_ENTRIES = 256;
const MAX_FULL_HASH_BYTES = 32 * 1024 * 1024;
const PARTIAL_HASH_WINDOW_BYTES = 1024 * 1024;
const HASH_CACHE_MAX = 2000;

const SOURCE_PRIORITY = Object.freeze({
  manual: 3,
  declared: 2,
  observed: 1,
});

const sha256Cache = new Map();

function toStoreOptions(dataDirOrOptions) {
  if (typeof dataDirOrOptions === 'string' && dataDirOrOptions.trim()) {
    return { dataDir: dataDirOrOptions.trim() };
  }
  if (dataDirOrOptions && typeof dataDirOrOptions === 'object') {
    return dataDirOrOptions;
  }
  return {};
}

export function sanitizeProjectId(projectId) {
  const safe = String(projectId || 'unknown')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return safe || 'unknown';
}

export function getOutputsIndexPath(dataDir, projectId) {
  const resolvedDir = resolveDataDir(toStoreOptions(dataDir));
  return join(resolvedDir, 'projects', sanitizeProjectId(projectId), 'outputs-index.json');
}

function canonicalizePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const abs = resolve(rawPath.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function normalizeRelPath(relPath, fallbackName = '') {
  const raw = String(relPath || fallbackName || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
  return raw || basename(fallbackName || '') || '';
}

function normalizeSource(source, fallback = 'observed') {
  if (source === 'manual' || source === 'declared' || source === 'observed') {
    return source;
  }
  return fallback;
}

function sourceRank(source) {
  return SOURCE_PRIORITY[normalizeSource(source)] || 1;
}

function makeOutputEntryId(projectId, canonicalPath, sha256 = '') {
  const key = `${projectId}|${canonicalPath}|${sha256 || 'nohash'}`;
  return createHash('sha1').update(key).digest('hex').slice(0, 16);
}

export function computeFileSha256(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  let realPath;
  let st;
  try {
    realPath = realpathSync(resolve(filePath.trim()));
    st = statSync(realPath);
    if (!st.isFile()) return '';
  } catch {
    return '';
  }

  const cacheKey = `${realPath}|${st.size}|${st.mtimeMs}`;
  const cached = sha256Cache.get(cacheKey);
  if (cached) return cached;

  let fd;
  try {
    const hash = createHash('sha256');
    if (st.size === 0) {
      const digest = hash.digest('hex');
      rememberHash(cacheKey, digest);
      return digest;
    }

    fd = openSync(realPath, 'r');
    if (st.size <= MAX_FULL_HASH_BYTES) {
      const buf = Buffer.allocUnsafe(Math.min(st.size, 64 * 1024));
      let pos = 0;
      while (pos < st.size) {
        const bytesRead = readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (bytesRead <= 0) break;
        hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    } else {
      const headBuf = Buffer.allocUnsafe(PARTIAL_HASH_WINDOW_BYTES);
      const headRead = readSync(fd, headBuf, 0, PARTIAL_HASH_WINDOW_BYTES, 0);
      hash.update(headBuf.subarray(0, headRead));
      const tailOffset = Math.max(0, st.size - PARTIAL_HASH_WINDOW_BYTES);
      const tailBuf = Buffer.allocUnsafe(PARTIAL_HASH_WINDOW_BYTES);
      const tailRead = readSync(fd, tailBuf, 0, PARTIAL_HASH_WINDOW_BYTES, tailOffset);
      hash.update(tailBuf.subarray(0, tailRead));
      hash.update(`|size:${st.size}`);
    }

    const digest = hash.digest('hex');
    rememberHash(cacheKey, digest);
    return digest;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function rememberHash(cacheKey, digest) {
  if (sha256Cache.size >= HASH_CACHE_MAX) {
    const firstKey = sha256Cache.keys().next().value;
    if (firstKey !== undefined) sha256Cache.delete(firstKey);
  }
  sha256Cache.set(cacheKey, digest);
}

function normalizeEntry(raw, projectId, nowIso = new Date().toISOString()) {
  if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || !raw.path.trim()) {
    return null;
  }
  const canonPath = canonicalizePath(raw.path);
  const name =
    typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : basename(canonPath);
  const ext = (
    typeof raw.ext === 'string' && raw.ext.trim() ? raw.ext.trim() : extname(name)
  ).toLowerCase();
  const relPath = normalizeRelPath(raw.relPath || raw.relativePath || name, name);
  const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
  const size = typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0 ? raw.size : 0;
  const mtimeMs =
    typeof raw.mtimeMs === 'number' && Number.isFinite(raw.mtimeMs) && raw.mtimeMs >= 0
      ? raw.mtimeMs
      : 0;
  const pid = String(raw.projectId || projectId || '').trim();
  const deliveryState = raw.deliveryState === 'missing' ? 'missing' : 'verified';
  const source = normalizeSource(raw.source, 'observed');
  const hidden = Boolean(raw.hidden);
  const conversationId =
    typeof raw.conversationId === 'string' && raw.conversationId.trim()
      ? raw.conversationId.trim()
      : typeof raw.provenance?.conversationId === 'string' && raw.provenance.conversationId.trim()
        ? raw.provenance.conversationId.trim()
        : null;
  const conversationTitle =
    typeof raw.conversationTitle === 'string' && raw.conversationTitle.trim()
      ? raw.conversationTitle.trim().slice(0, 160)
      : typeof raw.provenance?.conversationTitle === 'string' &&
          raw.provenance.conversationTitle.trim()
        ? raw.provenance.conversationTitle.trim().slice(0, 160)
        : null;
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : null;
  const createdAt =
    typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim() : nowIso;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : nowIso;
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : makeOutputEntryId(pid, canonPath, sha256);

  return {
    id,
    projectId: pid,
    conversationId,
    conversationTitle,
    path: canonPath,
    relPath,
    sha256,
    size,
    mtimeMs,
    ext,
    category:
      typeof raw.category === 'string' && raw.category.trim()
        ? raw.category.trim()
        : classifyDocCategory(ext),
    name,
    title,
    deliveryState,
    source,
    hidden,
    createdAt,
    updatedAt,
  };
}

function emptyIndex(projectId) {
  return {
    version: 1,
    projectId: String(projectId || '').trim(),
    updatedAt: null,
    entries: [],
  };
}

export function readOutputsIndex(dataDir, projectId) {
  const pid = String(projectId || '').trim();
  if (!pid) return emptyIndex('');
  const indexPath = getOutputsIndexPath(dataDir, pid);
  if (!existsSync(indexPath)) {
    return emptyIndex(pid);
  }
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
    const rawEntries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const nowIso = new Date().toISOString();
    const entries = [];
    for (const item of rawEntries) {
      const normalized = normalizeEntry(item, pid, nowIso);
      if (normalized) entries.push(normalized);
    }
    return {
      version: 1,
      projectId: pid,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      entries,
    };
  } catch {
    return emptyIndex(pid);
  }
}

function writeOutputsIndex(dataDir, projectId, index) {
  const pid = String(projectId || '').trim();
  const indexPath = getOutputsIndexPath(dataDir, pid);
  const nowIso = new Date().toISOString();
  const payload = {
    version: 1,
    projectId: pid,
    updatedAt: nowIso,
    entries: Array.isArray(index?.entries) ? index.entries : [],
  };
  atomicWriteJson(indexPath, payload);
  return payload;
}

function inspectFileForEntry(rawFileObj) {
  const obj = typeof rawFileObj === 'string' ? { path: rawFileObj } : rawFileObj || {};
  if (typeof obj.path !== 'string' || !obj.path.trim()) {
    throw new Error('文件路径不能为空。');
  }
  const canonPath = canonicalizePath(obj.path);
  let exists = false;
  let size = typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : 0;
  let mtimeMs = typeof obj.mtimeMs === 'number' && Number.isFinite(obj.mtimeMs) ? obj.mtimeMs : 0;
  try {
    const st = statSync(canonPath);
    if (st.isFile()) {
      exists = true;
      size = st.size;
      mtimeMs = st.mtimeMs;
    }
  } catch {
    exists = false;
  }

  let sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
  if (exists && !sha256) {
    sha256 = computeFileSha256(canonPath);
  }

  const name =
    typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : basename(canonPath);
  const ext = (
    typeof obj.ext === 'string' && obj.ext.trim() ? obj.ext.trim() : extname(name)
  ).toLowerCase();
  const relPath = normalizeRelPath(obj.relPath || obj.relativePath || name, name);

  return {
    ...obj,
    path: canonPath,
    name,
    ext,
    category:
      typeof obj.category === 'string' && obj.category.trim()
        ? obj.category.trim()
        : classifyDocCategory(ext),
    relPath,
    size,
    mtimeMs,
    sha256,
    deliveryState: exists ? 'verified' : 'missing',
  };
}

export function markOutputManual(dataDir, projectId, fileObj, options = {}) {
  const pid = String(projectId || '').trim();
  if (!pid) {
    throw new Error('projectId is required.');
  }
  const inspected = inspectFileForEntry(fileObj);
  const nowIso = new Date().toISOString();
  const index = readOutputsIndex(dataDir, pid);
  const nextEntries = [...index.entries];

  const customTitle =
    typeof options?.title === 'string' && options.title.trim()
      ? options.title.trim().slice(0, 200)
      : undefined;

  // Un-hide any prior records for this exact path
  let matchedIdx = -1;
  let existingTitle = null;
  let existingCreatedAt = null;
  let existingConvId = null;
  let existingConvTitle = null;

  for (let i = 0; i < nextEntries.length; i += 1) {
    const e = nextEntries[i];
    if (e.path !== inspected.path) continue;
    if (e.hidden) {
      nextEntries[i] = { ...e, hidden: false, updatedAt: nowIso };
    }
    if (!existingTitle && e.title) existingTitle = e.title;
    if (!existingCreatedAt && e.createdAt) existingCreatedAt = e.createdAt;
    if (!existingConvId && e.conversationId) existingConvId = e.conversationId;
    if (!existingConvTitle && e.conversationTitle) existingConvTitle = e.conversationTitle;

    if (!inspected.sha256 || !e.sha256 || e.sha256 === inspected.sha256) {
      matchedIdx = i;
    } else if (e.source === 'manual') {
      // Preserve older sha256 snapshot as historical observed version
      nextEntries[i] = { ...e, source: 'observed', hidden: false };
    }
  }

  const nextRecord = normalizeEntry(
    {
      ...inspected,
      id: makeOutputEntryId(pid, inspected.path, inspected.sha256),
      projectId: pid,
      conversationId: inspected.conversationId || existingConvId || null,
      conversationTitle: inspected.conversationTitle || existingConvTitle || null,
      title: customTitle !== undefined ? customTitle : existingTitle,
      source: 'manual',
      hidden: false,
      createdAt: existingCreatedAt || nowIso,
      updatedAt: nowIso,
    },
    pid,
    nowIso
  );

  if (matchedIdx >= 0) {
    nextEntries[matchedIdx] = nextRecord;
  } else {
    nextEntries.push(nextRecord);
  }

  const saved = writeOutputsIndex(dataDir, pid, {
    ...index,
    entries: trimStoredEntries(nextEntries),
  });
  return {
    entry: nextRecord,
    index: saved,
  };
}

export function unmarkOutput(dataDir, projectId, filePath) {
  const pid = String(projectId || '').trim();
  if (!pid) {
    throw new Error('projectId is required.');
  }
  const rawPath = typeof filePath === 'string' ? filePath : filePath?.path;
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('filePath is required.');
  }
  const canonPath = canonicalizePath(rawPath);
  const resolvedRaw = resolve(rawPath.trim());
  const nowIso = new Date().toISOString();
  const index = readOutputsIndex(dataDir, pid);
  const nextEntries = [...index.entries];

  let matchedEntry = null;
  let matchedAny = false;

  for (let i = 0; i < nextEntries.length; i += 1) {
    const e = nextEntries[i];
    if (e.path === canonPath || e.path === resolvedRaw || e.id === rawPath.trim()) {
      matchedAny = true;
      const updated = {
        ...e,
        source: e.source === 'manual' ? 'observed' : e.source,
        hidden: true,
        updatedAt: nowIso,
      };
      nextEntries[i] = updated;
      matchedEntry = updated;
    }
  }

  if (!matchedAny) {
    const inspected = inspectFileForEntry(canonPath);
    const tombstone = normalizeEntry(
      {
        ...inspected,
        id: makeOutputEntryId(pid, inspected.path, inspected.sha256),
        projectId: pid,
        source: 'observed',
        hidden: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      pid,
      nowIso
    );
    nextEntries.push(tombstone);
    matchedEntry = tombstone;
  }

  const saved = writeOutputsIndex(dataDir, pid, {
    ...index,
    entries: trimStoredEntries(nextEntries),
  });

  return {
    hidden: true,
    removed: false,
    entry: matchedEntry,
    index: saved,
  };
}

function trimStoredEntries(entries) {
  if (!Array.isArray(entries) || entries.length <= MAX_STORED_ENTRIES) {
    return Array.isArray(entries) ? entries : [];
  }
  const protectedEntries = [];
  const regularEntries = [];
  for (const e of entries) {
    if (e.source === 'manual' || e.hidden) {
      protectedEntries.push(e);
    } else {
      regularEntries.push(e);
    }
  }
  regularEntries.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  const budget = Math.max(0, MAX_STORED_ENTRIES - protectedEntries.length);
  return [...protectedEntries, ...regularEntries.slice(0, budget)];
}

export function syncObservedOutputs(dataDir, projectId, items = []) {
  const pid = String(projectId || '').trim();
  if (!pid) return emptyIndex('');

  const nowIso = new Date().toISOString();
  const index = readOutputsIndex(dataDir, pid);
  const nextEntries = index.entries.map((e) => ({ ...e }));
  const seenPaths = new Set();

  for (const rawItem of Array.isArray(items) ? items : []) {
    if (!rawItem || typeof rawItem.path !== 'string' || !rawItem.path.trim()) continue;
    const canonPath = canonicalizePath(rawItem.path);
    seenPaths.add(canonPath);

    let exists = rawItem.deliveryState !== 'missing';
    let size = typeof rawItem.size === 'number' ? rawItem.size : 0;
    let mtimeMs = typeof rawItem.mtimeMs === 'number' ? rawItem.mtimeMs : 0;

    try {
      const st = statSync(canonPath);
      if (st.isFile()) {
        exists = true;
        size = st.size;
        mtimeMs = st.mtimeMs;
      } else {
        exists = false;
      }
    } catch {
      exists = false;
    }

    // Reuse persisted sha256 if path + size + mtimeMs match
    let sha256 = typeof rawItem.sha256 === 'string' ? rawItem.sha256.trim().toLowerCase() : '';
    const samePathIndices = [];
    for (let i = 0; i < nextEntries.length; i += 1) {
      if (nextEntries[i].path === canonPath) {
        samePathIndices.push(i);
      }
    }

    if (!sha256 && exists) {
      const reusable = samePathIndices
        .map((idx) => nextEntries[idx])
        .find((e) => e.sha256 && e.size === size && e.mtimeMs === mtimeMs);
      sha256 = reusable ? reusable.sha256 : computeFileSha256(canonPath);
    }

    const incomingSource = normalizeSource(rawItem.source, 'observed');
    const incomingConvId =
      typeof rawItem.conversationId === 'string' && rawItem.conversationId.trim()
        ? rawItem.conversationId.trim()
        : typeof rawItem.provenance?.conversationId === 'string' &&
            rawItem.provenance.conversationId.trim()
          ? rawItem.provenance.conversationId.trim()
          : null;
    const incomingConvTitle =
      typeof rawItem.conversationTitle === 'string' && rawItem.conversationTitle.trim()
        ? rawItem.conversationTitle.trim().slice(0, 160)
        : typeof rawItem.provenance?.conversationTitle === 'string' &&
            rawItem.provenance.conversationTitle.trim()
          ? rawItem.provenance.conversationTitle.trim().slice(0, 160)
          : null;

    if (samePathIndices.length === 0) {
      const created = normalizeEntry(
        {
          ...rawItem,
          id: makeOutputEntryId(pid, canonPath, sha256),
          projectId: pid,
          path: canonPath,
          size,
          mtimeMs,
          sha256,
          conversationId: incomingConvId,
          conversationTitle: incomingConvTitle,
          deliveryState: exists ? 'verified' : 'missing',
          source: incomingSource,
          hidden: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        pid,
        nowIso
      );
      if (created) nextEntries.push(created);
      continue;
    }

    // Check if an entry with same path & same sha256 (or empty sha256) exists
    let exactIdx = -1;
    let latestSamePath = nextEntries[samePathIndices[samePathIndices.length - 1]];
    let anyHidden = false;
    let inheritedManual = false;
    let inheritedTitle = null;
    let inheritedConvId = null;
    let inheritedConvTitle = null;

    for (const idx of samePathIndices) {
      const e = nextEntries[idx];
      if (e.hidden) anyHidden = true;
      if (e.source === 'manual') inheritedManual = true;
      if (!inheritedTitle && e.title) inheritedTitle = e.title;
      if (!inheritedConvId && e.conversationId) inheritedConvId = e.conversationId;
      if (!inheritedConvTitle && e.conversationTitle) inheritedConvTitle = e.conversationTitle;
      if ((e.mtimeMs || 0) >= (latestSamePath.mtimeMs || 0)) {
        latestSamePath = e;
      }
      if (!sha256 || !e.sha256 || e.sha256 === sha256) {
        exactIdx = idx;
      }
    }

    if (exactIdx >= 0) {
      const prev = nextEntries[exactIdx];
      const mergedSource =
        sourceRank(prev.source) >= sourceRank(incomingSource) ? prev.source : incomingSource;
      nextEntries[exactIdx] = normalizeEntry(
        {
          ...prev,
          ...rawItem,
          id: makeOutputEntryId(pid, canonPath, sha256 || prev.sha256),
          projectId: pid,
          path: canonPath,
          relPath: normalizeRelPath(rawItem.relPath || rawItem.relativePath || prev.relPath, prev.name),
          size,
          mtimeMs,
          sha256: sha256 || prev.sha256,
          conversationId: incomingConvId || prev.conversationId || inheritedConvId,
          conversationTitle: incomingConvTitle || prev.conversationTitle || inheritedConvTitle,
          title: prev.title || inheritedTitle || rawItem.title || null,
          deliveryState: exists ? 'verified' : 'missing',
          source: mergedSource,
          hidden: prev.hidden || anyHidden,
          createdAt: prev.createdAt || nowIso,
          updatedAt:
            prev.size === size &&
            prev.mtimeMs === mtimeMs &&
            prev.sha256 === (sha256 || prev.sha256) &&
            prev.source === mergedSource &&
            prev.deliveryState === (exists ? 'verified' : 'missing')
              ? prev.updatedAt
              : nowIso,
        },
        pid,
        nowIso
      );
    } else {
      // Same path, NEW sha256 -> preserve historical snapshot and add new version
      for (const idx of samePathIndices) {
        if (nextEntries[idx].source === 'manual') {
          nextEntries[idx] = { ...nextEntries[idx], source: 'observed' };
        }
      }
      const nextSource = inheritedManual
        ? 'manual'
        : sourceRank(latestSamePath.source) >= sourceRank(incomingSource)
          ? latestSamePath.source
          : incomingSource;
      const newVersion = normalizeEntry(
        {
          ...rawItem,
          id: makeOutputEntryId(pid, canonPath, sha256),
          projectId: pid,
          path: canonPath,
          relPath: normalizeRelPath(
            rawItem.relPath || rawItem.relativePath || latestSamePath.relPath,
            latestSamePath.name
          ),
          size,
          mtimeMs,
          sha256,
          conversationId: incomingConvId || inheritedConvId,
          conversationTitle: incomingConvTitle || inheritedConvTitle,
          title: inheritedTitle || rawItem.title || null,
          deliveryState: exists ? 'verified' : 'missing',
          source: nextSource,
          hidden: anyHidden,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        pid,
        nowIso
      );
      if (newVersion) nextEntries.push(newVersion);
    }
  }

  // Refresh deliveryState for persisted entries not present in incoming items
  for (let i = 0; i < nextEntries.length; i += 1) {
    const e = nextEntries[i];
    if (seenPaths.has(e.path)) continue;
    let exists = false;
    try {
      exists = existsSync(e.path) && statSync(e.path).isFile();
    } catch {
      exists = false;
    }
    const nextState = exists ? 'verified' : 'missing';
    if (e.deliveryState !== nextState) {
      nextEntries[i] = { ...e, deliveryState: nextState, updatedAt: nowIso };
    }
  }

  const trimmed = trimStoredEntries(nextEntries);
  const indexPath = getOutputsIndexPath(dataDir, pid);
  const prevSerialized = JSON.stringify(index.entries);
  const nextSerialized = JSON.stringify(trimmed);
  if (prevSerialized === nextSerialized && existsSync(indexPath)) {
    return {
      ...index,
      entries: trimmed,
    };
  }
  if (trimmed.length === 0 && !existsSync(indexPath)) {
    return emptyIndex(pid);
  }
  return writeOutputsIndex(dataDir, pid, {
    ...index,
    entries: trimmed,
  });
}

function isBrainEntry(entry) {
  if (entry?.isBrain === true) return true;
  const p = String(entry?.path || '').replace(/\\/g, '/');
  return p.includes('/.gemini/antigravity/brain/');
}

function chooseBetterDuplicate(a, b) {
  const srDiff = sourceRank(b.source) - sourceRank(a.source);
  if (srDiff !== 0) return srDiff > 0 ? b : a;
  const aVerified = a.deliveryState !== 'missing' ? 1 : 0;
  const bVerified = b.deliveryState !== 'missing' ? 1 : 0;
  if (aVerified !== bVerified) return bVerified > aVerified ? b : a;
  const aBrain = isBrainEntry(a) ? 1 : 0;
  const bBrain = isBrainEntry(b) ? 1 : 0;
  if (aBrain !== bBrain) return aBrain < bBrain ? a : b;
  const mDiff = (b.mtimeMs || 0) - (a.mtimeMs || 0);
  if (mDiff !== 0) return mDiff > 0 ? b : a;
  return a;
}

function mergeDuplicatePair(a, b) {
  const primary = chooseBetterDuplicate(a, b);
  const secondary = primary === a ? b : a;
  const mergedSource =
    sourceRank(primary.source) >= sourceRank(secondary.source) ? primary.source : secondary.source;
  const conversationId =
    primary.conversationId ||
    primary.provenance?.conversationId ||
    secondary.conversationId ||
    secondary.provenance?.conversationId ||
    null;
  const conversationTitle =
    primary.conversationTitle ||
    primary.provenance?.conversationTitle ||
    secondary.conversationTitle ||
    secondary.provenance?.conversationTitle ||
    null;
  const provenanceUpdatedAt =
    primary.provenance?.updatedAt || secondary.provenance?.updatedAt || primary.updatedAt || null;
  const provenance =
    conversationId
      ? {
          conversationId,
          conversationTitle: conversationTitle || '',
          updatedAt: provenanceUpdatedAt || '',
        }
      : primary.provenance || secondary.provenance || null;

  return {
    ...secondary,
    ...primary,
    source: mergedSource,
    isManual: mergedSource === 'manual' && !primary.hidden,
    title: primary.title || secondary.title || null,
    conversationId,
    conversationTitle,
    provenance,
  };
}

function toPreviousVersionSnapshot(entry) {
  const mtimeIso =
    entry.mtimeIso || (entry.mtimeMs ? new Date(entry.mtimeMs).toISOString() : null);
  return {
    id: entry.id || makeOutputEntryId(entry.projectId || '', entry.path || '', entry.sha256 || ''),
    path: entry.path,
    relPath: entry.relPath || entry.relativePath || entry.name || '',
    sha256: entry.sha256 || '',
    size: entry.size || 0,
    mtimeMs: entry.mtimeMs || 0,
    mtimeIso,
    updatedAt: entry.updatedAt || mtimeIso || null,
    conversationId: entry.conversationId || entry.provenance?.conversationId || null,
    conversationTitle: entry.conversationTitle || entry.provenance?.conversationTitle || null,
    deliveryState: entry.deliveryState === 'missing' ? 'missing' : 'verified',
    source: normalizeSource(entry.source, 'observed'),
  };
}

export function groupOutputsWithVersions(entriesInput = [], options = {}) {
  const rawList = Array.isArray(entriesInput)
    ? entriesInput
    : Array.isArray(entriesInput?.entries)
      ? entriesInput.entries
      : [];
  const maxItems =
    Number.isInteger(options.maxItems) && options.maxItems > 0
      ? options.maxItems
      : DEFAULT_MAX_GROUPED_OUTPUTS;
  const includeHidden = Boolean(options.includeHidden);

  // Step 1: Filter hidden & deduplicate by sha256 (fallback canonical path)
  const dedupByContent = new Map();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || !raw.path) continue;
    if (!includeHidden && raw.hidden) continue;

    const sha = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
    const canonPath = canonicalizePath(raw.path);
    const dedupKey = sha ? `sha256:${sha}` : `path:${canonPath}`;

    const relPath = normalizeRelPath(raw.relPath || raw.relativePath || raw.name, basename(canonPath));
    const name = raw.name || basename(canonPath);
    const ext = (raw.ext || extname(name)).toLowerCase();
    const mtimeMs = typeof raw.mtimeMs === 'number' ? raw.mtimeMs : 0;
    const mtimeIso = raw.mtimeIso || (mtimeMs ? new Date(mtimeMs).toISOString() : null);
    const links = raw.sidecarUrl ? {} : buildSidecarLinks(canonPath);

    const prepared = {
      ...raw,
      path: canonPath,
      relPath,
      relativePath: relPath,
      name,
      ext,
      category: raw.category || classifyDocCategory(ext),
      sha256: sha,
      mtimeMs,
      mtimeIso,
      modifiedAt: raw.modifiedAt || mtimeIso,
      deliveryState: raw.deliveryState === 'missing' ? 'missing' : 'verified',
      source: normalizeSource(raw.source, 'observed'),
      hidden: Boolean(raw.hidden),
      ...links,
    };

    const existing = dedupByContent.get(dedupKey);
    if (!existing) {
      dedupByContent.set(dedupKey, prepared);
    } else {
      dedupByContent.set(dedupKey, mergeDuplicatePair(existing, prepared));
    }
  }

  // Step 2: Group same relPath with different sha256 into latest + previousVersions
  const groupsByRelPath = new Map();
  for (const item of dedupByContent.values()) {
    const groupKey = normalizeRelPath(item.relPath || item.name || item.path, item.name).toLowerCase();
    if (!groupsByRelPath.has(groupKey)) {
      groupsByRelPath.set(groupKey, []);
    }
    groupsByRelPath.get(groupKey).push(item);
  }

  const grouped = [];
  for (const versions of groupsByRelPath.values()) {
    versions.sort((a, b) => {
      const aVerified = a.deliveryState !== 'missing' ? 1 : 0;
      const bVerified = b.deliveryState !== 'missing' ? 1 : 0;
      if (aVerified !== bVerified) return bVerified - aVerified;
      const mDiff = (b.mtimeMs || 0) - (a.mtimeMs || 0);
      if (mDiff !== 0) return mDiff;
      const uDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      if (uDiff !== 0) return uDiff;
      return sourceRank(b.source) - sourceRank(a.source);
    });

    const latest = { ...versions[0] };
    const prevRaw = versions.slice(1);
    const hasManual = versions.some((v) => v.source === 'manual' && !v.hidden);
    const bestSource = hasManual
      ? 'manual'
      : versions.reduce(
          (best, v) => (sourceRank(v.source) > sourceRank(best) ? v.source : best),
          latest.source
        );
    const bestTitle = latest.title || versions.find((v) => v.title)?.title || null;
    const convHolder = versions.find(
      (v) => v.conversationId || v.provenance?.conversationId
    );
    const conversationId =
      latest.conversationId ||
      latest.provenance?.conversationId ||
      convHolder?.conversationId ||
      convHolder?.provenance?.conversationId ||
      null;
    const conversationTitle =
      latest.conversationTitle ||
      latest.provenance?.conversationTitle ||
      convHolder?.conversationTitle ||
      convHolder?.provenance?.conversationTitle ||
      null;
    const provenance = conversationId
      ? {
          conversationId,
          conversationTitle: conversationTitle || '',
          updatedAt:
            latest.provenance?.updatedAt ||
            convHolder?.provenance?.updatedAt ||
            latest.updatedAt ||
            latest.mtimeIso ||
            '',
        }
      : latest.provenance || null;

    const previousVersions = prevRaw.map(toPreviousVersionSnapshot);
    grouped.push({
      ...latest,
      source: bestSource,
      isManual: bestSource === 'manual' && !latest.hidden,
      title: bestTitle,
      conversationId,
      conversationTitle,
      provenance,
      versionCount: 1 + previousVersions.length,
      previousVersions,
    });
  }

  // Step 3: Sort manual > declared > observed, then mtimeMs desc, then name asc
  grouped.sort((a, b) => {
    const srDiff = sourceRank(b.source) - sourceRank(a.source);
    if (srDiff !== 0) return srDiff;
    const mDiff = (b.mtimeMs || 0) - (a.mtimeMs || 0);
    if (mDiff !== 0) return mDiff;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN');
  });

  return grouped.slice(0, maxItems);
}
