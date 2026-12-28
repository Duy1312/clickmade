// Facts the agent does not know are written as {{key}}, {{key|digits}}, {{key|tel}}, or {{key|wa}}.
import fs from 'node:fs/promises';
import path from 'node:path';

const TOKEN = /\{\{\s*([a-z][a-z0-9_]{0,39})\s*(?:\|\s*(digits|tel|wa)\s*)?\}\}/g;
const WA_TOKEN = /(?:wa\.me\/\{\{\s*([a-z][a-z0-9_]{0,39})\b|\{\{\s*([a-z][a-z0-9_]{0,39})\s*\|\s*wa\s*\}\})/gi;
const ZALO_TOKEN = /zalo\.me\/\{\{\s*([a-z][a-z0-9_]{0,39})\b/gi;
const DATA_DIGITS = /(data-[a-z0-9_-]*)\s*=\s*["']\{\{\s*([a-z][a-z0-9_]{0,39})\s*\|\s*digits\s*\}\}["']/gi;
const WA_JS_HINT = /wa\.me\/|api\.whatsapp\.com/i;
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** Normalize a phone value for `tel:`, `wa.me/`, or plain digits. */
function formatPhone(value, mode) {
  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (mode === 'tel') return `${trimmed.startsWith('+') ? '+' : ''}${digits}`;
  if (mode === 'wa') return trimmed.startsWith('+') ? digits : digits.replace(/^00/, '');
  return digits;
}

/** Keys used in a piece of HTML, in order of first use. */
export function usedKeys(html) {
  return [...new Set([...html.matchAll(TOKEN)].map((m) => m[1]))];
}

/** Fill the tokens. `missing(key)` returns the text shown for a fact nobody has filled in yet. */
export function render(html, facts, missing) {
  return html.replace(TOKEN, (_, key, filter, offset, full) => {
    const value = (Object.hasOwn(facts, key) ? String(facts[key]) : '').trim();
    if (!value) return escapeHtml(missing(key));
    if (!filter) return escapeHtml(value);
    const before = full.slice(Math.max(0, offset - 16), offset).toLowerCase();
    const mode = filter === 'tel' || (filter === 'digits' && before.endsWith('tel:'))
      ? 'tel'
      : filter === 'wa' || (filter === 'digits' && /wa\.me\/$/.test(before))
        ? 'wa'
        : 'digits';
    return formatPhone(value, mode);
  });
}

export async function htmlFiles(dir) {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => !e.isSymbolicLink() && e.isFile() && /\.html?$/i.test(e.name))
    .map((e) => path.join(e.parentPath ?? e.path, e.name));
}

/** Every key the pages in `dir` use. */
export async function keysIn(dir) {
  const keys = new Set();
  for (const file of await htmlFiles(dir)) {
    for (const key of usedKeys(await fs.readFile(file, 'utf8'))) keys.add(key);
  }
  return [...keys];
}

/** Fact keys used by pages in `dir` that are still empty or absent in `facts`. */
export async function missingFacts(dir, facts = {}) {
  return (await keysIn(dir)).filter((k) => !String(Object.hasOwn(facts, k) ? facts[k] : '').trim());
}

/** WhatsApp fact keys whose filled value lacks an international country code (starts with 0 or too short). */
export async function invalidWhatsAppFacts(dir, facts = {}) {
  const waKeys = new Set();
  for (const file of await htmlFiles(dir)) {
    const html = await fs.readFile(file, 'utf8');
    const explicitWaKeys = new Set();
    const zaloKeys = new Set();
    for (const m of html.matchAll(WA_TOKEN)) {
      const k = m[1] || m[2];
      explicitWaKeys.add(k);
      waKeys.add(k);
    }
    for (const m of html.matchAll(ZALO_TOKEN)) zaloKeys.add(m[1]);
    if (WA_JS_HINT.test(html)) {
      for (const m of html.matchAll(DATA_DIGITS)) {
        const attr = m[1];
        const key = m[2];
        if (/zalo/i.test(attr) || /zalo/i.test(key) || zaloKeys.has(key)) continue;
        if (/(?:^|[-_])wa(?:$|[-_0-9])|whatsapp/i.test(attr) || /(?:^|[-_])wa(?:$|[-_0-9])|whatsapp/i.test(key) || explicitWaKeys.size === 0) {
          waKeys.add(key);
        }
      }
    }
  }
  const invalid = [];
  for (const key of waKeys) {
    const raw = (Object.hasOwn(facts, key) ? String(facts[key]) : '').trim();
    if (!raw) continue;
    const normalized = formatPhone(raw, 'wa');
    if (!/^[1-9]\d{7,14}$/.test(normalized)) invalid.push(key);
  }
  return invalid;
}

/** Copy `from` to `to` with every fact filled in. Throws if a fact is missing or a WhatsApp number is invalid. */
export async function buildDist(from, to, facts) {
  const badWa = await invalidWhatsAppFacts(from, facts);
  if (badWa.length) throw new Error(`invalid whatsapp fact: ${badWa[0]}`);
  await fs.rm(to, { recursive: true, force: true });
  await fs.cp(from, to, { recursive: true });
  for (const file of await htmlFiles(to)) {
    const html = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, render(html, facts, (key) => {
      throw new Error(`missing fact: ${key}`);
    }));
  }
}
