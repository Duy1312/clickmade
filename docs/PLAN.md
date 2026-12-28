# Clickmade 0.1 plan

**Goal.** Someone who cannot code types one sentence, picks one of three real versions of their own site, clicks on what they want changed, sees the site tested the way a stranger would use it, and gets a public link with a QR code. They run one command (`npx clickmade`) and never read code.

**Decided by Duy, 2026-12-28:** a local page where beginners choose by eye and by clicking; the agent does the technical part; 0.1 makes websites and small web tools only; it works with Claude Code and Codex.

## Why this and not a skill pack
- Idea-to-launch skill packs for beginners sit at 0 to 70 stars. gstack measured its own design-review skill as worse than a plain request and removed it. More instructions are not the gap.
- open-design (114k stars) already has a comment mode and deploys to Vercel and Cloudflare, for designers and teams with design systems. We do not compete on design features.
- What we add: (1) no design or developer words anywhere, (2) a mechanical stranger test with pictures that finds and fixes faults before publishing, (3) a public link with no account, (4) facts the agent does not know are asked for, never invented.

## Measured in the spike (2026-12-28, machine at 100 % CPU)
- One draft with Claude Code: Sonnet 5.6 67 s and $0.13 at list price; account default (Fable 5.2) 132 s and $1.09. Default model is therefore `sonnet`; `--model` overrides.
- `--tools` does not hide MCP tools of Claude in Chrome. `--no-chrome` plus `--disallowedTools "mcp__*"` does (init event then lists only Edit, Glob, Grep, Read, Write).
- The two spike drafts looked alike (cream, serif, terracotta). Directions must be forced apart.
- The expensive draft has text flush against the left edge at 375 px. The check has to find that.
- The Codex account is out of credits, so Codex can only be tested against its recorded error and event format, not with a real run. README must say so.

## Acceptance criteria
1. `npx clickmade` opens the page. No agent installed, agent not signed in, out of quota, and no Chrome/Edge each give a plain message with the next step.
2. One sentence gives three drafts, each a real site at 375 and 1280 px. A draft appears as soon as it is ready. One failed draft does not block the other two and has "Try again".
3. While drafts are drawn, a short form asks for the facts that are missing (phone, address, prices...). Filling one in updates every preview at once, without the agent.
4. In the editor: click a part, say what to change, optionally attach a picture. Requests made while one is running wait in a visible list. Every change is a version, and going back is one click.
5. The stranger test runs at 375x812 and 1280x800 and reports in plain words with a picture where the fault is circled. The agent repairs what was found (at most two rounds), then the test runs again. Results show what was found, what was repaired and what remains.
6. Publishing gives a URL and a QR code. Without a Cloudflare sign-in the site lives 60 minutes and the page shows the time left and the link to keep it. Cloudflare's terms are shown before the button that accepts them. Unfilled facts block publishing and are listed.
7. Closing and reopening continues where the project was. Work that was running is shown as interrupted, with "Try again".
8. UI in English and Vietnamese, chosen from the browser, switchable. Usable at 375 and 1280 px, by keyboard, with reduced motion.
9. For Claude Code, the agent can only read and write inside the project folder and has no shell or MCP tools. For Codex, `--ignore-user-config` blocks user MCP servers and `--sandbox read-only|workspace-write` confines writes to the project folder (Updated 2026-12-28: Codex's sandbox still permits shell commands and local reads; preview and shot servers enforce `realpath` containment). Generated pages cannot call Clickmade's own API.

Reference to beat: Lovable's first run (sentence to preview) for simplicity; open-design's comment mode for pointing.

## Data
```
~/Clickmade/<id>/                 id = slug of the wish + 4 random chars
  state.json                      written to a temp file, then renamed
  drafts/a|b|c/index.html ...     what the agent wrote, with {{tokens}}
  site/                           copy of the chosen draft, the only thing edited later
  versions/<n>/                   copy of site/ after each change (n from 1)
  uploads/                        pictures the person added
  checks/<runId>/*.png
  dist/                           tokens replaced; the only folder published

State = { v: 1, id, wish, lang, agent, createdAt,
  phase: 'drafting' | 'pick' | 'edit',
  brief: null | { name, summary, facts: Fact[], directions: Direction[3] },
  facts: { [key]: string },
  drafts: { a|b|c: { status: 'waiting'|'working'|'ready'|'failed', error?: ErrorCode } },
  chosen: null | 'a'|'b'|'c',
  versions: { n, label, at }[], current: number,
  requests: { id, text, target?: Target, picture?, status: 'waiting'|'working'|'done'|'failed', reply?, error?, version? }[],
  check: null | { version, factsHash, status: 'running'|'fixing'|'done'|'failed', round, found: Finding[], repaired: Finding[], left: Finding[], error? },
  live: null | { url, temporary, claimUrl?, expiresAt?, version, at },
  publish: { status: 'idle'|'working'|'failed', error? } }
Fact      = { key: /^[a-z][a-z0-9_]{0,39}$/, label, example, required }
Direction = { title, note, art }
Target    = { selector, tag, text, html }          // text ≤ 200, html ≤ 1500 chars
Finding   = { id, kind, view: 'phone'|'desktop', selector?, detail, shot? }
ErrorCode = 'no-agent'|'not-signed-in'|'quota'|'interrupted'|'empty'|'no-browser'|'offline'|'unknown'
```
Tokens: the agent writes `{{key}}` in HTML text or attributes, `{{key|tel}}` inside `tel:` links (keeps a leading `+` plus digits), `{{key|wa}}` inside `wa.me` links (international digits without `+` or leading `00`; domestic leading-`0` numbers block publishing), or `{{key|digits}}` inside `zalo.me` links (Updated 2026-12-28). `render(html, facts, {missing})` HTML-escapes values. In previews a missing fact shows its label in brackets. In `dist/` it is an error. Only `.html` files are rendered; the prompt forbids tokens in scripts.

## Files
| File | Job |
|---|---|
| `bin/clickmade.js` | flags, start, open the browser |
| `src/store.js` | project folders, state, versions, path safety |
| `src/tokens.js` | `render`, `missingFacts`, `buildDist` |
| `src/agent.js` | find and run `claude` / `codex`, turn their events into `{type:'step'|'done'|'error'}`; stop them |
| `src/prompts.js` | brief, draft, change, repair |
| `src/check.js` | stranger test with playwright-core and the installed Chrome or Edge |
| `src/publish.js` | wrangler run, output parsing |
| `src/flow.js` | the steps above; one writer per project |
| `src/server.js` | control server (UI, API, events) and preview server on a second port |
| `ui/` | page, styles, strings en/vi, `pick.js` injected into previews |

Plain JavaScript modules, Node 20+, no build step. Dependencies: playwright-core, axe-core, qrcode-generator. Wrangler runs through `npx` only when publishing.

## Decisions
- **Agent call, Claude:** `claude -p --output-format stream-json --verbose --model sonnet --tools "Read,Write,Edit,Glob,Grep" --disallowedTools "mcp__*" --no-chrome --strict-mcp-config --setting-sources "" --permission-mode acceptEdits --no-session-persistence`, prompt on stdin, cwd = the draft or site folder. **Codex:** `codex exec --json --skip-git-repo-check --sandbox workspace-write --ephemeral -`. Executables are resolved to a full path and started without a shell.
- **Brief first** (one call without tools, JSON answer, validated by us, one retry). It names three directions that differ in layout, type, colour and picture idea, and lists facts.
- **Drafts in parallel**, three runs.
- **Orders without a server:** forms open Zalo, WhatsApp, Messenger or e-mail with the text filled in, or offer to copy it. The page never says an order was sent.
- **Two origins:** the preview server serves generated pages on another port, so they cannot read the control page. API calls need a random token in a header, and both servers check `Host`. Both listen on 127.0.0.1.
- **A change that leaves no working `index.html`** is rolled back to the current version and reported as failed.
- **Publishing:** `npx wrangler@4 deploy --assets dist --name <id> --compatibility-date <today>`, plus `--temporary` when `wrangler whoami` says signed out. The claim link is shown only to the person, never logged.

## Stranger test
Each view starts from a fresh page. Findings: page error or console error; failed request of the page's own files; sideways scroll (with the element that sticks out); text closer than 8 px to the screen edge on the phone; link to a missing part of the page or to `#`; a button that changes nothing (no DOM, URL, scroll, focus, dialog, popup, clipboard or download change within 700 ms); a form that does nothing visible after being filled in and sent; broken picture; text under 12 px; letters taken from a second font inside one word (missing Vietnamese letters, from CDP `CSS.getPlatformFontsForNode`); axe-core rules `color-contrast`, `image-alt`, `label`, `button-name`, `link-name`, `document-title`, `html-has-lang`. `window.open` and links with other schemes are recorded, not followed.

## Order of work (each step ends with its own proof)
1. store + tokens, with unit tests.
2. agent adapter: unit tests on recorded event files of both agents, one real Claude run.
3. stranger test: fixture pages, one per fault, plus one clean page with zero findings; then the two spike drafts (the edge fault must be found).
4. flow + servers: tests drive HTTP with a scripted agent executable (`CLICKMADE_AGENT`), including path traversal, wrong token, foreign Host.
5. UI: screens Wish, Table, Editor, Check, Live, each with empty, waiting and error states; screenshots at 375 and 1280.
6. publish: parser tests on recorded wrangler output; one real publish on Duy's signed-in Cloudflare account, then removed. The no-account way needs somebody to accept Cloudflare's terms, so Duy presses that button.
7. Real use with three wishes (Vietnamese cake orders, English one, a small tool), then a comparison: the same wish by plain Claude Code against Clickmade, both put through the stranger test.
8. README with a real recording, review, GitHub release. npm needs a sign-in from Duy; until then `npx github:Duy1312/clickmade` works.

## Not in 0.1
Phone apps, accounts and databases, payments, own domains, hosting by us, telemetry, more agents.

## Risks
- Three drafts use quota. The page says how many runs a step uses.
- Findings that are wrong teach people to ignore the test. Clean pages must give zero findings; every rule needs a clean counter-example in the fixtures.
- Cloudflare can change or stop the no-account way. The failure then offers signing in.
