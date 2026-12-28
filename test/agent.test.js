import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEvent, errorCode, runAgent, findProgram } from '../src/agent.js';

const events = (agent, file) => fs.readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')
  .trim().split('\n').map((l) => readEvent(agent, l)).filter(Boolean);

test('a recorded Claude Code run gives steps and a last message', () => {
  const seen = events('claude', 'claude.jsonl');
  assert.deepEqual([...new Set(seen.map((e) => e.step).filter(Boolean))], ['look', 'think', 'write']);
  assert.match(seen.at(-1).text, /index\.html/);
});

test('a recorded Codex run without credits is a quota error', () => {
  assert.equal(errorCode(events('codex', 'codex-no-credits.jsonl').at(-1).error), 'quota');
});

test('error texts map to something a person can act on', () => {
  assert.equal(errorCode('Invalid API key · Please run /login'), 'not-signed-in');
  assert.equal(errorCode('Credit balance is too low'), 'quota');
  assert.equal(errorCode("You've hit your session limit"), 'quota');
  assert.equal(errorCode('getaddrinfo ENOTFOUND api.anthropic.com'), 'offline');
  assert.equal(errorCode('boom'), 'unknown');
  assert.equal(readEvent('claude', 'not json'), null);
});

test('a Codex reconnect error cleared by turn.completed still succeeds', async () => {
  const codex = { ...script([
    `console.log(JSON.stringify({type:'error',message:'Reconnecting... 1/5'}));`,
    `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));`,
    `console.log(JSON.stringify({type:'turn.completed'}));`,
  ].join('\n')), name: 'codex' };
  assert.equal(await runAgent({ agent: codex, cwd: os.tmpdir(), prompt: '' }), 'done');
});

const temps = [];
const makeTemp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clickmade-'));
  temps.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

const script = (body) => {
  const file = path.join(makeTemp(), 'agent.mjs');
  fs.writeFileSync(file, body);
  return { name: 'claude', file: process.execPath, args: [file] };
};
const run = (body, more) => runAgent({ agent: script(body), cwd: os.tmpdir(), prompt: 'Bánh "ngọt"\nline 2', ...more });

test('the prompt arrives unchanged and the last message comes back', async () => {
  const text = await run(`let s='';for await(const d of process.stdin)s+=d;
    console.log(JSON.stringify({type:'result',subtype:'success',result:s}))`);
  assert.equal(text, 'Bánh "ngọt"\nline 2');
});

test('a crash, silence and a missing program are errors with a code', async () => {
  await assert.rejects(run(`console.error('Please run /login');process.exit(1)`), { code: 'not-signed-in' });
  await assert.rejects(run(''), { code: 'unknown' });
  await assert.rejects(runAgent({ agent: { name: 'claude', file: 'no-such-file', args: [] }, cwd: os.tmpdir(), prompt: '' }), { code: 'no-agent' });
});

test('stopping ends the agent', async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 600);
  await assert.rejects(run('setInterval(()=>{},1000)', { signal: stop.signal }), { code: 'interrupted' });
});

test('programs are found on PATH, npm shims on Windows too', () => {
  const dir = makeTemp();
  assert.equal(findProgram('codex', { PATH: dir }), null);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'codex.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    assert.deepEqual(findProgram('codex', { PATH: dir }).args, [path.join(dir, 'node_modules/@openai/codex/bin/codex.js')]);
    const npxCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, '');
    fs.writeFileSync(path.join(dir, 'npx.cmd'), '@ECHO off\r\nSET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"\r\n');
    assert.deepEqual(findProgram('npx', { PATH: dir }), { file: process.execPath, args: [npxCli] });
    const claudeExe = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    fs.mkdirSync(path.dirname(claudeExe), { recursive: true });
    fs.writeFileSync(claudeExe, '');
    fs.writeFileSync(path.join(dir, 'claude.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
    assert.deepEqual(findProgram('claude', { PATH: dir }), { file: claudeExe, args: [] });
    // Full npm codex.cmd shim with node.exe sitting in the same folder (nvm-windows layout).
    const codexJs = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    fs.mkdirSync(path.dirname(codexJs), { recursive: true });
    fs.writeFileSync(codexJs, '');
    fs.writeFileSync(path.join(dir, 'node.exe'), '');
    fs.writeFileSync(path.join(dir, 'codex.cmd'), '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    assert.deepEqual(findProgram('codex', { PATH: dir }), { file: process.execPath, args: [codexJs] });
  } else {
    fs.writeFileSync(path.join(dir, 'codex'), '', { mode: 0o755 });
    assert.equal(findProgram('codex', { PATH: dir }).file, path.join(dir, 'codex'));
  }
  const realNpx = findProgram('npx');
  assert.ok(realNpx && fs.existsSync(realNpx.file), 'npx should resolve on PATH');
});
