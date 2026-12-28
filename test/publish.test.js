import test from 'node:test';
import assert from 'node:assert/strict';
import {
  workerName,
  parseWhoami,
  parseWranglerDeploy,
  publishErrorCode,
  deploySite,
  deleteSite,
  qrSvg,
} from '../src/publish.js';
import { parseBrief, briefPrompt, draftPrompt, changePrompt, repairPrompt } from '../src/prompts.js';

test('workerName produces valid lowercase Wrangler names within 56 chars', () => {
  assert.equal(workerName('toi-muon-trang-ab12'), 'cm-toi-muon-trang-ab12');
  assert.equal(workerName('A'.repeat(90)), `cm-${'a'.repeat(53)}`);
  assert.ok(!workerName('foo---' + 'a'.repeat(60)).endsWith('-'));
  assert.equal(workerName('!!!'), 'cm-site');
});

test('parseWhoami handles signed-in and signed-out Wrangler 4 output', () => {
  const signedIn = `
 ⛅️ wrangler 4.177.0
👋 You are logged in with an OAuth Token, associated with the email owner@example.com.
┌──────────────────────────────┬──────────────────────────────────┐
│ owner@example.com's Account  │ d402eb76b731d533cac3767d9b570687 │
└──────────────────────────────┴──────────────────────────────────┘`;
  assert.deepEqual(parseWhoami(signedIn), { signedIn: true, account: 'owner@example.com' });
  assert.deepEqual(parseWhoami('You are not authenticated. Please run `wrangler login`.'), { signedIn: false });
});

test('parseWranglerDeploy extracts signed-in URL and temporary claim URL on stderr', () => {
  const now = Date.parse('2026-12-28T10:00:00.000Z');
  const signedInOut = `
Uploaded cm-cake-ab12 (2.11 sec)
Deployed cm-cake-ab12 triggers (0.85 sec)
  https://cm-cake-ab12.my-sub.workers.dev
Current Version ID: 1234-5678`;
  assert.deepEqual(parseWranglerDeploy(signedInOut, '', now), {
    url: 'https://cm-cake-ab12.my-sub.workers.dev',
    temporary: false,
  });

  const tempStderr = `\x1b[32mTemporary account ready:\x1b[0m
  Account: temp-12345 (created)
  Claim within: 60 minutes
  Claim URL: https://dash.cloudflare.com/claim/secret-token-abc`;
  const tempStdout = `Deployed cm-cake-ab12\n  https://cm-cake-ab12.temp-12345.workers.dev`;
  assert.deepEqual(parseWranglerDeploy(tempStdout, tempStderr, now), {
    url: 'https://cm-cake-ab12.temp-12345.workers.dev',
    temporary: true,
    claimUrl: 'https://dash.cloudflare.com/claim/secret-token-abc',
    expiresAt: '2026-12-28T11:00:00.000Z',
  });

  const reused = parseWranglerDeploy(
    tempStdout,
    'Temporary account ready:\n  Account: temp-12345 (reused)\n  Claim within: 42 minutes\n  Claim URL: https://dash.cloudflare.com/claim/xyz',
    now,
  );
  assert.equal(reused.expiresAt, '2026-12-28T10:42:00.000Z');
  assert.equal(reused.temporary, true);
});

test('deploySite passes --temporary only when asked and redacts claim URLs on errors', async () => {
  const seen = [];
  const res = await deploySite({
    distDir: '/p/dist',
    projectDir: '/p',
    id: 'cake-ab12',
    temporary: true,
    run: async (args) => {
      seen.push(args);
      return {
        code: 0,
        stdout: 'https://cm-cake-ab12.demo.workers.dev',
        stderr: 'Temporary account ready:\nClaim within: 60 minutes\nClaim URL: https://dash.cloudflare.com/claim/tok',
      };
    },
  });
  assert.equal(res.temporary, true);
  assert.ok(seen[0].includes('--temporary'));
  assert.ok(seen[0].includes('--yes'));
  assert.ok(seen[0].includes('--no-autoconfig'));

  await assert.rejects(
    deploySite({
      distDir: '/p/dist',
      projectDir: '/p',
      id: 'cake-ab12',
      run: async () => ({
        code: 1,
        stdout: '',
        stderr: 'Claim URL: https://dash.cloudflare.com/claim/must-hide\nfetch failed ENOTFOUND api.cloudflare.com',
      }),
    }),
    (err) => {
      assert.equal(err.code, 'offline');
      assert.ok(!err.message.includes('must-hide'));
      assert.ok(err.message.includes('[redacted]'));
      return true;
    },
  );

  assert.equal(publishErrorCode('Authentication error [code: 10000]'), 'not-signed-in');
  assert.equal(publishErrorCode('Too many requests 429'), 'quota');
  assert.equal(publishErrorCode('Uploaded 401 files\nError: script too large'), 'unknown');
  assert.equal(publishErrorCode('You need a workers.dev subdomain. account 1000012'), 'unknown');
  assert.equal(publishErrorCode('Neuron network icon.svg failed'), 'unknown');
  assert.deepEqual(
    await deleteSite({
      id: 'cake-ab12',
      projectDir: '/p',
      run: async (args) => {
        assert.ok(args.includes('delete') && args.includes('cm-cake-ab12') && args.includes('--force'));
        return { code: 0, stdout: 'Deleted', stderr: '' };
      },
    }),
    { deleted: true, name: 'cm-cake-ab12' },
  );
});

test('qrSvg produces a scalable SVG', () => {
  const svg = qrSvg('https://cm-cake-ab12.demo.workers.dev');
  assert.match(svg, /^<svg\b/);
  assert.match(svg, /viewBox=/);
  assert.match(svg, /<\/svg>$/);
});

test('parseBrief validates JSON fences, 3 directions, and fact keys', () => {
  const raw = 'Here is your plan:\n```json\n' + JSON.stringify({
    name: 'Tiệm bánh Mây',
    summary: 'Nhận đặt bánh sinh nhật qua Zalo.',
    facts: [
      { key: 'shop_name', label: 'Tên tiệm', example: 'Bánh Mây', required: true },
      { key: 'shop_name', label: 'Duplicate', example: 'x' },
      { key: 'Bad-Key!', label: 'Invalid' },
      { key: 'phone', label: 'Số điện thoại', example: '0901234567' },
    ],
    directions: [
      { title: 'A', note: 'Clean', art: 'Sans cards' },
      { title: 'B', note: 'Warm', art: 'Serif cake SVG' },
      { title: 'C', note: 'Bold', art: 'Dark high contrast' },
    ],
  }) + '\n```';
  const brief = parseBrief(raw);
  assert.equal(brief.name, 'Tiệm bánh Mây');
  assert.equal(brief.facts.length, 2);
  assert.deepEqual(brief.facts.map((f) => f.key), ['shop_name', 'phone']);
  assert.equal(brief.facts[1].required, true);
  assert.throws(() => parseBrief('not json'), /JSON/);
  assert.throws(() => parseBrief(JSON.stringify({ name: 'A', summary: 'B', facts: [], directions: [{ title: '1', note: 'n', art: 'a' }] })), /3 directions/);

  assert.match(briefPrompt({ wish: 'bánh', lang: 'vi', retryError: 'bad json' }), /bad json/);
  const dp = draftPrompt({ wish: 'bánh', lang: 'vi', brief, direction: brief.directions[0] });
  assert.match(dp, /data-wa=/);
  assert.match(dp, /data-zalo=/);
  assert.match(dp, /\{\{shop_name\}\}/);
  const cp = changePrompt({ wish: 'bánh', lang: 'vi', request: { text: 'Đổi màu', target: { tag: 'h1', selector: 'h1', text: 'Hi', html: '<h1>Hi</h1>' }, picture: 'cake.png' } });
  assert.match(cp, /uploads\/cake\.png/);
  assert.match(repairPrompt({ wish: 'bánh', lang: 'en', findings: [{ view: 'phone', kind: 'text-at-edge', selector: 'h1', detail: 'too close' }] }), /text-at-edge/);
});
