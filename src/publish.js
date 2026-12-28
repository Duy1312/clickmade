// Publishes dist/ to Cloudflare Workers Assets via Wrangler. Never logs claimUrl.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { findProgram } from './agent.js';

const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const stripAnsi = (s) => String(s ?? '').replace(ANSI_RE, '');

const wranglerEnv = () => ({
  ...process.env,
  WRANGLER_HIDE_BANNER: 'true',
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
});

export function workerName(projectId) {
  const cleaned = String(projectId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = `cm-${cleaned || 'site'}`;
  return base.slice(0, 56).replace(/-+$/, '');
}

export function publishErrorCode(text) {
  const clean = stripAnsi(text);
  if (/\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|fetch failed|unable to reach|network (?:error|unreachable)|offline/i.test(clean)) return 'offline';
  if (/not authenticated|not logged in|CLOUDFLARE_API_TOKEN|Authentication error|\[code:\s*10000\]|\b401\b.{0,24}unauthorized|unauthorized.{0,24}\b401\b|wrangler login/i.test(clean)) return 'not-signed-in';
  if (/rate.?limit|quota exceeded|too many requests|\b429\b/i.test(clean)) return 'quota';
  return 'unknown';
}

function redactClaimUrl(text) {
  return stripAnsi(text).replace(/(Claim URL:\s*)https:\/\/\S+/gi, '$1[redacted]');
}

export function parseWhoami(stdout, stderr = '') {
  const clean = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`);
  if (/not authenticated|not logged in|Please run `wrangler login`/i.test(clean)) {
    return { signedIn: false };
  }
  if (/logged in with|associated with|Account ID/i.test(clean)) {
    const email = clean.match(/associated with (?:the email )?([^\s,]+\@[^\s,]+)/i)?.[1]?.replace(/[.,;)]+$/, '');
    const accountLine = clean.match(/│\s*([^│]+?)\s*│\s*[a-f0-9]{32}\s*│/i)?.[1]?.trim();
    return { signedIn: true, account: email || accountLine || undefined };
  }
  return { signedIn: false };
}

export function parseWranglerDeploy(stdout, stderr = '', now = Date.now()) {
  const clean = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`);
  const url = clean.match(/https:\/\/[a-z0-9-]+\.[a-z0-9.-]+\.workers\.dev(?:\/[^\s"'<>)]*)?/i)?.[0]?.replace(/[.,;)]+$/, '') ?? null;
  const claimUrl = clean.match(/Claim URL:\s*(https:\/\/[^\s"'<>]+)/i)?.[1]?.replace(/[.,;)]+$/, '') ?? null;
  const temporary = Boolean(claimUrl) || /Temporary account ready/i.test(clean);

  let expiresAt;
  if (temporary) {
    let ms = 60 * 60_000;
    const within = clean.match(/Claim within:\s*(?:about\s+)?(\d+)\s*(second|minute|hour)s?/i);
    if (within) {
      const amount = Number(within[1]);
      const unit = within[2].toLowerCase();
      ms = amount * (unit === 'hour' ? 3600_000 : unit === 'minute' ? 60_000 : 1000);
    } else if (/Claim within:\s*less than a minute/i.test(clean)) {
      ms = 60_000;
    }
    expiresAt = new Date(now + ms).toISOString();
  }

  return {
    url,
    temporary,
    ...(claimUrl ? { claimUrl } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function resolveNpx() {
  const found = findProgram('npx');
  if (found) return found;
  const fallback = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (fs.existsSync(fallback)) return { file: process.execPath, args: [fallback] };
  return null;
}

export function defaultRun(args, { cwd, env, signal } = {}) {
  const npx = resolveNpx();
  if (!npx) {
    return Promise.reject(Object.assign(new Error('npx is not available'), { code: 'unknown' }));
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('interrupted'), { code: 'interrupted' }));
    const child = spawn(npx.file, [...npx.args, ...args], {
      cwd,
      env: env ?? wranglerEnv(),
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const onAbort = () => {
      if (child.exitCode !== null || !child.pid) return;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(Object.assign(new Error(e.message), { code: 'unknown' }));
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(Object.assign(new Error('interrupted'), { code: 'interrupted' }));
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function whoami({ run = defaultRun, cwd, signal } = {}) {
  try {
    const r = await run(['--yes', 'wrangler@4', 'whoami'], { cwd, env: wranglerEnv(), signal });
    const parsed = parseWhoami(r.stdout, r.stderr);
    if (!parsed.signedIn && r.code !== 0) {
      const code = publishErrorCode(`${r.stdout}\n${r.stderr}`);
      if (code === 'offline') return { signedIn: false, error: 'offline' };
    }
    return parsed;
  } catch (e) {
    if (e.code === 'interrupted') throw e;
    return { signedIn: false, error: publishErrorCode(e.message) };
  }
}

export async function deploySite({ distDir, projectDir, id, temporary = false, signal, run = defaultRun }) {
  const compatDate = new Date().toISOString().slice(0, 10);
  const args = [
    '--yes', 'wrangler@4', 'deploy',
    '--assets', distDir,
    '--name', workerName(id),
    '--compatibility-date', compatDate,
    '--no-autoconfig',
    ...(temporary ? ['--temporary'] : []),
  ];
  const r = await run(args, { cwd: projectDir, env: wranglerEnv(), signal });
  if (signal?.aborted) throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
  if (r.code !== 0) {
    const combined = `${r.stdout}\n${r.stderr}`;
    throw Object.assign(new Error(redactClaimUrl(combined).trim().slice(-600) || `wrangler exit ${r.code}`), {
      code: publishErrorCode(combined),
    });
  }
  const parsed = parseWranglerDeploy(r.stdout, r.stderr);
  if (!parsed.url) {
    throw Object.assign(new Error('Wrangler did not return a live URL'), { code: 'unknown' });
  }
  return parsed;
}

export async function deleteSite({ id, projectDir, signal, run = defaultRun }) {
  const name = workerName(id);
  const r = await run(['--yes', 'wrangler@4', 'delete', name, '--force'], {
    cwd: projectDir,
    env: wranglerEnv(),
    signal,
  });
  if (r.code !== 0) {
    throw Object.assign(new Error(redactClaimUrl(`${r.stdout}\n${r.stderr}`).trim().slice(-400) || `delete exit ${r.code}`), {
      code: publishErrorCode(`${r.stdout}\n${r.stderr}`),
    });
  }
  return { deleted: true, name };
}

export function qrSvg(url) {
  const qr = qrcode(0, 'M');
  qr.addData(String(url));
  qr.make();
  return qr.createSvgTag({ scalable: true, margin: 2 });
}
