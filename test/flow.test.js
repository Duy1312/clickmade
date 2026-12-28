import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { Flow } from '../src/flow.js';
import { createServers } from '../src/server.js';
import { qrSvg } from '../src/publish.js';

const temps = [];
const makeTemp = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clickmade-flow-'));
  temps.push(dir);
  return dir;
};
after(async () => {
  await Promise.all(temps.map((d) => fs.rm(d, { recursive: true, force: true })));
});

// Scripted agent executable speaking Claude Code stream-json events.
async function makeStubAgent(dir) {
  const file = path.join(dir, 'stub-agent.mjs');
  const counterFile = path.join(dir, 'counts.json');
  await fs.writeFile(counterFile, JSON.stringify({ brief: 0, failB: 0, repair: 0 }));
  await fs.writeFile(file, `
import fs from 'node:fs';
import path from 'node:path';

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const countsPath = ${JSON.stringify(counterFile)};
const counts = JSON.parse(fs.readFileSync(countsPath, 'utf8'));
const saveCounts = () => fs.writeFileSync(countsPath, JSON.stringify(counts));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (prompt.includes('Plan three visually distinct')) {
  counts.brief++;
  saveCounts();
  if (counts.brief === 1) {
    emit({ type: 'result', subtype: 'success', result: 'Oops not JSON at all' });
  } else {
    emit({ type: 'result', subtype: 'success', result: JSON.stringify({
      name: 'Cloud Bakery',
      summary: 'Order birthday cakes online.',
      facts: [{ key: 'shop_name', label: 'Shop name', example: 'May', required: true }],
      directions: [
        { title: 'Light Cards', note: 'Clean cards', art: 'Sans light' },
        { title: 'Warm Editorial', note: 'Serif cake', art: 'Serif cream' },
        { title: 'Bold Dark', note: 'High contrast', art: 'Dark bold' },
      ],
    }) });
  }
} else if (prompt.includes('Build a complete, ready-to-use')) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write' }] } });
  const isB = prompt.includes('Warm Editorial');
  if (isB && counts.failB === 0) {
    counts.failB++;
    saveCounts();
    emit({ type: 'result', subtype: 'error', is_error: true, result: 'Temporary error' });
    process.exit(1);
  }
  const tag = prompt.includes('Light Cards') ? 'A' : isB ? 'B' : 'C';
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{{shop_name}}</title></head>' +
    '<body><h1>{{shop_name}} ' + tag + '</h1><a href="tel:{{phone|digits}}">Call</a><p>Draft ' + tag + '</p></body></html>';
  fs.writeFileSync(path.join(process.cwd(), 'index.html'), html);
  // Try planting a symlink/junction to test stripping.
  if (tag === 'A') {
    const secretDir = path.join(path.dirname(path.dirname(process.cwd())), 'outside-secret');
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, 'secret.txt'), 'TOP-SECRET');
    try { fs.symlinkSync(secretDir, path.join(process.cwd(), 'leak-dir'), process.platform === 'win32' ? 'junction' : 'dir'); } catch {}
  }
  emit({ type: 'result', subtype: 'success', result: 'Built draft ' + tag });
} else if (prompt.includes('Requested change:')) {
  await sleep(120);
  if (prompt.includes('DESTROY_INDEX')) {
    fs.unlinkSync(path.join(process.cwd(), 'index.html'));
    emit({ type: 'result', subtype: 'success', result: 'Oops deleted it' });
  } else {
    const cur = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    const note = prompt.includes('FIRST_EDIT') ? 'FIRST_MARK' : prompt.includes('SECOND_EDIT') ? 'SECOND_MARK' : 'EDITED';
    const img = prompt.match(/uploads\\/([a-z0-9.-]+)/i)?.[1];
    const extra = '<p>' + note + '</p>' + (img ? '<img src="uploads/' + img + '" alt="Cake">' : '');
    fs.writeFileSync(path.join(process.cwd(), 'index.html'), cur.replace('</body>', extra + '</body>'));
    emit({ type: 'result', subtype: 'success', result: 'Updated: ' + note });
  }
} else if (prompt.includes('Fix every problem found')) {
  counts.repair++;
  saveCounts();
  const cur = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  fs.writeFileSync(path.join(process.cwd(), 'index.html'), cur.replace('</body>', '<p>FIXED</p></body>'));
  emit({ type: 'result', subtype: 'success', result: 'Fixed faults' });
}
`);
  return { name: 'claude', file: process.execPath, args: [file] };
}

async function waitFor(fn, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('waitFor timed out');
}

test('full lifecycle, security boundaries, queueing, rollback, check loop, publish gate, and recovery', async () => {
  const root = await makeTemp();
  const dataDir = path.join(root, 'projects');
  const agent = await makeStubAgent(root);
  const store = new Store(dataDir);

  let signedIn = false;
  let checkRound = 0;
  const mockCheck = async ({ outDir }) => {
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(outDir, '1.png'), Buffer.alloc(1200, 1));
    checkRound++;
    if (checkRound === 1) {
      return {
        found: [{ id: '1', kind: 'text-at-edge', view: 'phone', selector: 'h1', detail: 'Too close', shot: '1.png' }],
        tried: { buttons: 1, forms: 0, links: 1 },
        untested: [],
      };
    }
    return { found: [], tried: { buttons: 1, forms: 0, links: 1 }, untested: [] };
  };
  const mockPublish = {
    whoami: async () => (signedIn ? { signedIn: true, account: 'a@b.com' } : { signedIn: false }),
    deploySite: async ({ id, temporary }) => ({
      url: `https://cm-${id}.demo.workers.dev`,
      temporary,
      ...(temporary ? { claimUrl: 'https://dash.cloudflare.com/claim/xyz', expiresAt: new Date(Date.now() + 3600_000).toISOString() } : {}),
    }),
    qrSvg,
  };

  const flow = new Flow({ store, agents: [agent], checkFn: mockCheck, publishMod: mockPublish });
  const srv = await createServers({ flow, store });
  try {
    const hdr = { 'x-clickmade-token': srv.token, 'content-type': 'application/json' };

    // Security: missing/wrong token rejected on /api/*
    assert.equal((await fetch(`${srv.controlUrl}/api/projects`)).status, 401);
    assert.equal((await fetch(`${srv.controlUrl}/api/projects`, { headers: { 'x-clickmade-token': 'wrong' } })).status, 401);

    // Security: foreign Host rejected on both control and preview
    const badHost = async (port, pathname) => {
      const { default: http } = await import('node:http');
      return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: { Host: 'evil.example' } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.end();
      });
    };
    assert.equal(await badHost(srv.controlPort, '/'), 403);
    assert.equal(await badHost(srv.previewPort, '/'), 403);

    // Security: foreign Origin from preview port rejected on control server
    assert.equal((await fetch(`${srv.controlUrl}/api/projects`, {
      headers: { 'x-clickmade-token': srv.token, origin: srv.previewUrl },
    })).status, 403);

    // Control HTML embeds token & preview origin and sets shot cookie
    const uiRes = await fetch(`${srv.controlUrl}/`);
    assert.equal(uiRes.status, 200);
    const shotCookie = uiRes.headers.get('set-cookie').split(';')[0];
    assert.match(await uiRes.text(), new RegExp(srv.token));

    // Create project -> brief JSON retry -> A & C ready, B failed initially
    const created = await (await fetch(`${srv.controlUrl}/api/projects`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ wish: 'Cake shop', lang: 'en' }),
    })).json();
    const id = created.id;

    const afterDrafts = await waitFor(async () => {
      const s = await (await fetch(`${srv.controlUrl}/api/projects/${id}`, { headers: hdr })).json();
      return Object.values(s.drafts).every((d) => d.status === 'ready' || d.status === 'failed') ? s : null;
    });
    assert.equal(afterDrafts.drafts.a.status, 'ready');
    assert.equal(afterDrafts.drafts.b.status, 'failed');
    assert.equal(afterDrafts.drafts.c.status, 'ready');
    // Extra token {{phone}} found in drafts should be auto-added to brief.facts
    assert.ok(afterDrafts.brief.facts.some((f) => f.key === 'phone'));

    // Security: symlink planted by draft A was stripped and traversal is rejected
    assert.equal((await fetch(`${srv.previewUrl}/draft/${id}/a/leak-dir/secret.txt`)).status, 404);
    const rawReq = (port, pathname) => new Promise((resolve) => {
      import('node:http').then(({ default: http }) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathname }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.end();
      });
    });
    assert.ok([403, 404].includes(await rawReq(srv.previewPort, `/draft/${id}/a/%2e%2e/%2e%2e/state.json`)));
    assert.ok([403, 404].includes(await rawReq(srv.previewPort, `/site/${id}/../state.json`)));
    assert.equal(await rawReq(srv.previewPort, `/draft/${id}/a/..%5c..%5cstate.json`), 403);
    // Plain preview does NOT inject pick.js; ?pick=1 DOES
    const plainPreview = await (await fetch(`${srv.previewUrl}/draft/${id}/a/`)).text();
    assert.ok(!plainPreview.includes('/__cm/pick.js'));
    assert.match(plainPreview, /\[Shop name\]/);
    const pickPreview = await (await fetch(`${srv.previewUrl}/draft/${id}/a/?pick=1`)).text();
    assert.ok(pickPreview.includes('/__cm/pick.js'));

    // Retry only failed draft B
    await fetch(`${srv.controlUrl}/api/projects/${id}/drafts/b/retry`, { method: 'POST', headers: hdr });
    await waitFor(async () => {
      const s = await (await fetch(`${srv.controlUrl}/api/projects/${id}`, { headers: hdr })).json();
      return s.drafts.b.status === 'ready' ? s : null;
    });

    // Live fact update reflects in preview without running agent
    await fetch(`${srv.controlUrl}/api/projects/${id}/facts`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ shop_name: '<b>May</b>' }),
    });
    const updatedPreview = await (await fetch(`${srv.previewUrl}/draft/${id}/a/`)).text();
    assert.match(updatedPreview, /&lt;b&gt;May&lt;\/b&gt;/);

    // Choose draft A -> version 1
    const chosen = await (await fetch(`${srv.controlUrl}/api/projects/${id}/choose`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ draft: 'a' }),
    })).json();
    assert.equal(chosen.phase, 'edit');
    assert.equal(chosen.current, 1);

    // Queue 2 edit requests (r1 with picture upload, r2 while r1 is working) -> FIFO -> versions 2 and 3
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const r1 = await fetch(`${srv.controlUrl}/api/projects/${id}/requests`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        text: 'FIRST_EDIT add logo',
        target: { selector: 'h1', tag: 'h1', text: 'Cloud', html: '<h1>Cloud</h1>' },
        picture: { name: 'logo.png', dataUrl: `data:image/png;base64,${pngBase64}` },
      }),
    });
    const r2 = await fetch(`${srv.controlUrl}/api/projects/${id}/requests`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ text: 'SECOND_EDIT add note' }),
    });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);

    const afterEdits = await waitFor(async () => {
      const s = await (await fetch(`${srv.controlUrl}/api/projects/${id}`, { headers: hdr })).json();
      return s.requests.every((r) => r.status === 'done') ? s : null;
    });
    assert.equal(afterEdits.requests[0].version, 2);
    assert.equal(afterEdits.requests[1].version, 3);
    const picName = afterEdits.requests[0].picture;
    assert.equal((await fetch(`${srv.previewUrl}/site/${id}/uploads/${picName}`)).status, 200);
    const siteHtml = await (await fetch(`${srv.previewUrl}/site/${id}/`)).text();
    assert.ok(siteHtml.includes('FIRST_MARK') && siteHtml.includes('SECOND_MARK'));

    // Bad edit deletes index.html -> auto rollback keeps version 3 intact
    await fetch(`${srv.controlUrl}/api/projects/${id}/requests`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ text: 'DESTROY_INDEX' }),
    });
    const afterBad = await waitFor(async () => {
      const s = await (await fetch(`${srv.controlUrl}/api/projects/${id}`, { headers: hdr })).json();
      return s.requests[2].status === 'failed' ? s : null;
    });
    assert.equal(afterBad.requests[2].error, 'empty');
    assert.equal(afterBad.current, 3);
    assert.ok((await (await fetch(`${srv.previewUrl}/site/${id}/`)).text()).includes('FIRST_MARK'));

    // Restore version 1
    const restored = await (await fetch(`${srv.controlUrl}/api/projects/${id}/versions/1/restore`, {
      method: 'POST', headers: hdr,
    })).json();
    assert.equal(restored.current, 1);
    assert.ok(!(await (await fetch(`${srv.previewUrl}/site/${id}/`)).text()).includes('FIRST_MARK'));

    // Check + auto-repair loop
    await fetch(`${srv.controlUrl}/api/projects/${id}/check`, { method: 'POST', headers: hdr });
    const afterCheck = await waitFor(async () => {
      const s = await (await fetch(`${srv.controlUrl}/api/projects/${id}`, { headers: hdr })).json();
      return s.check?.status === 'done' ? s : null;
    });
    assert.equal(afterCheck.check.found.length, 1);
    assert.equal(afterCheck.check.repaired.length, 1);
    assert.equal(afterCheck.check.left.length, 0);
    // Shot route requires cookie
    assert.equal((await fetch(`${srv.controlUrl}${afterCheck.check.found[0].shotUrl}`)).status, 401);
    assert.equal((await fetch(`${srv.controlUrl}${afterCheck.check.found[0].shotUrl}`, {
      headers: { cookie: shotCookie },
    })).status, 200);

    // Publish blocked when phone fact is missing
    const missRes = await fetch(`${srv.controlUrl}/api/projects/${id}/publish`, {
      method: 'POST', headers: hdr, body: JSON.stringify({}),
    });
    assert.equal(missRes.status, 400);
    const missBody = await missRes.json();
    assert.equal(missBody.error, 'missing-facts');
    assert.deepEqual(missBody.missing, ['phone']);

    // Fill phone -> temporary publish blocked until acceptTerms: true
    await fetch(`${srv.controlUrl}/api/projects/${id}/facts`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ phone: '090 123-4567' }),
    });
    const termsRes = await fetch(`${srv.controlUrl}/api/projects/${id}/publish`, {
      method: 'POST', headers: hdr, body: JSON.stringify({}),
    });
    assert.equal(termsRes.status, 400);
    assert.equal((await termsRes.json()).error, 'terms-required');

    // Accept terms -> temporary publish succeeds with URL, claimUrl, and QR SVG
    const pubRes = await fetch(`${srv.controlUrl}/api/projects/${id}/publish`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ acceptTerms: true }),
    });
    assert.equal(pubRes.status, 200);
    const pubState = await pubRes.json();
    assert.equal(pubState.live.temporary, true);
    assert.match(pubState.live.claimUrl, /cloudflare\.com/);
    assert.match(pubState.live.qr, /^<svg\b/);
    assert.equal(await fs.readFile(store.dir(id, 'dist', 'index.html'), 'utf8').then((s) => s.includes('tel:0901234567')), true);

    // Recovery: simulate crash during working request/check with half-edited site/
    const s = await store.load(id);
    await fs.writeFile(store.dir(id, 'site', 'index.html'), '<!doctype html><html><body>HALF-EDITED</body></html>');
    s.requests.push({ id: 'dead', text: 'x', status: 'working' });
    s.check.status = 'running';
    s.publish = { status: 'working' };
    await store.save(s);

    const flow2 = new Flow({ store, agents: [agent], checkFn: mockCheck, publishMod: mockPublish });
    await flow2.recover();
    const rec = await flow2.getProject(id);
    assert.equal(rec.requests.at(-1).error, 'interrupted');
    assert.equal(rec.check.error, 'interrupted');
    assert.equal(rec.publish.error, 'interrupted');
    assert.ok(!(await fs.readFile(store.dir(id, 'site', 'index.html'), 'utf8')).includes('HALF-EDITED'));

    // Reject oversized wish/fact/request instead of silently truncating
    assert.equal((await fetch(`${srv.controlUrl}/api/projects`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ wish: 'a'.repeat(2005), lang: 'en' }),
    })).status, 400);
    assert.equal((await fetch(`${srv.controlUrl}/api/projects/${id}/facts`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ phone: '1'.repeat(2005) }),
    })).status, 400);
    assert.equal((await fetch(`${srv.controlUrl}/api/projects/${id}/requests`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ text: 'x'.repeat(4005) }),
    })).status, 400);

    // Intermediate junction/symlink inside site/ is rejected by realpath check
    const secretOutside = path.join(root, 'junction-target');
    await fs.mkdir(secretOutside, { recursive: true });
    await fs.writeFile(path.join(secretOutside, 'top.txt'), 'SECRET');
    const junc = store.dir(id, 'site', 'junc-mid');
    try {
      await fs.symlink(secretOutside, junc, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal((await fetch(`${srv.previewUrl}/site/${id}/junc-mid/top.txt`)).status, 403);
    } catch (e) {
      if (e.code !== 'EPERM') throw e;
    }

    // Stale flag is false right after check and flips when facts change
    assert.equal(afterCheck.check.stale, false);
    assert.equal(rec.check.stale, true);
    await fetch(`${srv.controlUrl}/api/projects/${id}/facts`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ phone: '0909999888' }),
    });
    const afterFact = await (await fetch(`${srv.controlUrl}/api/projects/${id}`, { headers: hdr })).json();
    assert.equal(afterFact.check.stale, true);

    // Publish rejects domestic leading-0 WhatsApp number on a wa.me page
    const sitePath = store.dir(id, 'site', 'index.html');
    const savedSite = await fs.readFile(sitePath, 'utf8');
    await fs.writeFile(sitePath, savedSite.replace('</body>', '<a href="https://wa.me/{{phone|wa}}">WA</a></body>'));
    await fetch(`${srv.controlUrl}/api/projects/${id}/facts`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ phone: '0901234567' }),
    });
    const badWaRes = await fetch(`${srv.controlUrl}/api/projects/${id}/publish`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ acceptTerms: true }),
    });
    assert.equal(badWaRes.status, 400);
    assert.equal((await badWaRes.json()).error, 'invalid-whatsapp');
    await fetch(`${srv.controlUrl}/api/projects/${id}/facts`, {
      method: 'PATCH', headers: hdr, body: JSON.stringify({ phone: '+84 901 234 567' }),
    });
    assert.equal((await fetch(`${srv.controlUrl}/api/projects/${id}/publish`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ acceptTerms: true }),
    })).status, 200);
    await fs.writeFile(sitePath, savedSite);

    // Mid-rename crash recovery: missing site/ with .site.old-* and .site.tmp-* left behind
    const crashDir = store.dir(id);
    await fs.rename(store.dir(id, 'site'), path.join(crashDir, '.site.old-99-1-aa'));
    await fs.cp(store.dir(id, 'versions', '1'), path.join(crashDir, '.site.tmp-99-1-aa'), { recursive: true });
    const flow3 = new Flow({ store, agents: [agent], checkFn: mockCheck, publishMod: mockPublish });
    await flow3.recover();
    assert.equal(await fs.lstat(store.dir(id, 'site', 'index.html')).then(() => true, () => false), true);
    assert.equal((await fs.readdir(crashDir)).some((n) => n.startsWith('.site.')), false);

    // Save failure during runCheck must not leak the per-project lock or leave check stuck as running
    const beforeCheckStatus = (await flow3.getProject(id)).check?.status;
    const origSave = store.save.bind(store);
    store.save = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    await assert.rejects(flow3.runCheck(id), /disk full/);
    store.save = origSave;
    assert.equal(flow3.isBusy(id), false);
    assert.equal((await flow3.getProject(id)).check?.status, beforeCheckStatus);

    // recover() and restoreVersion() both clear recoverError
    const recState = await flow3.getProject(id);
    recState.recoverError = 'rollback-failed';
    await store.save(recState);
    const flow4 = new Flow({ store, agents: [agent], checkFn: mockCheck, publishMod: mockPublish });
    await flow4.recover();
    assert.equal((await flow4.getProject(id)).recoverError, undefined);
    recState.recoverError = 'rollback-failed';
    await flow3.restoreVersion(id, 1);
    assert.equal((await flow3.getProject(id)).recoverError, undefined);

    // Concurrent launches of bin/clickmade.js on the same --dir leave only 1 instance running
    const { spawn } = await import('node:child_process');
    const cliRaceDir = path.join(root, 'cli-race');
    await fs.mkdir(cliRaceDir, { recursive: true });
    const startCli = (dir) => {
      const proc = spawn(process.execPath, [path.resolve('bin/clickmade.js'), '--no-open', '--dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d) => { out += d; });
      proc.stderr.on('data', (d) => { err += d; });
      return { proc, out: () => out, err: () => err };
    };
    const a1 = startCli(cliRaceDir);
    const a2 = startCli(cliRaceDir);
    try {
      await waitFor(() => (
        (a1.out().includes('Clickmade is running at ') && a2.out().includes('Clickmade is running at '))
        || ([a1, a2].some((x) => x.out().includes('Clickmade is running at ')) && [a1, a2].some((x) => x.proc.exitCode !== null))
      ), 25000);
      const winners = [a1, a2].filter((x) => x.out().includes('Clickmade is running at '));
      const losers = [a1, a2].filter((x) => !x.out().includes('Clickmade is running at '));
      assert.equal(winners.length, 1, `expected 1 winner, got ${winners.length}: ${a1.out()} | ${a2.out()} | err: ${a1.err()} | ${a2.err()}`);
      assert.equal(winners[0].proc.exitCode, null);
      assert.equal(losers.length, 1);
      assert.equal(losers[0].proc.exitCode, 0);
      assert.match(losers[0].out(), /Clickmade is already running at /);
    } finally {
      a1.proc.kill();
      a2.proc.kill();
    }

    // Stale lock whose PID belongs to another process does not block bin/clickmade.js startup
    const cliDir = path.join(root, 'cli-lock');
    await fs.mkdir(cliDir, { recursive: true });
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
    let cli;
    try {
      await fs.writeFile(path.join(cliDir, '.clickmade.lock'), JSON.stringify({ pid: unrelated.pid, url: 'http://127.0.0.1:9' }));
      cli = spawn(process.execPath, [path.resolve('bin/clickmade.js'), '--no-open', '--dir', cliDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      const cliOut = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => { cli.kill(); reject(new Error(`cli timeout: ${buf}`)); }, 10000);
        cli.stdout.on('data', (d) => {
          buf += d;
          if (buf.includes('Clickmade is running at')) { clearTimeout(timer); resolve(buf); }
        });
      });
      assert.match(cliOut, /Clickmade is running at http:\/\/127\.0\.0\.1:/);
    } finally {
      cli?.kill();
      unrelated.kill();
    }

    // Startup still succeeds when another handle holds .clickmade.lock open for reading
    const heldDir = path.join(root, 'cli-held');
    await fs.mkdir(heldDir, { recursive: true });
    const heldLock = path.join(heldDir, '.clickmade.lock');
    await fs.writeFile(heldLock, '{}');
    const reader = await fs.open(heldLock, 'r');
    let heldCli;
    try {
      heldCli = spawn(process.execPath, [path.resolve('bin/clickmade.js'), '--no-open', '--dir', heldDir], { stdio: ['ignore', 'pipe', 'pipe'] });
      const heldOut = await new Promise((resolve, reject) => {
        let buf = '';
        let errBuf = '';
        const timer = setTimeout(() => { heldCli.kill(); reject(new Error(`held lock timeout: ${buf} ${errBuf}`)); }, 15000);
        heldCli.stdout.on('data', (d) => {
          buf += d;
          if (buf.includes('Clickmade is running at')) { clearTimeout(timer); resolve(buf); }
        });
        heldCli.stderr.on('data', (d) => { errBuf += d; });
        heldCli.once('exit', (code) => {
          if (!buf.includes('Clickmade is running at')) { clearTimeout(timer); reject(new Error(`held lock exited ${code}: ${errBuf}`)); }
        });
      });
      assert.match(heldOut, /Clickmade is running at http:\/\/127\.0\.0\.1:/);
    } finally {
      heldCli?.kill();
      await reader.close().catch(() => {});
    }

    // Verify /api/cloudflare is separate from /api/doctor
    const doc = await (await fetch(`${srv.controlUrl}/api/doctor`, { headers: hdr })).json();
    assert.equal('cloudflare' in doc, false);
    const cf = await (await fetch(`${srv.controlUrl}/api/cloudflare`, { headers: hdr })).json();
    assert.equal(cf.signedIn, false);

    // Concurrent close() resolves promptly even with an active SSE stream
    const abortEvt = new AbortController();
    fetch(`${srv.controlUrl}/api/events`, { headers: { 'x-clickmade-token': srv.token }, signal: abortEvt.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    abortEvt.abort();
  } finally {
    flow.stopAll();
    const closedInTime = await Promise.race([
      srv.close().then(() => true),
      new Promise((r) => setTimeout(() => r(false), 3000)),
    ]);
    assert.equal(closedInTime, true, 'srv.close() should finish promptly');
  }
});
