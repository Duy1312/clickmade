// Two local HTTP servers: control (UI + token-protected API + shots) and preview (separate origin).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inside, DRAFTS } from './store.js';
import { render } from './tokens.js';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const UI_FILES = new Set(['styles.css', 'app.js', 'strings.js', 'csspath.js', 'pick.js']);
const PREVIEW_HELPER_FILES = new Set(['csspath.js', 'pick.js']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
};

function safeEq(a, b) {
  const ab = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

async function readJson(req, limit = 12 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413, code: 'too-large' });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400, code: 'bad-json' });
  }
}

async function serveRegularFile(fullPath, res, headers = {}) {
  const info = await fs.lstat(fullPath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  const ext = path.extname(fullPath).toLowerCase();
  const data = await fs.readFile(fullPath);
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(data);
  return true;
}

function labelLookup(state) {
  const map = new Map((state?.brief?.facts ?? []).map((f) => [f.key, f.label]));
  return (key) => `[${map.get(key) || key}]`;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function isInsideReal(baseDir, targetPath) {
  const realBase = await fs.realpath(baseDir).catch(() => null);
  const realTarget = await fs.realpath(targetPath).catch(() => null);
  if (!realBase || !realTarget) return false;
  return realTarget === realBase || realTarget.startsWith(realBase + path.sep);
}

export async function createServers({ flow, store, controlPort = 0, previewPort = 0 }) {
  const token = randomBytes(24).toString('hex');
  const shotCookie = randomBytes(24).toString('hex');
  let boundControlPort = 0;
  let boundPreviewPort = 0;
  let controlOrigin = '';
  let previewOrigin = '';

  const previewServer = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== `127.0.0.1:${boundPreviewPort}`) return sendText(res, 403, 'Forbidden host');
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');

      const rawPath = String(req.url ?? '/').split('?')[0];
      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPath) || /%5c|\\/i.test(rawPath)) {
        return sendText(res, 403, 'Forbidden');
      }
      const url = new URL(req.url, previewOrigin);
      const pathname = url.pathname;
      const previewHeaders = {
        'content-security-policy': `frame-ancestors ${controlOrigin}`,
        'referrer-policy': 'no-referrer',
      };

      if (pathname.startsWith('/__cm/')) {
        const file = pathname.slice('/__cm/'.length);
        if (!PREVIEW_HELPER_FILES.has(file)) return sendText(res, 404, 'Not found');
        const ok = await serveRegularFile(path.join(UI_DIR, file), res, previewHeaders);
        if (!ok) return sendText(res, 404, 'Not found');
        return;
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      const draftMatch = pathname.match(/^\/draft\/([^/]+)\/([^/]+)(\/.*)?$/);
      const siteMatch = pathname.match(/^\/site\/([^/]+)(\/.*)?$/);
      if (!draftMatch && !siteMatch) return sendText(res, 404, 'Not found');

      let id;
      let baseDir;
      let rest;
      if (draftMatch) {
        id = draftMatch[1];
        const draft = draftMatch[2];
        if (!DRAFTS.includes(draft)) return sendText(res, 404, 'Not found');
        try { baseDir = store.dir(id, 'drafts', draft); } catch { return sendText(res, 404, 'Not found'); }
        if (draftMatch[3] === undefined) {
          res.writeHead(302, { location: `/draft/${encodeURIComponent(id)}/${draft}/${url.search}` });
          res.end();
          return;
        }
        rest = draftMatch[3];
      } else {
        id = siteMatch[1];
        try { baseDir = store.dir(id, 'site'); } catch { return sendText(res, 404, 'Not found'); }
        if (siteMatch[2] === undefined) {
          res.writeHead(302, { location: `/site/${encodeURIComponent(id)}/${url.search}` });
          res.end();
          return;
        }
        rest = siteMatch[2];
      }

      let rel;
      try { rel = decodeURIComponent(rest.replace(/^\/+/, '')); } catch { return sendText(res, 400, 'Bad path'); }
      if (rel.includes('\0') || rel.includes('\\')) return sendText(res, 403, 'Forbidden');

      const full = inside(baseDir, rel || 'index.html');
      if (!full) return sendText(res, 403, 'Forbidden');

      let target = full;
      let info = await fs.lstat(target).catch(() => null);
      if (info?.isSymbolicLink()) return sendText(res, 403, 'Forbidden');
      if (info?.isDirectory()) {
        target = path.join(target, 'index.html');
        info = await fs.lstat(target).catch(() => null);
        if (info?.isSymbolicLink()) return sendText(res, 403, 'Forbidden');
      }
      if (!info || !info.isFile()) return sendText(res, 404, 'Not found');
      if (!(await isInsideReal(baseDir, target))) return sendText(res, 403, 'Forbidden');

      const ext = path.extname(target).toLowerCase();
      if (ext === '.html' || ext === '.htm') {
        const state = await flow.getProject(id).catch(() => null);
        if (!state) return sendText(res, 404, 'Not found');
        let html = render(await fs.readFile(target, 'utf8'), state.facts, labelLookup(state));
        if (url.searchParams.get('pick') === '1') {
          const snippet = '<script src="/__cm/csspath.js"></script><script src="/__cm/pick.js"></script>';
          html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${snippet}</body>`) : `${html}${snippet}`;
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...previewHeaders,
        });
        res.end(html);
        return;
      }

      const data = await fs.readFile(target);
      res.writeHead(200, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...previewHeaders,
      });
      res.end(data);
    } catch {
      sendText(res, 500, 'Preview error');
    }
  });

  const controlServer = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== `127.0.0.1:${boundControlPort}`) return sendText(res, 403, 'Forbidden host');
      if (req.headers.origin && req.headers.origin !== controlOrigin) return sendText(res, 403, 'Forbidden origin');

      const url = new URL(req.url, controlOrigin);
      const pathname = url.pathname;

      if (pathname === '/' || pathname === '/index.html') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
        let html = await fs.readFile(path.join(UI_DIR, 'index.html'), 'utf8');
        html = html.replace('__CLICKMADE_TOKEN__', token).replace('__CLICKMADE_PREVIEW__', previewOrigin);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': `cm_shot=${shotCookie}; HttpOnly; SameSite=Strict; Path=/shots`,
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src ${previewOrigin}; connect-src 'self'`,
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/ui/')) {
        const file = pathname.slice('/ui/'.length);
        if (!UI_FILES.has(file)) return sendText(res, 404, 'Not found');
        const full = inside(UI_DIR, file);
        if (!full || !(await serveRegularFile(full, res))) return sendText(res, 404, 'Not found');
        return;
      }

      if (pathname.startsWith('/shots/')) {
        const cookies = parseCookies(req.headers.cookie);
        if (!safeEq(cookies.cm_shot, shotCookie)) return sendText(res, 401, 'Unauthorized');
        const m = pathname.match(/^\/shots\/([^/]+)\/([a-z0-9-]+)\/(r[0-2])\/([a-z0-9_-]+\.png)$/i);
        if (!m) return sendText(res, 404, 'Not found');
        let shotDir;
        try { shotDir = store.dir(m[1], 'checks', m[2], m[3]); } catch { return sendText(res, 404, 'Not found'); }
        const full = inside(shotDir, m[4]);
        if (!full || !(await isInsideReal(shotDir, full)) || !(await serveRegularFile(full, res, { 'cross-origin-resource-policy': 'same-origin' }))) {
          return sendText(res, 404, 'Not found');
        }
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (!safeEq(req.headers['x-clickmade-token'], token)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }

        if (pathname === '/api/events' && req.method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-content-type-options': 'nosniff',
          });
          res.write(': ok\n\n');
          const onChange = (event) => {
            if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
          };
          flow.events.on('change', onChange);
          const ping = setInterval(() => {
            if (!res.writableEnded) res.write(': ping\n\n');
          }, 15000);
          req.on('close', () => {
            clearInterval(ping);
            flow.events.off('change', onChange);
          });
          return;
        }

        if (pathname === '/api/doctor' && req.method === 'GET') {
          return sendJson(res, 200, await flow.doctor({ refresh: url.searchParams.get('refresh') === '1' }));
        }

        if (pathname === '/api/cloudflare' && req.method === 'GET') {
          return sendJson(res, 200, await flow.cloudflareStatus({ refresh: url.searchParams.get('refresh') === '1' }));
        }

        if (pathname === '/api/projects' && req.method === 'GET') {
          return sendJson(res, 200, { projects: await flow.listProjects() });
        }

        if (pathname === '/api/projects' && req.method === 'POST') {
          const body = await readJson(req);
          const state = await flow.createProject(body);
          return sendJson(res, 201, state);
        }

        const getMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
        if (getMatch && req.method === 'GET') {
          return sendJson(res, 200, await flow.getProject(getMatch[1]));
        }

        const retryDraftMatch = pathname.match(/^\/api\/projects\/([^/]+)\/drafts\/([abc])\/retry$/);
        if (retryDraftMatch && req.method === 'POST') {
          return sendJson(res, 200, await flow.retryDraft(retryDraftMatch[1], retryDraftMatch[2]));
        }

        const chooseMatch = pathname.match(/^\/api\/projects\/([^/]+)\/choose$/);
        if (chooseMatch && req.method === 'POST') {
          const body = await readJson(req);
          return sendJson(res, 200, await flow.chooseDraft(chooseMatch[1], body.draft));
        }

        const factsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/facts$/);
        if (factsMatch && req.method === 'PATCH') {
          const body = await readJson(req);
          return sendJson(res, 200, await flow.updateFacts(factsMatch[1], body));
        }

        const reqsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/requests$/);
        if (reqsMatch && req.method === 'POST') {
          const body = await readJson(req);
          const result = await flow.addRequest(reqsMatch[1], body);
          return sendJson(res, 201, result);
        }

        const retryReqMatch = pathname.match(/^\/api\/projects\/([^/]+)\/requests\/([^/]+)\/retry$/);
        if (retryReqMatch && req.method === 'POST') {
          return sendJson(res, 200, await flow.retryRequest(retryReqMatch[1], retryReqMatch[2]));
        }

        const restoreMatch = pathname.match(/^\/api\/projects\/([^/]+)\/versions\/(\d+)\/restore$/);
        if (restoreMatch && req.method === 'POST') {
          return sendJson(res, 200, await flow.restoreVersion(restoreMatch[1], restoreMatch[2]));
        }

        const checkMatch = pathname.match(/^\/api\/projects\/([^/]+)\/check$/);
        if (checkMatch && req.method === 'POST') {
          return sendJson(res, 202, await flow.runCheck(checkMatch[1]));
        }

        const pubMatch = pathname.match(/^\/api\/projects\/([^/]+)\/publish$/);
        if (pubMatch && req.method === 'POST') {
          const body = await readJson(req);
          return sendJson(res, 200, await flow.publish(pubMatch[1], body));
        }

        return sendJson(res, 404, { error: 'not-found' });
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      sendText(res, 404, 'Not found');
    } catch (err) {
      const status = err.status ?? 500;
      sendJson(res, status, {
        error: err.code || 'unknown',
        message: err.message,
        ...(err.missing ? { missing: err.missing } : {}),
      });
    }
  });

  boundControlPort = await listen(controlServer, controlPort);
  boundPreviewPort = await listen(previewServer, previewPort);
  controlOrigin = `http://127.0.0.1:${boundControlPort}`;
  previewOrigin = `http://127.0.0.1:${boundPreviewPort}`;
  flow.setPreviewOrigin(previewOrigin);

  return {
    controlUrl: controlOrigin,
    previewUrl: previewOrigin,
    controlPort: boundControlPort,
    previewPort: boundPreviewPort,
    token,
    async close() {
      await Promise.all([closeServer(controlServer), closeServer(previewServer)]);
    },
  };
}
