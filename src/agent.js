// Runs the coding agent the person already has. Claude Code runs without shell or MCP in cwd; Codex runs with --ignore-user-config and workspace-write/read-only sandbox (still permits shell and local reads).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const CLAUDE_ARGS = [
  '-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
  '--no-chrome', '--strict-mcp-config', '--disallowedTools', 'mcp__*',
  '--setting-sources', '', '--permission-mode', 'acceptEdits',
];
const CODEX_ARGS = ['exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ephemeral'];

/** Full path of a program on PATH, or null. On Windows a .cmd shim is resolved to the script or .exe it starts. */
export function findProgram(name, env = process.env) {
  const win = process.platform === 'win32';
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const file of win ? [`${name}.exe`, `${name}.cmd`] : [name]) {
      const full = path.join(dir, file);
      if (!fs.existsSync(full)) continue;
      if (!full.endsWith('.cmd')) return { file: full, args: [] };
      const npmCli = path.join(dir, 'node_modules', 'npm', 'bin', `${name}-cli.js`);
      if (fs.existsSync(npmCli)) return { file: process.execPath, args: [npmCli] };
      const shim = fs.readFileSync(full, 'utf8');
      const script = shim.match(/"%(?:~dp0|dp0%)[\\/]([^"]+\.(?:c|m)?js)"/i)?.[1];
      if (script) return { file: process.execPath, args: [path.join(dir, script)] };
      const exeMatches = [...shim.matchAll(/"%(?:~dp0|dp0%)[\\/]([^"]+\.exe)"/gi)].map((m) => m[1]);
      const exe = exeMatches.find((name) => !/(?:^|[\\/])node\.exe$/i.test(name));
      if (exe) {
        const target = path.join(dir, exe);
        if (fs.existsSync(target)) return { file: target, args: [] };
      }
    }
  }
  return null;
}

/** The agents on this computer, best first. CLICKMADE_AGENT is a script used by the tests. */
export function findAgents(env = process.env) {
  if (env.CLICKMADE_AGENT) return [{ name: 'claude', file: process.execPath, args: [env.CLICKMADE_AGENT] }];
  return ['claude', 'codex'].flatMap((name) => {
    const found = findProgram(name, env);
    return found ? [{ name, ...found }] : [];
  });
}

export function errorCode(text) {
  if (/out of credits|credit balance|insufficient.?quota|usage limit|quota|rate.?limit|limit reached|hit your .*limit/i.test(text)) return 'quota';
  if (/log ?in|sign ?in|unauthorized|authenticat|api key|\b401\b/i.test(text)) return 'not-signed-in';
  if (/\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|network (?:error|unreachable)|unable to connect|offline|connection error/i.test(text)) return 'offline';
  return 'unknown';
}

/** One line of agent output → null, {step}, {text}, {completed} or {error}. */
export function readEvent(agent, line) {
  let e;
  try { e = JSON.parse(line); } catch { return null; }
  if (agent === 'codex') {
    if (e.type === 'error') return { error: e.message ?? '' };
    if (e.type === 'turn.completed') return { completed: true };
    if (e.type === 'turn.failed') return { error: e.error?.message ?? '' };
    if (e.type === 'item.started' || e.type === 'item.completed') {
      if (e.item?.type === 'agent_message' && e.type === 'item.completed') return { text: e.item.text ?? '' };
      if (e.item?.type === 'file_change') return { step: 'write' };
      if (e.item?.type === 'command_execution') return { step: 'look' };
      if (e.item?.type === 'reasoning') return { step: 'think' };
    }
    return null;
  }
  if (e.type === 'result') return e.is_error || e.subtype !== 'success'
    ? { error: e.result || e.subtype || '' } : { text: e.result ?? '' };
  if (e.type === 'system' && e.subtype === 'thinking_tokens') return { step: 'think' };
  if (e.type === 'assistant') {
    const tool = e.message?.content?.find((c) => c.type === 'tool_use')?.name;
    if (tool) return { step: ['Write', 'Edit'].includes(tool) ? 'write' : 'look' };
  }
  return null;
}

/**
 * Run the agent once in `cwd`.
 * @param {{agent: {name: string, file: string, args: string[]}, cwd: string, prompt: string, model?: string,
 *   readOnly?: boolean, onStep?: (step: 'think'|'look'|'write') => void, signal?: AbortSignal}} o
 * @returns {Promise<string>} the agent's last message. Rejects with an Error that has `.code`.
 */
export function runAgent({ agent, cwd, prompt, model, readOnly = false, onStep, signal }) {
  const args = agent.name === 'codex'
    ? [...CODEX_ARGS, '--sandbox', readOnly ? 'read-only' : 'workspace-write', ...(model ? ['-m', model] : []), '-']
    : [...CLAUDE_ARGS, '--model', model || 'sonnet', '--tools', readOnly ? '' : 'Read,Write,Edit,Glob,Grep'];
  const env = { ...process.env };
  // Set when Clickmade itself was started by an agent; a nested run must not inherit them.
  for (const key of Object.keys(env)) if (/^CLAUDE_?CODE/.test(key) && !/OAUTH|USE_|GIT_BASH|CONFIG/.test(key)) delete env[key];

  return new Promise((resolve, reject) => {
    const fail = (code, message) => reject(Object.assign(new Error(message || code), { code }));
    if (signal?.aborted) return fail('interrupted');
    const child = spawn(agent.file, [...agent.args, ...args], {
      cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
    let text = null, error = null, stderr = '';
    const stop = () => killTree(child);
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (e) => fail('no-agent', e.message));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const event = readEvent(agent.name, line);
      if (event?.step) onStep?.(event.step);
      if (event?.text !== undefined) text = event.text;
      if (event?.completed) error = null;
      if (event?.error !== undefined) error = event.error;
    });
    child.on('close', (exit) => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return fail('interrupted');
      if (error !== null) return fail(errorCode(error), error);
      if (exit !== 0 || text === null) return fail(errorCode(stderr), stderr.trim() || `exit ${exit}`);
      resolve(text);
    });
  });
}

function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}
