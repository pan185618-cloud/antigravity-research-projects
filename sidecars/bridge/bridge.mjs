import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BODY_BYTES = 512 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;

export function resolveBridgeDataDir(overrideDataDir) {
  if (overrideDataDir && String(overrideDataDir).trim()) {
    return resolve(String(overrideDataDir).trim());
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function verifyBearer(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectBody(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolveBody(text ? JSON.parse(text) : {});
      } catch {
        rejectBody(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => rejectBody(err));
  });
}

function atomicWriteBridgeFile(filePath, payload) {
  const dir = resolve(filePath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.bridge.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  );
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best effort on platforms that ignore chmod
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best effort
  }
}

function cleanupBridgeFile(filePath, ownerPid, ownerToken) {
  try {
    if (!existsSync(filePath)) return;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.pid === ownerPid && parsed?.token === ownerToken) {
      unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors during shutdown
  }
}

function sanitizeErrorMessage(message, secrets = []) {
  let out = String(message || 'Unknown error');
  for (const secret of secrets) {
    if (secret && typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function normalizeCreateConversationPayload(input = {}) {
  const body = {};
  if (typeof input.projectId === 'string' && input.projectId.trim()) {
    body.projectId = input.projectId.trim();
  }
  if (typeof input.environmentId === 'string' && input.environmentId.trim() && body.projectId) {
    body.environmentId = input.environmentId.trim();
  }
  if (typeof input.title === 'string' && input.title.trim()) {
    body.title = input.title.trim().slice(0, 200);
  }
  if (typeof input.model === 'string' && input.model.trim()) {
    body.model = input.model.trim();
  }
  if (Array.isArray(input.tags)) {
    const cleanTags = input.tags
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, 20);
    if (cleanTags.length > 0) {
      body.tags = cleanTags;
    }
  }
  if (typeof input.prompt === 'string' && input.prompt.trim()) {
    body.prompt = [{ text: input.prompt.trim() }];
  } else if (Array.isArray(input.prompt)) {
    const items = input.prompt
      .map((item) => {
        if (typeof item === 'string' && item.trim()) return { text: item.trim() };
        if (item && typeof item.text === 'string' && item.text.trim()) {
          return { text: item.text.trim() };
        }
        return null;
      })
      .filter(Boolean);
    if (items.length > 0) {
      body.prompt = items;
    }
  }
  return body;
}

export async function startBridgeServer(options = {}) {
  const dataDir = resolveBridgeDataDir(options.dataDir);
  const bridgeFilePath = join(dataDir, 'bridge.json');
  const token = randomBytes(32).toString('hex');
  const startedAt = new Date().toISOString();
  const getLsAddress = () =>
    options.lsAddress !== undefined ? options.lsAddress : process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const getCsrfToken = () =>
    options.csrfToken !== undefined ? options.csrfToken : process.env.ANTIGRAVITY_CSRF_TOKEN || '';

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (!verifyBearer(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        const hasLsAddress = Boolean(getLsAddress());
        const hasCsrfToken = Boolean(getCsrfToken());
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          startedAt,
          hasLsAddress,
          hasCsrfToken,
          ready: hasLsAddress && hasCsrfToken,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/conversation/create') {
        const lsAddress = getLsAddress();
        const csrfToken = getCsrfToken();
        if (!lsAddress || !csrfToken) {
          sendJson(res, 503, {
            ok: false,
            error: 'Antigravity Language Server credentials are not available in bridge environment.',
          });
          return;
        }

        let input;
        try {
          input = await readJsonBody(req);
        } catch (err) {
          sendJson(res, err?.statusCode || 400, {
            ok: false,
            error: sanitizeErrorMessage(err?.message || 'Bad request', [token, csrfToken]),
          });
          return;
        }

        const forwardBody = normalizeCreateConversationPayload(input);
        const upstreamUrl = `http://${lsAddress}/product.v1.ConversationService/CreateConversation`;

        try {
          const upstreamRes = await fetch(upstreamUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-antigravity-csrf-token': csrfToken,
            },
            body: JSON.stringify(forwardBody),
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          const rawText = await upstreamRes.text();
          let parsed = null;
          try {
            parsed = rawText ? JSON.parse(rawText) : {};
          } catch {
            parsed = { raw: rawText.slice(0, 500) };
          }

          if (!upstreamRes.ok) {
            sendJson(res, upstreamRes.status >= 400 ? upstreamRes.status : 502, {
              ok: false,
              status: upstreamRes.status,
              error: sanitizeErrorMessage(
                parsed?.message || parsed?.error || `Upstream HTTP ${upstreamRes.status}`,
                [token, csrfToken]
              ),
            });
            return;
          }

          const conv = parsed?.conversation || null;
          sendJson(res, 200, {
            ok: true,
            status: upstreamRes.status,
            conversation: conv
              ? {
                  id: conv.id || '',
                  projectId: conv.metadata?.projectId || forwardBody.projectId || '',
                  title:
                    conv.annotations?.title ||
                    conv.state?.summary ||
                    forwardBody.title ||
                    '(新对话)',
                  runState: conv.state?.runState || '',
                  createTime: conv.metadata?.createTime || new Date().toISOString(),
                }
              : null,
          });
        } catch (err) {
          sendJson(res, 502, {
            ok: false,
            status: 0,
            error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err), [
              token,
              csrfToken,
            ]),
          });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err), [
          token,
          getCsrfToken(),
        ]),
      });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  atomicWriteBridgeFile(bridgeFilePath, {
    pid: process.pid,
    port,
    token,
    startedAt,
  });

  let closed = false;
  const close = () =>
    new Promise((resolveClose) => {
      if (closed) {
        resolveClose();
        return;
      }
      closed = true;
      cleanupBridgeFile(bridgeFilePath, process.pid, token);
      server.close(() => resolveClose());
    });

  return {
    server,
    port,
    dataDir,
    bridgeFilePath,
    startedAt,
    close,
  };
}

function isSameModulePath(argvPath, moduleUrl) {
  if (!argvPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(resolve(argvPath)) === realpathSync(selfPath);
  } catch {
    return resolve(argvPath) === resolve(selfPath);
  }
}

const isMainModule = isSameModulePath(process.argv[1], import.meta.url);

if (isMainModule) {
  const handle = await startBridgeServer();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
}
