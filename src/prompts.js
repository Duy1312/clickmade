// Prompts sent to the coding agent and strict parsing of its brief response.

export const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

export function humanizeKey(key) {
  const s = String(key).replace(/_/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : key;
}

const langName = (lang) => (lang === 'vi' ? 'Vietnamese (with full diacritics)' : 'English');

export function briefPrompt({ wish, lang, retryError }) {
  const retry = retryError
    ? `\nYour previous reply was invalid (${retryError}). Reply with ONLY the raw JSON object and no other text.\n`
    : '';
  const vnFonts = 'Since Vietnamese may be used, pick only Google Fonts with full Vietnamese diacritics support such as Be Vietnam Pro, Plus Jakarta Sans, Lora, Merriweather, Fraunces, or Playfair Display.';
  return `Plan three visually distinct single-page websites or small web tools for this wish:
"${wish}"

Reply with ONLY a valid JSON object (no markdown fences, no commentary) with this exact shape:
{
  "name": "Short friendly site or tool name",
  "summary": "One plain sentence describing what the page helps visitors do",
  "facts": [
    { "key": "shop_name", "label": "Short human label", "example": "Short example", "required": true }
  ],
  "directions": [
    { "title": "Option A name", "note": "One plain sentence describing the look", "art": "Concrete layout, fonts, WCAG AA hex palette (>=4.5:1 contrast), and inline SVG illustration idea" },
    { "title": "Option B name", "note": "One plain sentence describing the look", "art": "..." },
    { "title": "Option C name", "note": "One plain sentence describing the look", "art": "..." }
  ]
}

Rules:
- Write name, summary, fact labels/examples, direction titles, and direction notes in ${langName(lang)}. Use plain everyday words with no design or coding terms.
- facts: 0 to 6 items for real owner-supplied details missing from the wish (for example shop name, phone, Zalo/WhatsApp number, address, opening hours, prices). Return [] if the wish is a pure tool (calculator, timer, converter, bill splitter) that needs no owner details. Every key must match /^[a-z][a-z0-9_]{0,39}$/. For any WhatsApp fact, the example MUST include the international country code (for example "+84 901 234 567" or "+1 512 555 0199").
- directions: MUST contain exactly 3 genuinely different visual designs:
  1. Crisp light modern layout: clean sans-serif font, structured cards, generous white space, cool or neutral accent color.
  2. Warm editorial craft layout: expressive serif headings, soft paper tones, magazine spacing, custom inline SVG hero illustration.
  3. Bold color-blocked or dark high-contrast layout: action-first sections, punchy geometric shapes, strong visual contrast.
- ${vnFonts}
- Never suggest external photo URLs. Specify an inline SVG illustration or pure geometric art for each direction.${retry}`;
}

export function parseBrief(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('empty brief response');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let body = fenced ? fenced[1].trim() : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('brief response did not contain JSON');
  body = body.slice(start, end + 1);

  let data;
  try {
    data = JSON.parse(body);
  } catch (e) {
    throw new Error(`invalid brief JSON: ${e.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('brief must be a JSON object');

  const name = typeof data.name === 'string' ? data.name.trim() : '';
  const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
  if (!name) throw new Error('brief missing name');
  if (!summary) throw new Error('brief missing summary');

  if (!Array.isArray(data.directions) || data.directions.length !== 3) {
    throw new Error('brief must contain exactly 3 directions');
  }
  const directions = data.directions.map((d, i) => {
    const title = typeof d?.title === 'string' ? d.title.trim() : '';
    const note = typeof d?.note === 'string' ? d.note.trim() : '';
    const art = typeof d?.art === 'string' ? d.art.trim() : '';
    if (!title || !note || !art) throw new Error(`direction ${i + 1} missing title, note, or art`);
    return { title: title.slice(0, 80), note: note.slice(0, 220), art: art.slice(0, 600) };
  });

  if (!Array.isArray(data.facts)) throw new Error('brief facts must be an array');
  const seen = new Set();
  const facts = [];
  for (const f of data.facts) {
    const key = typeof f?.key === 'string' ? f.key.trim() : '';
    const label = typeof f?.label === 'string' ? f.label.trim() : '';
    if (!KEY_RE.test(key) || !label || seen.has(key)) continue;
    seen.add(key);
    facts.push({
      key,
      label: label.slice(0, 80),
      example: typeof f?.example === 'string' ? f.example.trim().slice(0, 120) : '',
      required: f?.required !== false,
    });
    if (facts.length >= 8) break;
  }

  return { name: name.slice(0, 80), summary: summary.slice(0, 260), facts, directions };
}

function factsList(facts) {
  if (!facts?.length) return 'None needed for this page. Do not invent any phone number, address, price, or email.';
  return facts.map((f) => `- {{${f.key}}} (${f.label})`).join('\n');
}

const QUALITY_RULES = `Technical and quality rules:
- Write ./index.html (inline CSS and JS, Google Fonts allowed). Keep any extra assets relative inside ./.
- Works cleanly at 375px phone width and 1280px desktop width with ZERO horizontal overflow. Use box-sizing: border-box, min-width: 0 on grid/flex children, and at least 16px horizontal padding on mobile so no text touches within 8px of the screen edge.
- Every visible text size must be at least 12px (body 16px). Text/background contrast must be at least 4.5:1.
- Include <html lang="...">, <meta name="viewport" content="width=device-width, initial-scale=1">, a clear <title>, a <label> for every input, and visible text or aria-label on every button and link.
- Use inline SVG art with role="img" and aria-label="..." (or aria-hidden="true" if purely decorative). Never use external photo/image URLs that might fail to load.
- Every button, link, and form must produce a visible result (DOM update, scroll to an existing #id, clipboard copy, or opening a link). Never leave dead href="#" links or empty buttons.
- Support @media (prefers-reduced-motion: reduce).
- Fact token rule: put {{key}} in HTML text or HTML attributes. Use tel:{{key|tel}} for phone calls (keeps a leading +), https://wa.me/{{key|wa}} for WhatsApp (international country code without leading 0), and https://zalo.me/{{key|digits}} for Zalo. NEVER invent fake phone numbers, addresses, emails, prices, or names. NEVER place {{...}} inside <script> tags because values are HTML-escaped; instead put them in HTML data-* attributes (for example data-wa="{{whatsapp|wa}}" for WhatsApp or data-zalo="{{zalo|digits}}" for Zalo — never use {{key|digits}} for WhatsApp) and read element.dataset.wa or element.dataset.zalo in JS.
- Orders and inquiries without a server: forms open Zalo, WhatsApp, Messenger, or mailto: with the message prefilled, or copy the formatted text with visible confirmation. Never say an order was sent to a server.`;

export function draftPrompt({ wish, lang, brief, direction }) {
  return `Build a complete, ready-to-use website or small web tool in ./index.html for this wish:
"${wish}"

Site name: ${brief.name}
Goal: ${brief.summary}
Visual direction to follow:
- Title: ${direction.title}
- Feel: ${direction.note}
- Design details: ${direction.art}

Owner facts to keep as tokens (never invent values):
${factsList(brief.facts)}

Write all visible copy in the language of the wish (${langName(lang)}).
${QUALITY_RULES}

Reply with one short plain sentence in ${langName(lang)} with no code or design jargon.`;
}

export function changePrompt({ wish, lang, request }) {
  const target = request.target
    ? `\nThe user clicked this part of the page:
- Tag: <${request.target.tag}>
- Selector: ${request.target.selector}
- Text: ${String(request.target.text ?? '').slice(0, 200)}
- HTML snippet: ${String(request.target.html ?? '').slice(0, 1500)}
Focus the change on that part unless the request clearly affects the whole page.\n`
    : '';
  const picture = request.picture
    ? `\nThe user attached an image file at ./uploads/${request.picture}. Embed it where requested using <img src="uploads/${request.picture}" alt="..."> with responsive sizing (max-width: 100%; height: auto).\n`
    : '';
  return `Update the existing website in ./ (starting from ./index.html) for this project:
"${wish}"

Requested change:
"${request.text}"
${target}${picture}
Keep all existing {{key}}, {{key|digits}}, {{key|tel}}, and {{key|wa}} tokens intact (never replace them with guessed values and never put {{...}} inside <script> tags).
${QUALITY_RULES}

Reply with one short plain sentence in ${langName(lang)} telling a non-technical owner what changed. No code or design jargon.`;
}

export function repairPrompt({ wish, lang, findings }) {
  const list = findings.map((f, i) => `${i + 1}. [${f.view}] ${f.kind}${f.selector ? ` (${f.selector})` : ''}: ${f.detail}`).join('\n');
  return `Fix every problem found by an automated visitor check of the website in ./ (for "${wish}"):

${list}

Keep the design direction, existing features, and all {{key}}, {{key|digits}}, {{key|tel}}, and {{key|wa}} tokens intact (never put {{...}} inside <script> tags).
${QUALITY_RULES}

Reply with one short plain sentence in ${langName(lang)} describing what was fixed. No code or design jargon.`;
}
