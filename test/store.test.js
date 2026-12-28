import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, slugify, inside, stripSymlinks } from '../src/store.js';
import { render, usedKeys, keysIn, missingFacts, invalidWhatsAppFacts, buildDist } from '../src/tokens.js';

const temps = [];
const temp = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clickmade-'));
  temps.push(dir);
  return dir;
};
test.after(async () => {
  await Promise.all(temps.map((d) => fs.rm(d, { recursive: true, force: true })));
});

test('slugs are plain ASCII, also for Vietnamese and for text without letters', () => {
  assert.equal(slugify('Tôi muốn trang nhận đặt bánh'), 'toi-muon-trang-nhan-dat-banh');
  assert.equal(slugify('Đồng hồ'), 'dong-ho');
  assert.equal(slugify('日本語'), 'site');
  assert.ok(!slugify('a'.repeat(31) + ' bcd').endsWith('-'));
});

test('inside() keeps paths in the folder', () => {
  const root = path.resolve('x');
  assert.equal(inside(root, 'a/b.html'), path.join(root, 'a', 'b.html'));
  assert.equal(inside(root, '../x2/b'), null);
  assert.equal(inside(root, path.resolve('elsewhere')), null);
});

test('facts are escaped, digits are cleaned, missing ones show their label', () => {
  const html = '<h1>{{shop}}</h1><a href="tel:{{phone|digits}}">{{ phone }}</a><p>{{hours}}</p>';
  assert.deepEqual(usedKeys(html), ['shop', 'phone', 'hours']);
  assert.equal(
    render(html, { shop: '<b>"Mây"</b>', phone: '090 123-45', hours: '  ' }, (k) => `[${k}]`),
    '<h1>&lt;b&gt;&quot;Mây&quot;&lt;/b&gt;</h1><a href="tel:09012345">090 123-45</a><p>[hours]</p>',
  );
  assert.equal(render('{{constructor}}', {}, () => 'none'), 'none');
  assert.equal(render('<a href="tel:{{p|digits}}"><a href="tel:{{p|tel}}">', { p: '+84 901 234 567' }, (k) => k), '<a href="tel:+84901234567"><a href="tel:+84901234567">');
  assert.equal(render('<a href="https://wa.me/{{p|wa}}"><a href="https://wa.me/{{p|wa}}">', { p: '0084 901 234 567' }, (k) => k), '<a href="https://wa.me/84901234567"><a href="https://wa.me/84901234567">');
  assert.equal(render('<a href="https://wa.me/{{p|digits}}">', { p: '+84 901 234 567' }, (k) => k), '<a href="https://wa.me/84901234567">');
});

test('invalidWhatsAppFacts rejects domestic leading-0 numbers and buildDist enforces it', async () => {
  const dir = await temp();
  await fs.mkdir(path.join(dir, 'site'), { recursive: true });
  await fs.writeFile(path.join(dir, 'site/index.html'), '<a href="https://wa.me/{{wa|wa}}">Chat</a>');
  assert.deepEqual(await invalidWhatsAppFacts(path.join(dir, 'site'), { wa: '0901 234 567' }), ['wa']);
  assert.deepEqual(await invalidWhatsAppFacts(path.join(dir, 'site'), { wa: '+84 901 234 567' }), []);
  assert.deepEqual(await invalidWhatsAppFacts(path.join(dir, 'site'), { wa: '0084 901 234 567' }), []);
  await assert.rejects(buildDist(path.join(dir, 'site'), path.join(dir, 'dist'), { wa: '0901 234 567' }), /whatsapp/);
  await buildDist(path.join(dir, 'site'), path.join(dir, 'dist'), { wa: '+84 901 234 567' });
  assert.match(await fs.readFile(path.join(dir, 'dist/index.html'), 'utf8'), /wa\.me\/84901234567/);
  // Also catch JS-built wa.me links reading data-* with |digits.
  await fs.writeFile(path.join(dir, 'site/index.html'), '<form data-phone="{{phone|digits}}"></form><script>const u="https://wa.me/"+document.querySelector("form").dataset.phone;</script>');
  assert.deepEqual(await invalidWhatsAppFacts(path.join(dir, 'site'), { phone: '0901234567' }), ['phone']);
  assert.deepEqual(await invalidWhatsAppFacts(path.join(dir, 'site'), { phone: '+84 901 234 567' }), []);
  // Domestic Zalo number alongside valid WhatsApp must NOT be rejected.
  await fs.writeFile(path.join(dir, 'site/index.html'), '<button data-wa="{{whatsapp|wa}}" data-zalo="{{zalo|digits}}"></button><script>open("https://wa.me/"+d.wa);open("https://zalo.me/"+d.zalo);</script>');
  assert.deepEqual(await invalidWhatsAppFacts(path.join(dir, 'site'), { whatsapp: '+84 901 234 567', zalo: '0901 234 567' }), []);
});

test('dist has no tokens left and refuses missing facts', async () => {
  const dir = await temp();
  await fs.mkdir(path.join(dir, 'site/sub'), { recursive: true });
  await fs.writeFile(path.join(dir, 'site/index.html'), '{{shop}}');
  await fs.writeFile(path.join(dir, 'site/sub/b.html'), '{{phone}}');
  assert.deepEqual((await keysIn(path.join(dir, 'site'))).sort(), ['phone', 'shop']);
  assert.deepEqual((await missingFacts(path.join(dir, 'site'), { shop: 'A', phone: '  ' })), ['phone']);
  assert.deepEqual((await missingFacts(path.join(dir, 'site'), { shop: 'A', phone: '1' })), []);
  await assert.rejects(buildDist(path.join(dir, 'site'), path.join(dir, 'dist'), { shop: 'A' }), /phone/);
  await buildDist(path.join(dir, 'site'), path.join(dir, 'dist'), { shop: 'A', phone: '1' });
  assert.equal(await fs.readFile(path.join(dir, 'dist/sub/b.html'), 'utf8'), '1');
});

test('stripSymlinks removes symbolic links and junctions without touching target', async (t) => {
  const dir = await temp();
  const outside = await temp();
  const targetDir = path.join(outside, 'secret');
  await fs.mkdir(targetDir, { recursive: true });
  await fs.writeFile(path.join(targetDir, 'index.html'), 'secret');
  const siteDir = path.join(dir, 'site');
  await fs.mkdir(siteDir, { recursive: true });
  await fs.writeFile(path.join(siteDir, 'index.html'), 'ok');
  const linkDir = path.join(siteDir, 'leak-dir');
  try {
    await fs.symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('symlinks not permitted');
    throw e;
  }
  let fileLinkCreated = false;
  try {
    await fs.symlink(path.join(targetDir, 'index.html'), path.join(siteDir, 'leak.html'));
    fileLinkCreated = true;
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
  }
  await stripSymlinks(siteDir);
  assert.equal(await fs.readFile(path.join(siteDir, 'index.html'), 'utf8'), 'ok');
  assert.equal(await fs.readFile(path.join(targetDir, 'index.html'), 'utf8'), 'secret');
  await assert.rejects(fs.lstat(linkDir), { code: 'ENOENT' });
  if (fileLinkCreated) await assert.rejects(fs.lstat(path.join(siteDir, 'leak.html')), { code: 'ENOENT' });
});

test('versions can be restored and the state survives a reload', async () => {
  const store = new Store(await temp());
  const s = await store.create({ wish: 'Cake shop', lang: 'en', agent: 'claude' });
  const page = store.dir(s.id, 'site', 'index.html');
  await fs.mkdir(store.dir(s.id, 'site'));
  await fs.writeFile(page, 'one');
  await store.snapshot(s, 'first');
  await fs.writeFile(page, 'two');
  await store.snapshot(s, 'second');
  await store.restore(s, 1);
  assert.equal(await fs.readFile(page, 'utf8'), 'one');
  assert.equal(await store.snapshot(s, 'third'), 3);
  await Promise.all([store.save(s), store.save(s), store.save(s)]);
  assert.deepEqual(await store.load(s.id), s);
  assert.equal((await store.list()).length, 1);
  assert.throws(() => store.dir('../etc'), /bad project id/);
});
