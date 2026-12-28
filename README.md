# Clickmade

A local web page where people who do not code type one sentence, pick one of three real websites or small web tools, click a part to change it, run a browser check, and publish to a public link with a QR code. Your own Claude Code or Codex CLI does the work.

![Left: plain Claude Code output with an invented phone number. Right: three distinct Clickmade drafts for the same birthday cake wish.](docs/images/cake-plain-vs-3-drafts.png)

## Quick start

Requirements:
- Node.js 20 or newer.
- Claude Code or Codex installed and signed in on your computer.
- Chrome or Edge installed for the visitor check.

Run without installing globally:

```bash
npx github:Duy1312/clickmade
```

Options:
- `--port <num>` sets the local control server port (default: random free port).
- `--dir <path>` sets the projects folder (default: `~/Clickmade`).
- `--agent claude|codex` chooses which coding agent to use.
- `--model <name>` overrides the agent model (default: `sonnet` for Claude Code).
- `--no-open` skips opening the browser automatically.

## How it works

1. Describe your page or tool in one sentence. Clickmade makes one planning run and three parallel draft runs (4 agent runs total).
2. Fill in real details (shop name, phone, prices, address) in one short form. Drafts use placeholders like `{{phone}}` and `{{phone|digits}}` instead of invented data, and every preview updates immediately without calling the agent.
3. Choose the version you like. In the editor, click any part of the page to request a change and optionally attach a picture. Requests run in order, each saves a new version, and restoring any earlier version takes one click.
4. Run the visitor check. Clickmade opens the page at `375x812` and `1280x800`, clicks buttons, submits forms, checks contrast, labels, font coverage, missing images, sideways scrolling, and text too close to the phone edge, and circles faults in screenshots. It asks the agent to repair faults up to two times, then checks again.
5. Publish to Cloudflare Workers Assets. Missing placeholders block publishing and appear inline. If Wrangler is signed in, the site stays online on your Cloudflare account. If signed out, Clickmade shows Cloudflare's Terms of Service and Privacy Policy before publishing a 60-minute temporary link with a private keep link and a QR code.

## Three real runs (2026-12-28)

Measured with Claude Code (`sonnet`):

| Wish | Plain Claude Code | Clickmade 0.1 |
| --- | --- | --- |
| Vietnamese birthday cake orders | 1 page in 24 s, invented phone `0900000000`, 0 choices, 0 stranger-test faults | 3 distinct drafts ready in 91 s, 6 fact placeholders (no invented phone), point-and-click edit worked, 0 stranger-test faults |
| English weekend guitar lessons | Not run | 3 distinct drafts ready in 88 s, 6 fact placeholders, 0 stranger-test faults (1 form, 8 links tested) |
| Dinner bill splitter tool | Not run | 3 distinct drafts ready in 123 s, 0 placeholders needed, 0 stranger-test faults (8 buttons tested) |

![Three drafts generated for weekend guitar lessons in Austin.](docs/images/guitar-3-drafts.png)

![Three drafts generated for a dinner bill splitter tool.](docs/images/splitter-3-drafts.png)

## What Clickmade isolates

- Both local servers bind to `127.0.0.1` only.
- Generated previews run on a second port (a separate origin) so they cannot read the control page or call Clickmade's API.
- Every `/api/*` endpoint requires a random per-run `X-Clickmade-Token` header and rejects foreign `Host` or `Origin` headers.
- Screenshot files under `/shots/*` require an `HttpOnly; SameSite=Strict` cookie and send `Cross-Origin-Resource-Policy: same-origin`.
- Claude Code runs with `--tools "Read,Write,Edit,Glob,Grep"`, `--no-chrome`, `--strict-mcp-config`, `--disallowedTools "mcp__*"`, and `--setting-sources ""` inside the draft or site folder. Codex runs with `--ignore-user-config --sandbox workspace-write --ephemeral` (or `read-only` for planning); note that Codex's `workspace-write` sandbox still allows shell commands and may read outside the project folder unless restricted further.
- Symbolic links and junctions are removed after agent runs and refused by the preview server (checked with `realpath` against the project folder).
- Temporary Cloudflare claim URLs are never logged or printed to stdout.

## Tests

```bash
npm test
```

Latest run: 45 passed, 0 failed (`store`, `tokens`, `agent`, `check`, `publish`, `flow`, `ui`).

A signed-in Cloudflare deploy was also tested end to end (`wrangler@4.177.0`), returned HTTP 200 with rendered fact values, and the temporary test Worker was deleted immediately.

## Limits in 0.1

- Websites and small client-side web tools only. Orders open Zalo, WhatsApp, Messenger, or `mailto:`, or copy formatted text. There is no built-in database, login, or payment backend.
- Codex was verified against recorded event and error streams (`test/fixtures/codex-no-credits.jsonl`) because the test Codex workspace was out of credits. Real end-to-end runs used Claude Code (`sonnet`).
- The 60-minute unauthenticated Cloudflare deploy flow was verified against Wrangler 4.177.0's parser and output format, not by automatically accepting Cloudflare's terms.
- npm publishing is not set up yet; use `npx github:Duy1312/clickmade`.
- Single-instance locking uses a Windows named pipe (`\\.\pipe\clickmade-<hash>`). On macOS and Linux (not tested in 0.1), cleaning a stale Unix domain socket after a crash has a small launch race if two instances start at the same moment.
- UI supports English and Vietnamese and switches automatically from the browser language or the top-right button.

## License

MIT
