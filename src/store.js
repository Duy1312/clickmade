// Projects on disk. One folder per project, one JSON file for its state.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DRAFTS = ['a', 'b', 'c'];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function slugify(text) {
  const plain = text.replace(/[đĐ]/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return plain.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '') || 'site';
}

/** `rel` inside `root`, or null when it would leave it. */
export function inside(root, rel) {
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  return full === base || full.startsWith(base + path.sep) ? full : null;
}

export class Store {
  constructor(root) {
    this.root = path.resolve(root);
    this.writes = new Map();
  }

  dir(id, ...rest) {
    if (!ID.test(id)) throw new Error('bad project id');
    return path.join(this.root, id, ...rest);
  }

  async create({ wish, lang, agent }) {
    const id = `${slugify(wish)}-${randomBytes(2).toString('hex')}`;
    const state = {
      v: 1, id, wish, lang, agent, createdAt: new Date().toISOString(),
      phase: 'drafting', brief: null, briefError: null, facts: {},
      drafts: Object.fromEntries(DRAFTS.map((d) => [d, { status: 'waiting' }])),
      chosen: null, versions: [], current: 0, requests: [],
      check: null, live: null, publish: { status: 'idle' },
    };
    for (const d of DRAFTS) await fs.mkdir(this.dir(id, 'drafts', d), { recursive: true });
    await this.save(state);
    return state;
  }

  async load(id) {
    return JSON.parse(await fs.readFile(this.dir(id, 'state.json'), 'utf8'));
  }

  /** Writes for one project run one after another; a crash leaves the old file. */
  save(state) {
    const file = this.dir(state.id, 'state.json');
    const body = JSON.stringify(state, null, 1);
    const next = (this.writes.get(state.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      await fs.writeFile(`${file}.tmp`, body);
      await retry(() => fs.rename(`${file}.tmp`, file));
    });
    this.writes.set(state.id, next);
    return next;
  }

  async list() {
    const names = await fs.readdir(this.root).catch(() => []);
    const states = await Promise.all(names.filter((n) => ID.test(n)).map((n) => this.load(n).catch(() => null)));
    return states.filter(Boolean).sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  }

  /** Keep the present content of site/ as a new version. */
  async snapshot(state, label) {
    const n = (state.versions.at(-1)?.n ?? 0) + 1;
    await fs.cp(this.dir(state.id, 'site'), this.dir(state.id, 'versions', String(n)), { recursive: true });
    state.versions.push({ n, label, at: new Date().toISOString() });
    state.current = n;
    return n;
  }

  /** Put version `n` back into site/. */
  async restore(state, n) {
    if (!state.versions.some((v) => v.n === n)) throw new Error('no such version');
    await replaceDir(this.dir(state.id, 'versions', String(n)), this.dir(state.id, 'site'));
    state.current = n;
  }
}

export async function replaceDir(from, to) {
  const parent = path.dirname(to);
  const stamp = `${process.pid}-${Date.now()}-${randomBytes(2).toString('hex')}`;
  const tmp = path.join(parent, `.${path.basename(to)}.tmp-${stamp}`);
  const old = path.join(parent, `.${path.basename(to)}.old-${stamp}`);
  await fs.mkdir(parent, { recursive: true });
  await fs.cp(from, tmp, { recursive: true });
  const hadOld = await fs.lstat(to).then(() => true, () => false);
  try {
    if (hadOld) await retry(() => fs.rename(to, old));
    await retry(() => fs.rename(tmp, to));
  } catch (err) {
    if (hadOld) await retry(() => fs.rename(old, to)).catch(() => {});
    await retry(() => fs.rm(tmp, { recursive: true, force: true })).catch(() => {});
    throw err;
  }
  if (hadOld) await retry(() => fs.rm(old, { recursive: true, force: true })).catch(() => {});
}

/** Remove symbolic links, junctions, and special files inside `dir` without following them. */
export async function stripSymlinks(dir) {
  const info = await fs.lstat(dir).catch(() => null);
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await fs.rm(dir, { force: true });
    return;
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.unlink(full).catch(() => fs.rm(full, { force: true }));
    } else if (entry.isDirectory()) {
      await stripSymlinks(full);
    } else if (!entry.isFile()) {
      await fs.rm(full, { force: true });
    }
  }
}

// Windows refuses to rename or delete a file for a moment while a virus scanner or the preview reads it.
export async function retry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === 8 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 40 * (i + 1)));
    }
  }
}
