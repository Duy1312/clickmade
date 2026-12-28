import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { strangerTest, openBrowser } from '../src/check.js';

const page = (body, { head = '<title>Shop</title>', lang = ' lang="en"' } = {}) => `<!doctype html><html${lang}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width">${head}<style>body{margin:0;padding:24px;font:16px/1.5 Arial,sans-serif;color:#222;background:#fff}</style></head><body>${body}</body></html>`;

// One fault per page.
const FAULTS = {
  'page-error': page('<p>Hello there</p><script>null.x</script>'),
  'sideways-scroll': page('<div style="width:1500px;background:#eee">A very wide part</div>'),
  'text-at-edge': page('<div style="margin:0 -24px"><h1>Flush heading that is <em>long enough</em> to wrap</h1></div>'),
  'tiny-text': page('<p style="font-size:9px">Small print</p>'),
  'broken-picture': page('<img src="none.png" alt="Cake" width="80" height="80">'),
  'dead-link': page('<a href="#menu">Menu</a>'),
  'wa-dead-link': page('<a href="https://wa.me/0901234567">WhatsApp</a>'),
  'dead-button': page('<button type="button">Order now</button>'),
  'covered-button': page('<button type="button" onclick="this.textContent=1">Order now</button><div style="position:absolute;inset:0"></div>'),
  'dead-form': page('<form><label>Name <input name="n" required></label><button>Send</button></form>'),
  'low-contrast': page('<p style="color:#ccc">Hard to read</p>'),
  'no-alt': page('<img src="ok.svg" width="60" height="60">'),
  'no-label': page('<input type="text" name="q">'),
  'no-name': page('<button type="button" onclick="this.dataset.x=1"></button>'),
  'no-title': page('<p>Hello</p>', { head: '' }),
  'no-lang': page('<p>Hello</p>', { lang: '' }),
};

// Things that look like faults and are not.
const CLEAN = page(`
<a class="sr" href="#main" style="position:absolute;width:1px;height:1px;overflow:hidden">Skip</a>
<nav><a href="#main">Go to the order part</a> <a href="#top">Top</a> <a href="#50%off">Sale</a> <a href="tel:0901234567">Call us</a> <a href="https://wa.me/84901234567">WhatsApp</a> <a href="https://wa.me/50%off">WA promo</a> <a href="https://wa.me/?text=Hello">Share WA</a> <a href="https://wa.me/message/ABCDEFGH12345">WA msg</a> <a href="https://wa.me/[Phone]">WA pending</a></nav><span id="50%off">Off</span>
<div role="group" id="filter"><button type="button" class="on" onclick="pick(this)">All</button> <button type="button" onclick="pick(this)">Cakes</button></div>
<button type="button" onclick="document.getElementById('n').textContent=''">Clear</button> <button type="button" onclick="document.getElementById('n').textContent='1'">Add</button> <b id="n"></b>
<button type="button" onclick="open('https://zalo.me/1')">Chat</button>
<button type="button" onclick="navigator.clipboard.writeText('x')">Copy</button>
<button type="button" onclick="alert('hi')">Hello</button>
<button type="button" onclick="localStorage.x=Math.random();localStorage.setItem('y','1')">Save</button>
<button type="button" onclick="const c=document.querySelector('canvas').getContext('2d');c.fillStyle='#070';c.fillRect(0,0,50,50)">Draw</button><canvas width="60" height="60"></canvas>
<button type="button" onclick="location.href='https://example.com/pay'">Pay elsewhere</button>
<button type="button" onclick="location.href='tel:0901234567'">Call now</button>
<button type="button" onclick="const a=document.createElement('a');a.href='mailto:a@b.co';a.click()">Email us</button>
<button type="button" disabled>Sold out</button>
<details><summary>More</summary><p>Details here</p></details>
<div style="overflow:hidden;margin:0 -24px"><p style="white-space:nowrap;width:3000px;margin:0">Fresh bread every day and a long moving line that leaves the screen on purpose and goes on</p></div>
<p id="clock">0</p>
<form id="main" onsubmit="event.preventDefault();open('https://zalo.me/1?text=x');document.getElementById('r').textContent='Zalo is open'">
<label>Name <input name="n" required></label><label>Phone <input name="p" type="tel" pattern="[0-9]{10}" required></label>
<label>Day <input type="date" name="d" required></label><label>Size <select name="s" required><option value="">Choose</option><option>20 cm</option></select></label>
<button>Write the order in Zalo</button><p id="r" role="status"></p></form>
<form id="mail" onsubmit="event.preventDefault();location.href='mailto:a@b.co?subject=x&body='+encodeURIComponent(this.m.value)">
<label>Note <input name="m" required></label><button>Send by email</button></form>
<p>Bánh sinh nhật → ★ 🎂 日本語</p><img src="ok.svg" alt="Cake" width="60" height="60">
<script>
function pick(b){if(b.className==='on')return;document.querySelectorAll('#filter button').forEach(x=>x.className='');b.className='on'}
setInterval(()=>{document.getElementById('clock').textContent=Date.now()},100)
</script>`);

let server, base, out, browser;
before(async () => {
  browser = await openBrowser();
  out = await fs.mkdtemp(path.join(os.tmpdir(), 'clickmade-check-'));
  server = http.createServer(async (req, res) => {
    const name = new URL(req.url, 'http://x').pathname.slice(1);
    if (name.endsWith('ok.svg')) return res.setHeader('content-type', 'image/svg+xml').end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>');
    if (name.endsWith('favicon.ico')) return res.writeHead(204).end();
    const html = name === 'clean/' ? CLEAN
      : name === 'tiny-more/' ? page(Array.from({ length: 8 }, (_, i) => `<p style="font-size:9px">Small ${i}</p>`).join(''))
      : name === 'spike-a/' ? await fs.readFile('E:/agentpage-spike/a/index.html', 'utf8')
      : name === 'spike-c/' ? await fs.readFile('E:/agentpage-spike/c/index.html', 'utf8')
      : FAULTS[name.replace('/', '')];
    if (!html) return res.writeHead(404).end();
    res.setHeader('content-type', 'text/html; charset=utf-8').end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await browser?.close();
  server?.close();
  if (out) await fs.rm(out, { recursive: true, force: true });
});

const run = (name) => strangerTest({ url: `${base}/${name}/`, outDir: path.join(out, name), browser });

test('a page without faults gives no findings', async () => {
  const r = await run('clean');
  assert.deepEqual(r.found, []);
  assert.deepEqual(r.untested, []);
  assert.equal(r.tried.forms, 2);
  assert.ok(r.tried.buttons >= 12, `${r.tried.buttons} buttons`);
});

test('every kind of fault is found, and nothing else on that page', { concurrency: 5 }, async (t) => {
  await Promise.all(Object.keys(FAULTS).map((kind) => t.test(kind, async () => {
    const expected = kind === 'wa-dead-link' ? 'dead-link' : kind;
    const { found } = await run(kind);
    const kinds = [...new Set(found.map((f) => f.kind))];
    const also = { 'broken-picture': ['page-error'] }[kind] ?? [];
    assert.deepEqual(kinds.filter((k) => !also.includes(k)), [expected], JSON.stringify(found));
    const pictured = found.find((f) => f.kind === expected && f.selector);
    if (pictured && !['no-title', 'no-lang'].includes(kind)) assert.ok((await fs.stat(path.join(out, kind, pictured.shot))).size > 1000);
    if (kind === 'text-at-edge') assert.equal(found.filter((f) => f.kind === 'text-at-edge').length, 1, `should deduplicate parent/child: ${JSON.stringify(found)}`);
  })));
});

test('dedupe reports overflow count in more', async () => {
  const r = await run('tiny-more');
  assert.equal(r.found.filter((f) => f.kind === 'tiny-text').length, 5);
  assert.equal(r.more['tiny-text'], 3);
});

const hasSpike = fsSync.existsSync('E:/agentpage-spike/a/index.html') && fsSync.existsSync('E:/agentpage-spike/c/index.html');
test('spike draft A reports text-at-edge and spike draft C passes clean', { skip: !hasSpike }, async () => {
  const [ra, rc] = await Promise.all([run('spike-a'), run('spike-c')]);
  const aEdge = ra.found.filter((f) => f.kind === 'text-at-edge');
  assert.ok(aEdge.length >= 1, `expected text-at-edge on spike A, got ${JSON.stringify(ra.found)}`);
  assert.ok(!aEdge.some((f) => f.selector?.endsWith('> em')), `child em should deduplicate into parent h1: ${JSON.stringify(aEdge)}`);
  assert.deepEqual(rc.found, []);
});
