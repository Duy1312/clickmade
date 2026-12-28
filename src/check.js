// The stranger test: open the site in a real browser, on a phone and a computer, and use everything once.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const AXE = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
const CSSPATH = fileURLToPath(new URL('../ui/csspath.js', import.meta.url));
const VIEWS = [
  { view: 'phone', viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true },
  { view: 'desktop', viewport: { width: 1280, height: 800 } },
];
const AXE_RULES = {
  'color-contrast': 'low-contrast', 'image-alt': 'no-alt', label: 'no-label', 'button-name': 'no-name',
  'link-name': 'no-name', 'document-title': 'no-title', 'html-has-lang': 'no-lang',
};
const CLICKABLE = 'button, [role="button"], summary, input[type="button"], input[type="reset"], a[href="#"], a[onclick]:not([href])';
const MAX_CLICKS = 40, MAX_FORMS = 5, MAX_PER_KIND = 5, MAX_SHOTS = 14, SETTLE = 700, WORKERS = 3;

/**
 * @returns {Promise<{found: Finding[], tried: {buttons: number, forms: number, links: number}, untested: string[]}>}
 * @typedef {{id: string, kind: string, view: 'phone'|'desktop', selector?: string, detail: string, shot?: string}} Finding
 */
export async function strangerTest({ url, outDir, onProgress, signal, browser: shared }) {
  await fs.mkdir(outDir, { recursive: true });
  const browser = shared ?? await openBrowser();
  const stop = () => shared ? undefined : browser.close().catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const found = [], tried = { buttons: 0, forms: 0, links: 0 }, untested = [], used = new Set();
    onProgress?.('look');
    for (const r of await Promise.all(VIEWS.map((device) => withVisit(browser, device, url, async (visit) => ({ found: await look(visit), links: visit.links }))))) {
      found.push(...r.found);
      tried.links = Math.max(tried.links, r.links);
    }
    for (const device of VIEWS) {
      onProgress?.(device.view);
      const { jobs, skipped } = await withVisit(browser, device, url, (visit) => listJobs(visit, used));
      untested.push(...skipped);
      await Promise.all(Array.from({ length: Math.min(WORKERS, jobs.length) }, () => withVisit(browser, device, url, async (visit) => {
        for (let job = jobs.shift(); job; job = jobs.shift()) {
          const r = await (job.form ? tryForm(visit, job) : tryButton(visit, job));
          if (r === 'untested') untested.push(job.text);
          else if (r) tried[job.form ? 'forms' : 'buttons']++;
          if (r?.kind) found.push({ ...r, view: device.view, order: job.order });
        }
      })));
    }
    found.sort((x, y) => (x.order ?? 0) - (y.order ?? 0));
    for (const f of found) delete f.order;
    const { found: unique, more } = dedupe(found);
    await takeShots(browser, url, unique, outDir);
    return { found: unique, more, tried, untested: [...new Set(untested)] };
  } catch (e) {
    if (signal?.aborted) throw Object.assign(new Error('stopped'), { code: 'interrupted' });
    throw e;
  } finally {
    signal?.removeEventListener('abort', stop);
    await stop();
  }
}

export async function openBrowser() {
  for (const channel of ['chrome', 'msedge', 'chromium']) {
    try { return await chromium.launch({ channel }); } catch { /* try the next one */ }
  }
  throw Object.assign(new Error('Chrome or Edge is needed'), { code: 'no-browser' });
}

/** A context whose way out is closed: other sites are noted, not opened. */
async function newVisit(browser, { view, ...device }, url) {
  const context = await browser.newContext({ ...device, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const origin = new URL(url).origin;
  const visit = { context, view, url, origin, errors: [], left: 0, links: 0, navigated: [] };
  await context.addInitScript({ path: CSSPATH });
  await context.addInitScript(watchPage);
  await context.route('**/*', (route) => {
    const request = route.request();
    if (!request.isNavigationRequest()) return route.continue();
    const target = new URL(request.url());
    if (target.origin === origin) {
      if (request.frame().parentFrame() === null) visit.navigated.push(request.url());
      return route.continue();
    }
    if (request.frame().parentFrame() !== null) return route.continue(); // an embedded map or video
    visit.left++;
    return route.fulfill({ status: 204 }); // the browser stays on the page
  });
  return visit;
}

async function withVisit(browser, device, url, work) {
  const visit = await newVisit(browser, device, url);
  try { return await work(visit); } finally { await visit.context.close(); }
}

/** Open the page as a new visitor. */
async function open(visit) {
  await visit.page?.close();
  const page = visit.page = await visit.context.newPage();
  visit.errors = [];
  visit.left = 0;
  visit.happened = 0;
  page.on('pageerror', (e) => visit.errors.push(String(e.message ?? e).split('\n')[0]));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) visit.errors.push(m.text().split('\n')[0]);
  });
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().startsWith(visit.origin)) visit.errors.push(`missing file: ${new URL(r.url()).pathname.split('/').pop()}`);
  });
  page.on('dialog', (d) => { visit.happened++; d.accept('1').catch(() => {}); });
  page.on('download', () => { visit.happened++; });
  await page.goto(visit.url, { waitUntil: 'load', timeout: 30000 });
  visit.navigated = [];
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 4000))]));
  return page;
}

// Runs in the page before its own scripts: counts everything that leaves no mark in the document.
function watchPage() {
  const seen = window.__cm = { count: 0 };
  const note = () => { seen.count++; };
  window.open = () => { note(); return { closed: false, focus() {}, close() {}, location: {} }; };
  const wrap = (obj, name, result) => { if (obj?.[name]) obj[name] = function (...a) { note(); return result ? result() : undefined; }; };
  try { wrap(Object.getPrototypeOf(navigator.clipboard ?? {}), 'writeText', () => Promise.resolve()); } catch {}
  try { navigator.share = () => { note(); return Promise.resolve(); }; } catch {}
  window.print = note;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { note(); return play.call(this); };
  const anchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (...a) {
    const href = (this.getAttribute('href') || '').trim();
    if (href && href !== '#' && !href.startsWith('#')) note();
    return anchorClick.apply(this, a);
  };
  if (window.navigation?.addEventListener) {
    window.navigation.addEventListener('navigate', (e) => {
      try {
        const target = new URL(e.destination.url);
        if (!/^(https?:|about:|blob:|data:)$/i.test(target.protocol) || target.origin !== location.origin) {
          note();
          if (!/^(https?:|about:|blob:|data:)$/i.test(target.protocol)) e.preventDefault();
        }
      } catch {}
    });
  }
  const sound = window.AudioScheduledSourceNode?.prototype;
  if (sound) { const start = sound.start; sound.start = function (...a) { note(); return start.apply(this, a); }; }
  for (const name of ['setItem', 'removeItem', 'clear']) {
    const old = Storage.prototype[name];
    Storage.prototype[name] = function (...a) { note(); return old.apply(this, a); };
  }
}

/** Everything that can be seen without touching the page. */
async function look(visit) {
  const page = await open(visit);
  // Scroll through once so that parts that appear on scroll are there.
  await page.evaluate(async () => {
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, 20000); y += innerHeight * 0.7) {
      scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 60));
    }
    scrollTo(0, 0);
    await new Promise((r) => setTimeout(r, 400));
    for (const a of document.getAnimations()) { try { a.finish(); } catch { a.pause(); } }
  });
  const found = [...new Set(visit.errors)].map((detail) => ({ kind: 'page-error', detail }));
  const seen = await page.evaluate(inspect, visit.view);
  visit.links = seen.links;
  found.push(...seen.found, ...await mixedFonts(page));
  await page.addScriptTag({ path: AXE });
  const violations = await page.evaluate(async (rules) => {
    const r = await axe.run(document, { runOnly: { type: 'rule', values: rules }, resultTypes: ['violations'] });
    return r.violations.flatMap((v) => v.nodes.map((n) => {
      const el = document.querySelector(n.target[0]);
      const d = n.any[0]?.data;
      return {
        rule: v.id, selector: el ? __cmPath(el) : undefined,
        text: (el?.innerText || el?.getAttribute('src') || el?.getAttribute('name') || '').trim().slice(0, 80),
        note: d?.contrastRatio ? `contrast ${d.contrastRatio}, needs ${d.expectedContrastRatio} (${d.fgColor} on ${d.bgColor})` : v.help,
      };
    }));
  }, Object.keys(AXE_RULES));
  for (const v of violations) found.push({ kind: AXE_RULES[v.rule], selector: v.selector, detail: [v.text && `"${v.text}"`, v.note].filter(Boolean).join(': ') });
  return found.map((f) => ({ ...f, view: visit.view }));
}

function inspect(view) {
  const found = [];
  const add = (kind, el, detail) => found.push({ kind, selector: el ? __cmPath(el) : undefined, detail });
  const words = (el) => (el.innerText || el.getAttribute('alt') || el.localName).trim().replace(/\s+/g, ' ').slice(0, 80);
  const visible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const clipsX = (el) => ['hidden', 'clip', 'auto', 'scroll'].includes(getComputedStyle(el).overflowX);
  const inClip = (el) => {
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) if (clipsX(p)) return true;
    return false;
  };

  // Sideways scroll: ask the page to move, so that hidden overflow does not count.
  scrollTo(200, 0);
  if (scrollX > 1) {
    scrollTo(0, 0);
    const wide = [...document.body.querySelectorAll('*')].filter((el) => visible(el) && el.getBoundingClientRect().right > innerWidth + 1 && !inClip(el));
    const el = wide.find((e) => !wide.includes(e.parentElement)) ?? document.body;
    add('sideways-scroll', el, `"${words(el)}" ends at ${Math.round(el.getBoundingClientRect().right)} px on a ${innerWidth} px wide screen`);
  }
  scrollTo(0, 0);

  const edge = new Set(), tiny = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!/[\p{L}\p{N}]{2}/u.test(node.data) || !el || el.closest('svg, script, style, noscript, template, [aria-hidden="true"], select, textarea')) continue;
    if (!visible(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 3 && r.height > 3);
    if (!rects.length) continue;
    const box = el.getBoundingClientRect();
    if (box.width <= 2 || box.height <= 2) continue; // text for screen readers only
    if (parseFloat(getComputedStyle(el).fontSize) < 12) tiny.add(el);
    if (view === 'phone' && !inClip(el) && !clipsX(el) && rects.some((r) => (r.left >= -1 && r.left < 8) || (r.right > innerWidth - 8 && r.right <= innerWidth + 1))) edge.add(el);
  }
  const topMost = (set) => [...set].filter((el) => ![...set].some((p) => p !== el && p.contains(el)));
  for (const el of topMost(edge)) add('text-at-edge', el, `"${words(el)}" touches the side of the screen`);
  for (const el of topMost(tiny)) add('tiny-text', el, `"${words(el)}" is ${getComputedStyle(el).fontSize}`);

  for (const img of document.images) {
    if (img.complete && !img.naturalWidth && visible(img) && img.getAttribute('src')) add('broken-picture', img, img.getAttribute('src').slice(0, 120));
  }
  const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  let links = 0;
  for (const a of document.querySelectorAll('a[href]')) {
    if (!a.checkVisibility()) continue;
    links++;
    const href = a.getAttribute('href').trim();
    if (!href) add('dead-link', a, `"${words(a)}" leads nowhere`);
    else if (/^https?:\/\/wa\.me\/([^?#]*)/i.test(href)) {
      const seg = safeDecode(href.match(/^https?:\/\/wa\.me\/([^?#]*)/i)[1]).replace(/\/$/, '').trim();
      // Check only numeric phone segments; allow wa.me/?text=..., message/, qr/, c/, and unfilled [placeholders].
      if (seg && !/^(message|qr|c)(\/|$)/i.test(seg) && !/^\[[^\]]+\]$/.test(seg) && /^\+?[\d\s()-]+$/.test(seg)) {
        const digits = seg.replace(/\D/g, '');
        if (seg.trim().startsWith('0') || !/^[1-9]\d{7,14}$/.test(digits)) {
          add('dead-link', a, `"${words(a)}" WhatsApp link needs a country code without a leading 0`);
        }
      }
    } else if (/^#.+/.test(href) && href !== '#top') {
      const id = safeDecode(href.slice(1));
      if (!id.startsWith('/') && !document.getElementById(id) && !document.getElementsByName(id).length) add('dead-link', a, `"${words(a)}" points to ${href}, which is not on the page`);
    }
  }
  return { found, links };
}

/** Words whose letters come from two fonts, for example when a font has no Vietnamese letters. */
async function mixedFonts(page) {
  const groups = await page.evaluate(() => {
    const map = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      if (!el || el.closest('svg, script, style, noscript, template') || !el.checkVisibility()) continue;
      const letters = node.data.match(/\p{Script=Latin}/gu);
      if (!letters?.some((c) => c > '\u007f')) continue;
      const s = getComputedStyle(el);
      const upper = s.textTransform === 'uppercase';
      const key = [s.fontFamily, s.fontWeight, s.fontStyle].join('|');
      const g = map.get(key) ?? { letters: new Set(), el, family: s.fontFamily, weight: s.fontWeight, style: s.fontStyle };
      for (const c of letters) for (const d of upper ? c.toUpperCase() : c) g.letters.add(d);
      map.set(key, g);
    }
    return [...map.values()].slice(0, 12).map((g, i) => {
      const probe = document.createElement('div');
      probe.id = `__cm-probe-${i}`;
      probe.textContent = [...g.letters].join('');
      probe.style.cssText = 'position:fixed;left:0;top:0;white-space:nowrap;opacity:0;pointer-events:none;letter-spacing:normal';
      Object.assign(probe.style, { fontFamily: g.family, fontWeight: g.weight, fontStyle: g.style });
      document.body.append(probe);
      return { probe: probe.id, selector: __cmPath(g.el), family: g.family.split(',')[0].replace(/["']/g, '') };
    });
  });
  if (!groups.length) return [];
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const found = [];
  for (const g of groups) {
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${g.probe}` });
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
    const names = [...new Set(fonts.map((f) => f.familyName))];
    if (names.length > 1) found.push({ kind: 'mixed-letters', selector: g.selector, detail: `font "${g.family}" lacks some letters of this language; the browser takes them from ${names.slice(1).join(', ')}` });
  }
  await page.evaluate(() => document.querySelectorAll('[id^="__cm-probe-"]').forEach((p) => p.remove()));
  await cdp.detach();
  return found;
}

// ---- using the page ----

/** Note the state of the page, so that `changed` can tell whether an action did anything. */
async function before(visit) {
  const { page } = visit;
  await page.evaluate(async () => {
    const seen = window.__cm;
    const noisy = new Set(); // parts that move on their own: clocks, slideshows
    seen.observer?.disconnect();
    seen.changes = 0;
    let quiet = false;
    seen.observer = new MutationObserver((list) => {
      for (const m of list) { if (!quiet) noisy.add(m.target); else if (!noisy.has(m.target)) seen.changes++; }
    });
    seen.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    await new Promise((r) => setTimeout(r, 250));
    quiet = true;
    seen.start = { count: seen.count, scroll: `${scrollX},${scrollY}`, values: seen.values?.() };
  });
  visit.mark = { url: page.url(), happened: visit.happened, left: visit.left, pages: visit.context.pages().length };
}

const readValues = () => { window.__cm.values = () => [...document.querySelectorAll('input, select, textarea')].map((f) => `${f.value}|${f.checked}`).join('\n'); };

async function changed(visit, { values = true } = {}) {
  const { page, mark } = visit;
  for (const until = Date.now() + SETTLE; ;) {
    if (visit.happened > mark.happened || visit.left > mark.left || visit.context.pages().length > mark.pages) return true;
    if (visit.navigated.length || page.url() !== mark.url) return true;
    const did = await page.evaluate((values) => {
      const s = window.__cm;
      return s.changes > 0 || s.count > s.start.count || `${scrollX},${scrollY}` !== s.start.scroll || (values && s.values() !== s.start.values);
    }, values);
    if (did || Date.now() > until) return did;
    await page.waitForTimeout(60);
  }
}

async function press(visit, selector) {
  const target = visit.page.locator(selector).first();
  await target.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  await visit.page.waitForTimeout(80);
  await target.hover({ timeout: 8000 });
  await before(visit);
  const shot = await visit.page.screenshot();
  await target.click({ timeout: 8000 });
  if (await changed(visit)) return true;
  // Canvas drawings and other things the document does not show.
  return !shot.equals(await visit.page.screenshot());
}

/** What there is to press and to send, leaving out what an earlier screen size already tried. */
async function listJobs(visit, used) {
  await open(visit);
  const { items, skipped } = await visit.page.evaluate(([query, maxClicks, maxForms]) => {
    const labelOf = (el) => (el.innerText || el.getAttribute('aria-label') || el.value || el.localName).trim().replace(/\s+/g, ' ').slice(0, 60);
    const allButtons = [...document.querySelectorAll(query)]
      .filter((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
      .filter((el) => !(el.closest('form') && (el.type === 'submit' || el.type === 'image')));
    const buttons = allButtons.slice(0, maxClicks).map((el) => ({
      selector: __cmPath(el),
      on: /true|page/.test(el.getAttribute('aria-selected') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-current') ?? ''),
      text: labelOf(el),
    }));
    const skippedButtons = allButtons.slice(maxClicks).map(labelOf).filter(Boolean);
    const allForms = [...document.forms].filter((f) => f.checkVisibility());
    const forms = allForms.slice(0, maxForms).map((f) => ({ form: true, selector: __cmPath(f) }));
    const skippedForms = allForms.slice(maxForms).map((f) => labelOf(f) || 'form');
    return { items: [...forms, ...buttons], skipped: [...skippedForms, ...skippedButtons] };
  }, [CLICKABLE, MAX_CLICKS, MAX_FORMS]);
  const jobs = items.filter((j) => !used.has(j.selector) && used.add(j.selector)).map((j, i) => ({ ...j, order: i + 1 }));
  return { jobs, skipped };
}

/** @returns a finding, true when the button works, or null when it could not be tried */
async function tryButton(visit, b) {
  const attempt = async (prepare) => {
    await open(visit);
    await visit.page.evaluate(readValues);
    if (prepare) await prepare();
    return press(visit, b.selector);
  };
  try {
    if (await attempt()) return true;
    // Already chosen, or nothing to clear yet: use the things around it first, then try once more.
    if (b.on || await attempt(() => useNeighbours(visit, b.selector))) return true;
    return { kind: 'dead-button', selector: b.selector, detail: `"${b.text}" does nothing when pressed` };
  } catch (e) {
    if (/intercepts pointer events/.test(e.message)) return { kind: 'covered-button', selector: b.selector, detail: `"${b.text}" cannot be pressed, something lies over it` };
    if (/Timeout/i.test(e.message) && (await visit.page.locator(b.selector).count().catch(() => 0)) > 0) return 'untested';
    if (/Timeout|not visible|detached|navigat|destroyed/i.test(e.message)) return null;
    throw e;
  }
}

async function useNeighbours(visit, selector) {
  const { page } = visit;
  await fillFields(page, 'body');
  const others = await page.evaluate(([sel, query]) => {
    const el = document.querySelector(sel);
    const list = (box) => [...box?.querySelectorAll(query) ?? []].filter((o) => o !== el && o.checkVisibility() && !o.disabled);
    let box = el?.parentElement;
    for (let i = 0; i < 3 && box && !list(box).length; i++) box = box.parentElement;
    return list(box).slice(-4).map((o) => __cmPath(o));
  }, [selector, CLICKABLE]);
  for (const o of others) await page.locator(o).first().click({ timeout: 1000 }).catch(() => {});
  await page.waitForTimeout(200);
}

/** Fill in every field the way a careful visitor would. */
async function fillFields(page, scope) {
  await page.evaluate((scope) => {
    const inWeek = new Date(Date.now() + 7 * 864e5).toISOString();
    const text = { email: 'an@example.com', tel: '0901234567', url: 'https://example.com', date: inWeek.slice(0, 10), time: '10:30', month: inWeek.slice(0, 7), 'datetime-local': `${inWeek.slice(0, 10)}T10:30`, color: '#3366cc' };
    const setValue = (f, v) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f), 'value').set.call(f, v);
      f.dispatchEvent(new Event('input', { bubbles: true }));
      f.dispatchEvent(new Event('change', { bubbles: true }));
    };
    for (const f of document.querySelector(scope).querySelectorAll('input, select, textarea')) {
      if (f.disabled || f.readOnly || !f.checkVisibility()) continue;
      if (f.localName === 'select') { const o = [...f.options].find((x) => x.value && !x.disabled); if (o) setValue(f, o.value); continue; }
      if (f.type === 'radio' || f.type === 'checkbox') { if (!f.checked && (f.type === 'checkbox' || !document.querySelector(`input[name="${CSS.escape(f.name)}"]:checked`))) f.click(); continue; }
      if (['file', 'submit', 'button', 'reset', 'image', 'hidden'].includes(f.type)) continue;
      if (f.type === 'number' || f.type === 'range') { setValue(f, String(Math.min(Math.max(2, Number(f.min || 2)), Number(f.max || 1e9)))); continue; }
      let v = text[f.type] ?? (f.inputMode === 'tel' ? text.tel : ['numeric', 'decimal'].includes(f.inputMode) ? '2' : 'An Nguyen');
      if (f.type === 'date' && f.max && v > f.max) v = f.max;
      if (f.type === 'date' && f.min && v < f.min) v = f.min;
      if (f.maxLength > 0) v = v.slice(0, f.maxLength);
      setValue(f, v);
    }
  }, scope);
}

/** @returns a finding, true when sending works, 'untested', or null when the form has no send button */
async function tryForm(visit, job) {
  const page = await open(visit);
  await page.evaluate(readValues);
  await fillFields(page, job.selector);
  await page.waitForTimeout(150);
  const state = await page.evaluate((sel) => {
    const f = document.querySelector(sel);
    const button = [...f.elements].find((e) => (e.type === 'submit' || e.type === 'image') && e.checkVisibility());
    return { valid: f.noValidate || f.checkValidity(), disabled: button?.disabled, button: button && __cmPath(button), text: (button?.innerText || button?.value || '').trim().slice(0, 60) };
  }, job.selector);
  if (!state.button) return null; // works while typing; its buttons are tried on their own
  job.text = state.text || job.selector;
  if (!state.valid || state.disabled) return 'untested';
  await before(visit);
  await page.locator(state.button).first().click({ timeout: 2500 }).catch(() => {});
  const did = await changed(visit, { values: false }).catch(() => true);
  const reloaded = visit.navigated.some((u) => new URL(u).pathname === new URL(visit.url).pathname) && !visit.left;
  if (did && !reloaded) return true;
  return { kind: 'dead-form', selector: job.selector, detail: `"${state.text}": ${reloaded ? 'the page only reloads and what was typed is lost' : 'nothing happens after sending'}` };
}

// ---- results ----

function dedupe(found) {
  const seen = new Set(), perKind = {}, more = {};
  const list = found.filter((f) => {
    const key = `${f.kind}|${f.selector ?? f.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    perKind[f.kind] = (perKind[f.kind] ?? 0) + 1;
    if (perKind[f.kind] <= MAX_PER_KIND) return true;
    more[f.kind] = (more[f.kind] ?? 0) + 1;
    return false;
  }).map((f, i) => ({ id: String(i + 1), ...f }));
  return { found: list, more };
}

/** One picture per finding, with the fault circled. */
async function takeShots(browser, url, found, outDir) {
  await Promise.all(VIEWS.map(async (device) => {
    const { view } = device;
    const mine = found.filter((f) => f.view === view && f.selector).slice(0, MAX_SHOTS / 2);
    if (!mine.length) return;
    const visit = await newVisit(browser, device, url);
    const page = await open(visit);
    for (const f of mine) {
      const ok = await page.evaluate(async (selector) => {
        document.getElementById('__cm-circle')?.remove();
        const el = document.querySelector(selector);
        if (!el) return false;
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        await new Promise((r) => setTimeout(r, 250));
        const r = el.getBoundingClientRect();
        const left = Math.max(r.left, 0), right = Math.min(r.right, innerWidth), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);
        if (right <= left || bottom <= top) return false;
        const w = right - left + 28, h = bottom - top + 24;
        const box = document.createElement('div');
        box.id = '__cm-circle';
        box.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;left:${left - 14}px;top:${top - 12}px;width:${w}px;height:${h}px`;
        box.innerHTML = `<svg width="${w}" height="${h}" style="overflow:visible;display:block"><rect x="2" y="2" width="${w - 4}" height="${h - 4}" rx="${Math.min(h / 2, 40)}" fill="none" stroke="#fff" stroke-width="8"/><rect x="2" y="2" width="${w - 4}" height="${h - 4}" rx="${Math.min(h / 2, 40)}" fill="none" stroke="#e4352b" stroke-width="4"/></svg>`;
        document.documentElement.append(box);
        return true;
      }, f.selector).catch(() => false);
      if (!ok) continue;
      f.shot = `${f.id}.png`;
      await page.screenshot({ path: path.join(outDir, f.shot) });
    }
    await visit.context.close();
  }));
}
