#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Store, retry } from '../src/store.js';
import { Flow } from '../src/flow.js';
import { createServers } from '../src/server.js';

const PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));

const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    dir: { type: 'string' },
    agent: { type: 'string' },
    model: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  },
  strict: false,
});

if (values.help) {
  console.log(`clickmade ${pkg.version}

Usage: clickmade [options]

Options:
  --port <num>     Port for the local control page (default: random free port)
  --dir <path>     Folder where projects are saved (default: ~/Clickmade)
  --agent <name>   Preferred agent: claude or codex
  --model <name>   Model override passed to the agent (default: sonnet for Claude)
  --no-open        Do not open the browser automatically
  -v, --version    Show version
  -h, --help       Show this help`);
  process.exit(0);
}

if (values.version) {
  console.log(pkg.version);
  process.exit(0);
}

const port = values.port ? Number(values.port) : 0;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid --port: ${values.port}`);
  process.exit(1);
}

const projectsDir = path.resolve(values.dir || process.env.CLICKMADE_DIR || path.join(os.homedir(), 'Clickmade'));
await fs.promises.mkdir(projectsDir, { recursive: true });

const lockFile = path.join(projectsDir, '.clickmade.lock');
const GRACE_MS = 15000;
const startedAt = Date.now();
const canonicalDir = (() => {
  try { return fs.realpathSync(projectsDir); } catch { return projectsDir; }
})();
const dirHash = createHash('sha256')
  .update(process.platform === 'win32' ? canonicalDir.toLowerCase() : canonicalDir)
  .digest('hex')
  .slice(0, 24);
const mutexEndpoint = process.platform === 'win32'
  ? `\\\\.\\pipe\\clickmade-${dirHash}`
  : path.join(os.tmpdir(), `clickmade-${dirHash}.sock`);

const writeLock = async (url) => {
  const payload = JSON.stringify({ pid: process.pid, url, startedAt });
  const tmp = `${lockFile}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, payload);
  try {
    await retry(() => fs.promises.rename(tmp, lockFile));
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => {});
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
    await fs.promises.writeFile(lockFile, payload).catch((err) => {
      console.error(`Warning: could not update lock metadata (${err.code || err.message})`);
    });
  }
};

function tryListenMutex() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((socket) => socket.destroy());
    srv.once('error', (err) => {
      srv.close(() => {});
      reject(err);
    });
    srv.listen(mutexEndpoint, () => resolve(srv));
  });
}

function isEndpointListening() {
  return new Promise((resolve) => {
    const sock = net.createConnection(mutexEndpoint);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
  });
}
const openUrl = (url) => {
  if (values['no-open']) return;
  if (process.platform === 'win32') {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
};
const isClickmadeLive = async (url) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    return (await res.text()).includes('name="clickmade-token"');
  } catch {
    return false;
  }
};

async function acquireInstanceLock() {
  const deadline = Date.now() + GRACE_MS;
  let lastCheckedUrl = '';
  let lastCheckedAt = 0;
  while (Date.now() < deadline) {
    try {
      const srv = await tryListenMutex();
      await writeLock('');
      return srv;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      if (process.platform !== 'win32' && !(await isEndpointListening())) {
        await fs.promises.unlink(mutexEndpoint).catch(() => {});
        continue;
      }
      const raw = await fs.promises.readFile(lockFile, 'utf8').catch(() => '');
      let existing = null;
      try { existing = JSON.parse(raw); } catch { existing = null; }
      const url = typeof existing?.url === 'string' ? existing.url : '';
      if (url && (url !== lastCheckedUrl || Date.now() - lastCheckedAt > 1000)) {
        lastCheckedUrl = url;
        lastCheckedAt = Date.now();
        if (await isClickmadeLive(url)) {
          console.log(`Clickmade is already running at ${url}`);
          openUrl(url);
          process.exit(0);
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  console.error('Could not acquire Clickmade lock in ' + projectsDir);
  process.exit(1);
}

const mutexServer = await acquireInstanceLock();

const store = new Store(projectsDir);
const flow = new Flow({
  store,
  model: typeof values.model === 'string' ? values.model : undefined,
  agentName: typeof values.agent === 'string' ? values.agent : undefined,
});
await flow.recover();

const servers = await createServers({ flow, store, controlPort: port });
await writeLock(servers.controlUrl);
console.log(`Clickmade is running at ${servers.controlUrl}`);
console.log(`Projects folder: ${projectsDir}`);
openUrl(servers.controlUrl);

const removeLock = async () => {
  try {
    const cur = JSON.parse(await fs.promises.readFile(lockFile, 'utf8'));
    if (cur?.pid === process.pid) await fs.promises.unlink(lockFile);
  } catch { /* already removed */ }
};

let closing = false;
const shutdown = async () => {
  if (closing) process.exit(130);
  closing = true;
  flow.stopAll();
  await servers.close();
  await removeLock();
  await new Promise((resolve) => mutexServer.close(() => resolve()));
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
