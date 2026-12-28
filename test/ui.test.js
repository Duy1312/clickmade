import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Store } from '../src/store.js';
import { Flow } from '../src/flow.js';
import { createServers } from '../src/server.js';
import { openBrowser } from '../src/check.js';
import { qrSvg } from '../src/publish.js';

const AXE = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const temps = [];
const makeTemp = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clickmade-ui-'));
  temps.push(dir);
  return dir;
};
after(async () => {
  await Promise.all(temps.map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function makeUiStubAgent(dir) {
  const file = path.join(dir, 'ui-agent.mjs');
  await fs.writeFile(file, `
import fs from 'node:fs';
import path from 'node:path';
let prompt = '';
for await (const c of process.stdin) prompt += c;
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

if (prompt.includes('Plan three visually distinct')) {
  emit({ type: 'result', subtype: 'success', result: JSON.stringify({
    name: 'Tiệm bánh Mây',
    summary: 'Nhận đặt bánh sinh nhật qua Zalo.',
    facts: [
      { key: 'shop_name', label: 'Tên tiệm', example: 'Bánh Mây', required: true },
      { key: 'phone', label: 'Số điện thoại', example: '0901234567', required: true },
    ],
    directions: [
      { title: 'Sáng hiện đại', note: 'Sạch sẽ, dễ đọc', art: 'Light cards' },
      { title: 'Ấm áp thủ công', note: 'Nhẹ nhàng, gần gũi', art: 'Warm editorial' },
      { title: 'Nổi bật tương phản', note: 'Rõ ràng, dễ bấm', art: 'Bold dark' },
    ],
  }) });
} else if (prompt.includes('Build a complete, ready-to-use')) {
  const isB = prompt.includes('Ấm áp thủ công');
  const isC = prompt.includes('Nổi bật tương phản');
  const bg = isC ? '#1c1b22' : isB ? '#f7efe3' : '#f4f7f6';
  const fg = isC ? '#f7f7f7' : '#222222';
  const accent = isC ? '#e0a458' : isB ? '#9c2f3f' : '#1b5e4a';
  const btnFg = isC ? '#1c1b22' : '#ffffff';
  fs.writeFileSync(path.join(process.cwd(), 'index.html'), \`<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{{shop_name}}</title>
<style>body{margin:0;padding:24px;background:\${bg};color:\${fg};font:16px/1.5 system-ui,sans-serif}h1{font-size:32px;margin:0 0 12px}button{padding:12px 18px;border:0;border-radius:10px;background:\${accent};color:\${btnFg};font:600 16px system-ui,sans-serif;cursor:pointer}</style>
</head><body><h1 id="hero">{{shop_name}}</h1><p>Liên hệ: {{phone}}</p><button type="button" onclick="this.textContent='OK'">Đặt bánh</button></body></html>\`);
  emit({ type: 'result', subtype: 'success', result: 'Đã tạo xong mẫu.' });
} else if (prompt.includes('Requested change:')) {
  const cur = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  fs.writeFileSync(path.join(process.cwd(), 'index.html'), cur.replace('Đặt bánh', 'Gửi đơn Zalo'));
  emit({ type: 'result', subtype: 'success', result: 'Đã đổi tên nút đặt bánh.' });
} else if (prompt.includes('Fix every problem found')) {
  emit({ type: 'result', subtype: 'success', result: 'Đã sửa lỗi bố cục.' });
}
`);
  return { name: 'claude', file: process.execPath, args: [file] };
}

async function auditScreen(page, label, shotsDir) {
  const { scrollX, clipped } = await page.evaluate(() => {
    window.scrollTo(200, 0);
    const x = window.scrollX;
    window.scrollTo(0, 0);
    const bad = [...document.querySelectorAll('.card, header, main')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1.5)
      .map((el) => `${el.localName}.${el.className}:${Math.round(el.getBoundingClientRect().right)}>${window.innerWidth}`);
    return { scrollX: x, clipped: bad };
  });
  assert.equal(scrollX, 0, `${label}: horizontal overflow detected`);
  assert.deepEqual(clipped, [], `${label}: clipped elements: ${clipped.join(', ')}`);
  await page.addScriptTag({ path: AXE });
  const violations = await page.evaluate(async () => {
    const r = await axe.run(document, {
      runOnly: { type: 'rule', values: ['color-contrast', 'image-alt', 'label', 'button-name', 'link-name', 'document-title', 'html-has-lang'] },
      resultTypes: ['violations'],
    });
    return r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(' ')) }));
  });
  assert.deepEqual(violations, [], `${label} axe violations: ${JSON.stringify(violations)}`);
  if (shotsDir) {
    await page.screenshot({ path: path.join(shotsDir, `${label}.png`), fullPage: true });
  }
}

test('UI drives Wish -> Table -> Editor (pick iframe) -> Check -> Live across 1280 and 375 with EN/VI and 0 axe/console errors', async () => {
  const root = await makeTemp();
  const shotsDir = process.env.CLICKMADE_SAVE_UI_SHOTS || null;
  if (shotsDir) await fs.mkdir(shotsDir, { recursive: true });
  const agent = await makeUiStubAgent(root);
  const store = new Store(path.join(root, 'projects'));

  let round = 0;
  const mockCheck = async ({ outDir }) => {
    await fs.mkdir(outDir, { recursive: true });
    // Valid 1x1 PNG so <img> loads cleanly in Check UI.
    await fs.writeFile(
      path.join(outDir, '1.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
    );
    round++;
    if (round === 1) {
      return {
        found: [{ id: '1', kind: 'text-at-edge', view: 'phone', selector: 'h1', detail: 'Too close to left edge', shot: '1.png' }],
        tried: { buttons: 1, forms: 0, links: 0 },
        untested: [],
      };
    }
    return { found: [], tried: { buttons: 1, forms: 0, links: 0 }, untested: [] };
  };
  const mockPublish = {
    whoami: async () => ({ signedIn: false }),
    deploySite: async ({ id }) => ({
      url: `https://cm-${id}.demo.workers.dev`,
      temporary: true,
      claimUrl: 'https://dash.cloudflare.com/claim/ui-test',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
    qrSvg,
  };

  const flow = new Flow({ store, agents: [agent], checkFn: mockCheck, publishMod: mockPublish });
  const srv = await createServers({ flow, store });
  const browser = await openBrowser();
  const errors = [];

  try {
    const headRes = await fetch(srv.controlUrl);
    assert.match(headRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', bypassCSP: true });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

    await page.goto(srv.controlUrl, { waitUntil: 'load' });
    await page.locator('h1').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    await auditScreen(page, '1-wish-en-1280', shotsDir);

    // Switch to Vietnamese and test 375px layout on Wish screen
    await page.click('#lang-btn');
    await page.setViewportSize({ width: 375, height: 812 });
    await auditScreen(page, '1-wish-vi-375', shotsDir);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Start from first starter wish
    await page.locator('.starter-btn').first().click();
    await page.locator('form button[type="submit"]').click();

    // Wait for all 3 drafts to be ready on Table
    await page.waitForFunction(() => document.querySelectorAll('.draft-card .btn:not(.btn-secondary)').length === 3, null, { timeout: 15000 });
    await auditScreen(page, '2-table-vi-1280', shotsDir);

    // Fill facts live
    await page.fill('#fact-shop_name', 'Tiệm Mây');
    await page.fill('#fact-phone', '0901234567');
    await page.locator('#fact-phone').blur();
    await page.waitForTimeout(400);

    // Choose draft A -> Editor
    await page.locator('.draft-card .btn:not(.btn-secondary)').first().click();
    await page.waitForSelector('#change-input');

    // Click inside preview iframe to pick #hero element via pick.js without reloading iframe!
    let previewLoads = 0;
    page.on('request', (r) => {
      if (r.isNavigationRequest() && r.url().startsWith(srv.previewUrl)) previewLoads++;
    });
    const frame = page.frameLocator('.preview-frame-shell iframe');
    await frame.locator('#hero').waitFor({ state: 'visible' });
    previewLoads = 0;
    await frame.locator('#hero').click();
    await page.waitForSelector('.chip');
    assert.equal(previewLoads, 0, 'picking an element must not reload the preview iframe');
    assert.match(await page.locator('.chip').textContent(), /Tiệm Mây/);

    await page.fill('#change-input', 'Đổi tên nút thành Gửi đơn Zalo');
    await page.locator('.editor-grid form button[type="submit"]').click();
    await page.waitForFunction(() => document.body.textContent.includes('Đã đổi tên nút đặt bánh.'), null, { timeout: 15000 });
    await auditScreen(page, '3-edit-vi-1280', shotsDir);

    // Phone viewport Editor check
    await page.setViewportSize({ width: 375, height: 812 });
    await auditScreen(page, '3-edit-vi-375', shotsDir);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Check screen
    await page.locator('#step-nav button').nth(3).click();
    await page.getByRole('button', { name: /Bắt đầu kiểm tra/ }).click();
    await page.waitForFunction(() => document.body.textContent.includes('Ổn hết rồi'), null, { timeout: 15000 });
    await auditScreen(page, '4-check-vi-1280', shotsDir);

    // Live screen (temporary publish behind Terms checkbox, linking Cloudflare's exact terms URL)
    await page.locator('#step-nav button').nth(4).click();
    const termsLink = page.locator('a[href="https://www.cloudflare.com/terms/"]');
    await termsLink.waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.checkbox-row input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Đồng ý và đưa lên mạng/ }).click();
    await page.waitForSelector('.live-url', { timeout: 15000 });
    assert.ok(await page.locator('.qr-box svg').count() === 1);
    assert.match(await page.locator('.live-url').textContent(), /\.workers\.dev/);
    await auditScreen(page, '5-live-vi-1280', shotsDir);

    await page.setViewportSize({ width: 375, height: 812 });
    await auditScreen(page, '5-live-vi-375', shotsDir);

    // Back button from Live and brand logo from Edit must both return to the Wish screen.
    await page.locator('#step-nav button').nth(0).click();
    await page.locator('#wish-input').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#projects-section button').first().click();
    await page.locator('#change-input').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#brand-btn').click();
    await page.locator('#wish-input').waitFor({ state: 'visible', timeout: 5000 });

    assert.deepEqual(errors, [], `Browser errors: ${errors.join('\n')}`);
    await ctx.close();
  } finally {
    flow.stopAll();
    await browser.close();
    await srv.close();
  }
});

test('Live screen re-enables Publish after fixing an invalid WhatsApp number', async () => {
  const root = await makeTemp();
  const store = new Store(path.join(root, 'projects'));
  let deploys = 0;
  const mockPublish = {
    whoami: async () => {
      await new Promise((r) => setTimeout(r, 1200));
      return { signedIn: true, account: 'a@b.com' };
    },
    deploySite: async ({ id }) => {
      deploys++;
      return { url: `https://cm-${id}.demo.workers.dev`, temporary: false };
    },
    qrSvg,
  };
  const flow = new Flow({ store, agents: [{ name: 'claude', file: process.execPath, args: ['-e', '0'] }], publishMod: mockPublish });
  const s = await store.create({ wish: 'Guitar lessons', lang: 'en', agent: 'claude' });
  flow.states.set(s.id, s);
  s.phase = 'pick';
  s.brief = { name: 'Guitar', summary: 'Lessons', facts: [{ key: 'phone', label: 'WhatsApp', example: '+84 901 234 567', required: true }], directions: [{ title: 'A', note: 'a' }, { title: 'B', note: 'b' }, { title: 'C', note: 'c' }] };
  s.drafts.a = { status: 'ready' };
  await fs.writeFile(store.dir(s.id, 'drafts', 'a', 'index.html'), '<!doctype html><html lang="en"><title>G</title><body><a href="https://wa.me/{{phone|wa}}">WA</a></body></html>');
  await store.save(s);
  await flow.chooseDraft(s.id, 'a');

  const srv = await createServers({ flow, store });
  const browser = await openBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(srv.controlUrl, { waitUntil: 'load' });
    await page.getByRole('button', { name: 'Open', exact: true }).first().click();
    await page.locator('#step-nav button').nth(4).click();
    // Initially missing phone: type continuously while slow whoami finishes (1200ms) AND pause > 250ms.
    await page.locator('#fact-phone').waitFor({ state: 'visible' });
    await page.locator('#fact-phone').click();
    await page.keyboard.type('0901', { delay: 180 });
    await page.waitForTimeout(800);
    assert.equal(await page.locator('#fact-phone').count(), 1);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'fact-phone');
    await page.keyboard.type('234567', { delay: 40 });
    await page.locator('#fact-phone').blur();
    await page.waitForFunction(() => {
      const b = document.getElementById('publish-btn');
      return b && !b.disabled;
    }, null, { timeout: 5000 });
    const btn = page.getByRole('button', { name: 'Put online now' });
    // Trigger invalid-whatsapp error, then pause > 250ms while correcting it.
    await btn.click();
    await page.waitForFunction(() => document.getElementById('live-facts-title')?.textContent?.includes('WhatsApp'), null, { timeout: 5000 });
    await page.locator('#fact-phone').click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('+84 90', { delay: 40 });
    await page.waitForTimeout(700);
    assert.equal(await page.locator('#fact-phone').count(), 1);
    await page.keyboard.type('1 234 567', { delay: 40 });
    await page.locator('#fact-phone').blur();
    await page.waitForFunction(() => !document.getElementById('publish-btn')?.disabled, null, { timeout: 5000 });
    assert.equal(s.facts.phone, '+84 901 234 567');
    await btn.click();
    await page.waitForSelector('.live-url', { timeout: 10000 });
    assert.equal(deploys, 1);
  } finally {
    flow.stopAll();
    await browser.close();
    await srv.close();
  }
});

test('Wish input keeps text and focus when a slow doctor check finishes', async () => {
  const root = await makeTemp();
  const store = new Store(path.join(root, 'projects'));
  const flow = new Flow({ store, agents: [{ name: 'claude', file: process.execPath, args: ['-e', '0'] }] });
  flow.doctor = async () => {
    await new Promise((r) => setTimeout(r, 1200));
    return { agents: ['claude'], hasBrowser: true };
  };
  const srv = await createServers({ flow, store });
  const browser = await openBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(srv.controlUrl, { waitUntil: 'load' });
    await page.locator('#wish-input').click();
    const text = 'I want a page for my cake shop in Austin';
    await page.keyboard.type(text, { delay: 60 });
    await page.waitForFunction(() => !document.getElementById('doctor-agent-line')?.hidden, null, { timeout: 5000 });
    assert.equal(await page.locator('#wish-input').inputValue(), text);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'wish-input');
  } finally {
    flow.stopAll();
    await browser.close();
    await srv.close();
  }
});
