// Orchestrates project lifecycle: brief, parallel drafts, edits, checks, and publishing.
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DRAFTS, replaceDir, stripSymlinks } from './store.js';
import { keysIn, missingFacts, invalidWhatsAppFacts, buildDist } from './tokens.js';
import { findAgents, runAgent } from './agent.js';
import {
  KEY_RE,
  humanizeKey,
  briefPrompt,
  parseBrief,
  draftPrompt,
  changePrompt,
  repairPrompt,
} from './prompts.js';
import { strangerTest, openBrowser } from './check.js';
import * as defaultPublish from './publish.js';

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_WISH_LEN = 2000;
const MAX_FACT_LEN = 2000;
const MAX_REQ_LEN = 4000;
const UPLOAD_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;

const factsHashOf = (facts) => {
  const entries = Object.entries(facts ?? {})
    .map(([k, v]) => [k, String(v ?? '').trim()])
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 12);
};

function refreshCheckStale(state) {
  if (!state?.check) return;
  if (['running', 'fixing'].includes(state.check.status)) {
    state.check.stale = false;
    return;
  }
  state.check.stale = state.check.version !== state.current || state.check.factsHash !== factsHashOf(state.facts);
}

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message || code), { status, code, ...extra });
}

async function hasValidIndex(dir) {
  const file = path.join(dir, 'index.html');
  const info = await fs.lstat(file).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  const html = await fs.readFile(file, 'utf8').catch(() => '');
  return html.trim().length >= 20 && /<!doctype|<html|<body/i.test(html);
}

async function syncFactKeys(state, dir, { setSiteKeys = false } = {}) {
  const keys = (await keysIn(dir).catch(() => [])).filter((k) => KEY_RE.test(k));
  let changed = false;
  if (setSiteKeys) {
    const prev = Array.isArray(state.siteKeys) ? state.siteKeys : [];
    if (prev.length !== keys.length || prev.some((k, i) => k !== keys[i])) {
      state.siteKeys = keys;
      changed = true;
    }
  }
  if (!state.brief) return changed;
  for (const key of keys) {
    if (!state.brief.facts.some((f) => f.key === key)) {
      state.brief.facts.push({ key, label: humanizeKey(key), example: '', required: true });
      changed = true;
    }
  }
  return changed;
}

const findingKey = (f) => `${f.kind}|${f.view}|${f.selector ?? ''}`;

export class Flow {
  constructor({
    store,
    agents,
    model,
    agentName,
    previewOrigin = '',
    checkFn = strangerTest,
    publishMod = defaultPublish,
    env = process.env,
  }) {
    this.store = store;
    this.fixedAgents = agents;
    this.model = model;
    this.defaultAgentName = agentName;
    this.previewOrigin = previewOrigin;
    this.checkFn = checkFn;
    this.publishMod = publishMod;
    this.env = env;
    this.events = new EventEmitter();
    this.events.setMaxListeners(50);
    this.states = new Map();
    this.controllers = new Map();
    this.briefing = new Set();
    this.draining = new Set();
    this.locks = new Map();
    this.stopping = false;
    this.doctorCache = null;
    this.cloudflareCache = null;
  }

  acquireLock(id, owner) {
    if (this.locks.has(id)) return false;
    this.locks.set(id, owner);
    return true;
  }

  releaseLock(id, owner) {
    if (this.locks.get(id) === owner) this.locks.delete(id);
  }

  get isBusy() {
    return (id) => this.locks.has(id);
  }

  setPreviewOrigin(origin) {
    this.previewOrigin = origin;
  }

  getAgents() {
    return this.fixedAgents ?? findAgents(this.env);
  }

  pickAgent(preferred) {
    const list = this.getAgents();
    if (preferred) {
      const exact = list.find((a) => a.name === preferred);
      if (exact) return exact;
    }
    return list[0] ?? null;
  }

  emit(event) {
    refreshCheckStale(event?.state);
    this.events.emit('change', event);
  }

  async withAbort(id, work) {
    const controller = new AbortController();
    let set = this.controllers.get(id);
    if (!set) {
      set = new Set();
      this.controllers.set(id, set);
    }
    set.add(controller);
    try {
      return await work(controller.signal);
    } finally {
      set.delete(controller);
      if (set.size === 0) this.controllers.delete(id);
    }
  }

  stopAll() {
    this.stopping = true;
    for (const set of this.controllers.values()) {
      for (const c of set) c.abort();
    }
  }

  async recover() {
    const states = await this.store.list();
    for (const state of states) {
      let dirty = false;
      let siteInterrupted = false;
      if (state.phase === 'drafting' && !state.brief && !state.briefError) {
        state.briefError = 'interrupted';
        dirty = true;
      }
      for (const d of DRAFTS) {
        if (['waiting', 'working'].includes(state.drafts?.[d]?.status)) {
          state.drafts[d] = { status: 'failed', error: 'interrupted' };
          dirty = true;
        }
      }
      for (const r of state.requests ?? []) {
        if (['waiting', 'working'].includes(r.status)) {
          if (r.status === 'working') siteInterrupted = true;
          r.status = 'failed';
          r.error = 'interrupted';
          delete r.step;
          dirty = true;
        }
      }
      if (state.check && ['running', 'fixing'].includes(state.check.status)) {
        if (state.check.status === 'fixing') siteInterrupted = true;
        state.check.status = 'failed';
        state.check.error = 'interrupted';
        delete state.check.progress;
        dirty = true;
      }
      if (state.publish?.status === 'working') {
        state.publish = { status: 'failed', error: 'interrupted' };
        dirty = true;
      }
      // Restore if work was interrupted, if a rename left .site.tmp/.site.old behind, or if site/ is missing/corrupt.
      const entries = await fs.readdir(this.store.dir(state.id)).catch(() => []);
      const siteTemps = entries.filter((name) => /^\.site\.(tmp|old)-/.test(name));
      const siteValid = state.phase !== 'edit' || (await hasValidIndex(this.store.dir(state.id, 'site')));
      const needsRestore = (siteInterrupted || siteTemps.length > 0 || !siteValid || Boolean(state.recoverError))
        && state.current > 0
        && state.versions?.some((v) => v.n === state.current);
      if (needsRestore) {
        try {
          await this.store.restore(state, state.current);
          delete state.recoverError;
        } catch {
          state.recoverError = 'rollback-failed';
        }
        dirty = true;
      }
      if (!state.recoverError) {
        for (const name of siteTemps) {
          await fs.rm(this.store.dir(state.id, name), { recursive: true, force: true }).catch(() => {});
        }
      }
      if (state.phase === 'edit') {
        if (await syncFactKeys(state, this.store.dir(state.id, 'site'), { setSiteKeys: true })) dirty = true;
      }
      refreshCheckStale(state);
      if (dirty) await this.store.save(state);
      this.states.set(state.id, state);
    }
  }

  async doctor({ refresh = false } = {}) {
    if (this.doctorCache && !refresh) return this.doctorCache;
    const agents = this.getAgents().map((a) => a.name);
    let hasBrowser = true;
    if (this.checkFn === strangerTest) {
      try {
        const b = await openBrowser();
        await b.close();
        hasBrowser = true;
      } catch {
        hasBrowser = false;
      }
    }
    this.doctorCache = { agents, hasBrowser };
    return this.doctorCache;
  }

  async cloudflareStatus({ refresh = false } = {}) {
    if (this.cloudflareCache && !refresh) return this.cloudflareCache;
    const cloudflare = await this.publishMod.whoami().catch(() => ({ signedIn: false }));
    this.cloudflareCache = cloudflare;
    return cloudflare;
  }

  async listProjects() {
    const disk = await this.store.list();
    return disk.map((s) => {
      const out = this.states.get(s.id) ?? s;
      refreshCheckStale(out);
      return out;
    });
  }

  async getProject(id) {
    if (this.states.has(id)) {
      const state = this.states.get(id);
      refreshCheckStale(state);
      return state;
    }
    try {
      const state = await this.store.load(id);
      refreshCheckStale(state);
      this.states.set(id, state);
      return state;
    } catch (e) {
      if (e.code === 'ENOENT' || /bad project id/.test(e.message)) {
        throw httpError(404, 'not-found', 'Project not found');
      }
      throw e;
    }
  }

  async createProject({ wish, lang = 'en', agentName }) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    const cleanWish = String(wish ?? '').trim();
    if (!cleanWish) throw httpError(400, 'empty', 'Describe what you want to build');
    if (cleanWish.length > MAX_WISH_LEN) {
      throw httpError(400, 'too-long', `Keep your idea under ${MAX_WISH_LEN} characters`);
    }
    const agent = this.pickAgent(agentName || this.defaultAgentName);
    if (!agent) throw httpError(400, 'no-agent', 'No coding agent found');
    const state = await this.store.create({
      wish: cleanWish,
      lang: lang === 'vi' ? 'vi' : 'en',
      agent: agent.name,
    });
    this.states.set(state.id, state);
    this.emit({ type: 'created', id: state.id, state });
    void this.runBriefAndDrafts(state.id).catch(() => {});
    return state;
  }

  async runBriefAndDrafts(id) {
    if (this.stopping || this.briefing.has(id)) return;
    this.briefing.add(id);
    try {
      const state = await this.getProject(id);
      const agent = this.pickAgent(state.agent);
      if (!agent) {
        state.briefError = 'no-agent';
        for (const d of DRAFTS) state.drafts[d] = { status: 'failed', error: 'no-agent' };
        await this.store.save(state);
        this.emit({ type: 'brief', id, state });
        return;
      }

      state.briefError = null;
      state.phase = 'drafting';
      for (const d of DRAFTS) state.drafts[d] = { status: 'waiting' };
      await this.store.save(state);
      this.emit({ type: 'brief', id, state });

      let brief;
      try {
        brief = await this.withAbort(id, async (signal) => {
          const raw1 = await runAgent({
            agent,
            cwd: this.store.dir(id),
            prompt: briefPrompt({ wish: state.wish, lang: state.lang }),
            model: this.model,
            readOnly: true,
            signal,
          });
          try {
            return parseBrief(raw1);
          } catch (parseErr) {
            const raw2 = await runAgent({
              agent,
              cwd: this.store.dir(id),
              prompt: briefPrompt({ wish: state.wish, lang: state.lang, retryError: parseErr.message }),
              model: this.model,
              readOnly: true,
              signal,
            });
            return parseBrief(raw2);
          }
        });
      } catch (err) {
        const code = err.code || 'unknown';
        state.briefError = code;
        for (const d of DRAFTS) state.drafts[d] = { status: 'failed', error: code };
        await this.store.save(state);
        this.emit({ type: 'brief', id, state });
        return;
      }

      state.brief = brief;
      state.phase = 'pick';
      for (const d of DRAFTS) state.drafts[d] = { status: 'working', step: 'think' };
      await this.store.save(state);
      this.emit({ type: 'brief', id, state });

      await Promise.allSettled(DRAFTS.map((d, i) => this.runSingleDraft(id, d, i)));
    } finally {
      this.briefing.delete(id);
    }
  }

  async runSingleDraft(id, draft, idx) {
    if (this.stopping) return;
    const state = await this.getProject(id);
    const direction = state.brief?.directions?.[idx];
    const agent = this.pickAgent(state.agent);
    if (!agent || !direction) {
      state.drafts[draft] = { status: 'failed', error: agent ? 'unknown' : 'no-agent' };
      await this.store.save(state);
      this.emit({ type: 'draft', id, draft, state });
      return;
    }

    const draftDir = this.store.dir(id, 'drafts', draft);
    state.drafts[draft] = { status: 'working', step: 'think' };
    this.emit({ type: 'draft', id, draft, state });

    try {
      await fs.rm(draftDir, { recursive: true, force: true });
      await fs.mkdir(draftDir, { recursive: true });
      await this.withAbort(id, (signal) => runAgent({
        agent,
        cwd: draftDir,
        prompt: draftPrompt({ wish: state.wish, lang: state.lang, brief: state.brief, direction }),
        model: this.model,
        signal,
        onStep: (step) => {
          if (state.drafts[draft].status === 'working' && state.drafts[draft].step !== step) {
            state.drafts[draft].step = step;
            this.emit({ type: 'draft', id, draft, state });
          }
        },
      }));
      await stripSymlinks(draftDir);
      if (!(await hasValidIndex(draftDir))) {
        state.drafts[draft] = { status: 'failed', error: 'empty' };
      } else {
        await syncFactKeys(state, draftDir);
        state.drafts[draft] = { status: 'ready' };
      }
    } catch (err) {
      state.drafts[draft] = { status: 'failed', error: err.code || 'unknown' };
    }
    await this.store.save(state);
    this.emit({ type: 'draft', id, draft, state });
  }

  async retryDraft(id, draft) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    if (!DRAFTS.includes(draft)) throw httpError(400, 'bad-draft', 'Unknown draft');
    const state = await this.getProject(id);
    if (!state.brief) {
      void this.runBriefAndDrafts(id).catch(() => {});
      return state;
    }
    if (state.drafts[draft]?.status === 'working') return state;
    state.drafts[draft] = { status: 'working', step: 'think' };
    await this.store.save(state);
    this.emit({ type: 'draft', id, draft, state });
    void this.runSingleDraft(id, draft, DRAFTS.indexOf(draft)).catch(() => {});
    return state;
  }

  async updateFacts(id, patch) {
    const state = await this.getProject(id);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw httpError(400, 'bad-input', 'Invalid facts');
    }
    for (const [k, v] of Object.entries(patch)) {
      if (!KEY_RE.test(k)) continue;
      const val = String(v ?? '');
      if (val.length > MAX_FACT_LEN) {
        throw httpError(400, 'too-long', `Keep each detail under ${MAX_FACT_LEN} characters`);
      }
    }
    for (const [k, v] of Object.entries(patch)) {
      if (!KEY_RE.test(k)) continue;
      state.facts[k] = String(v ?? '');
    }
    refreshCheckStale(state);
    await this.store.save(state);
    this.emit({ type: 'facts', id, state });
    return state;
  }

  async chooseDraft(id, draft) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    if (!DRAFTS.includes(draft)) throw httpError(400, 'bad-draft', 'Unknown draft');
    const owner = 'choose';
    if (!this.acquireLock(id, owner)) throw httpError(409, 'busy', 'Wait for current work to finish');
    try {
      const state = await this.getProject(id);
      if (state.drafts[draft]?.status !== 'ready') throw httpError(409, 'not-ready', 'Draft is not ready yet');
      const draftDir = this.store.dir(id, 'drafts', draft);
      const siteDir = this.store.dir(id, 'site');
      await replaceDir(draftDir, siteDir);
      await stripSymlinks(siteDir);
      await syncFactKeys(state, siteDir, { setSiteKeys: true });
      state.chosen = draft;
      state.phase = 'edit';
      const title = state.brief?.directions?.[DRAFTS.indexOf(draft)]?.title || `Draft ${draft.toUpperCase()}`;
      await this.store.snapshot(state, title);
      refreshCheckStale(state);
      await this.store.save(state);
      this.emit({ type: 'chosen', id, state });
      return state;
    } finally {
      this.releaseLock(id, owner);
      if (!this.stopping) void this.drainRequests(id).catch(() => {});
    }
  }

  async saveUpload(id, picture) {
    if (!picture) return undefined;
    const match = String(picture.dataUrl ?? '').match(UPLOAD_RE);
    if (!match) throw httpError(400, 'bad-picture', 'Unsupported image format');
    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!buffer.length || buffer.length > MAX_UPLOAD_BYTES) {
      throw httpError(400, 'bad-picture', 'Image must be smaller than 8 MB');
    }
    const uploadsDir = this.store.dir(id, 'uploads');
    await fs.mkdir(uploadsDir, { recursive: true });
    const name = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}.${ext}`;
    await fs.writeFile(path.join(uploadsDir, name), buffer);
    return name;
  }

  async addRequest(id, { text, target, picture }) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    const state = await this.getProject(id);
    if (state.phase !== 'edit') throw httpError(409, 'not-editing', 'Pick a design first');
    const cleanText = String(text ?? '').trim();
    if (!cleanText) throw httpError(400, 'empty', 'Describe what to change');
    if (cleanText.length > MAX_REQ_LEN) {
      throw httpError(400, 'too-long', `Keep your change request under ${MAX_REQ_LEN} characters`);
    }
    const picFile = await this.saveUpload(id, picture);
    const normTarget = target && typeof target === 'object' && target.selector
      ? {
          selector: String(target.selector).slice(0, 500),
          tag: String(target.tag ?? 'element').slice(0, 40),
          text: String(target.text ?? '').slice(0, 200),
          html: String(target.html ?? '').slice(0, 1500),
        }
      : undefined;
    const req = {
      id: randomBytes(4).toString('hex'),
      text: cleanText,
      ...(normTarget ? { target: normTarget } : {}),
      ...(picFile ? { picture: picFile } : {}),
      status: 'waiting',
    };
    state.requests.push(req);
    await this.store.save(state);
    this.emit({ type: 'request', id, state });
    void this.drainRequests(id).catch(() => {});
    return { state, request: req };
  }

  async drainRequests(id) {
    if (this.stopping || this.draining.has(id)) return;
    if (!this.acquireLock(id, 'drain')) return;
    this.draining.add(id);
    try {
      const state = await this.getProject(id);
      const siteDir = this.store.dir(id, 'site');
      while (!this.stopping) {
        const req = state.requests.find((r) => r.status === 'waiting');
        if (!req) break;
        req.status = 'working';
        req.step = 'think';
        delete req.error;
        await this.store.save(state);
        this.emit({ type: 'request', id, state });

        const agent = this.pickAgent(state.agent);
        if (!agent) {
          req.status = 'failed';
          req.error = 'no-agent';
          delete req.step;
          await this.store.save(state);
          this.emit({ type: 'request', id, state });
          continue;
        }

        try {
          if (req.picture) {
            const siteUploads = path.join(siteDir, 'uploads');
            await fs.mkdir(siteUploads, { recursive: true });
            await fs.copyFile(this.store.dir(id, 'uploads', req.picture), path.join(siteUploads, req.picture));
          }
          const reply = await this.withAbort(id, (signal) => runAgent({
            agent,
            cwd: siteDir,
            prompt: changePrompt({ wish: state.wish, lang: state.lang, request: req }),
            model: this.model,
            signal,
            onStep: (step) => {
              if (req.status === 'working' && req.step !== step) {
                req.step = step;
                this.emit({ type: 'request', id, state });
              }
            },
          }));
          await stripSymlinks(siteDir);
          if (!(await hasValidIndex(siteDir))) {
            if (state.current) await this.store.restore(state, state.current);
            req.status = 'failed';
            req.error = 'empty';
          } else {
            await syncFactKeys(state, siteDir, { setSiteKeys: true });
            const v = await this.store.snapshot(state, req.text.slice(0, 48));
            req.status = 'done';
            req.reply = String(reply ?? '').trim().slice(0, 400);
            req.version = v;
          }
        } catch (err) {
          let code = err.code || 'unknown';
          if (state.current) {
            try {
              await this.store.restore(state, state.current);
            } catch {
              code = 'rollback-failed';
            }
          }
          req.status = 'failed';
          req.error = code;
        }
        delete req.step;
        refreshCheckStale(state);
        await this.store.save(state);
        this.emit({ type: 'request', id, state });
      }
    } finally {
      this.draining.delete(id);
      this.releaseLock(id, 'drain');
    }
  }

  async retryRequest(id, reqId) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    const state = await this.getProject(id);
    const req = state.requests.find((r) => r.id === reqId);
    if (!req) throw httpError(404, 'not-found', 'Request not found');
    if (req.status !== 'failed') throw httpError(409, 'not-failed', 'Only failed requests can be retried');
    req.status = 'waiting';
    delete req.error;
    await this.store.save(state);
    this.emit({ type: 'request', id, state });
    void this.drainRequests(id).catch(() => {});
    return state;
  }

  async restoreVersion(id, n) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    if (!this.acquireLock(id, 'restore')) {
      throw httpError(409, 'busy', 'Wait for current work to finish');
    }
    try {
      const state = await this.getProject(id);
      const ver = Number(n);
      if (!state.versions.some((v) => v.n === ver)) {
        throw httpError(404, 'not-found', 'Version not found');
      }
      await this.store.restore(state, ver);
      delete state.recoverError;
      await stripSymlinks(this.store.dir(id, 'site'));
      await syncFactKeys(state, this.store.dir(id, 'site'), { setSiteKeys: true });
      refreshCheckStale(state);
      await this.store.save(state);
      this.emit({ type: 'version', id, state });
      return state;
    } finally {
      this.releaseLock(id, 'restore');
      if (!this.stopping) void this.drainRequests(id).catch(() => {});
    }
  }

  async runCheck(id) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    if (!this.acquireLock(id, 'check')) {
      throw httpError(409, 'busy', 'Wait for current work to finish');
    }
    let state;
    let previousCheck;
    let checkReplaced = false;
    try {
      state = await this.getProject(id);
      if (state.phase !== 'edit') throw httpError(409, 'not-editing', 'Pick a design first');
      previousCheck = state.check;
      const runId = `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
      state.check = {
        runId,
        version: state.current,
        factsHash: factsHashOf(state.facts),
        stale: false,
        status: 'running',
        progress: 'look',
        round: 0,
        found: [],
        repaired: [],
        left: [],
        more: {},
        tried: null,
        untested: [],
      };
      checkReplaced = true;
      await this.store.save(state);
      this.emit({ type: 'check', id, state });
      void this._executeCheck(id, runId).catch(() => {});
      return state;
    } catch (e) {
      if (state && checkReplaced) state.check = previousCheck;
      this.releaseLock(id, 'check');
      throw e;
    }
  }

  async _executeCheck(id, runId) {
    const state = await this.getProject(id);
    const siteDir = this.store.dir(id, 'site');
    const url = `${this.previewOrigin}/site/${id}/`;
    const decorate = (found, round) => found.map((f) => ({
      ...f,
      round,
      ...(f.shot ? { shotUrl: `/shots/${id}/${runId}/r${round}/${f.shot}` } : {}),
    }));
    let current = [];
    let hasFirstResult = false;
    try {
      await this.withAbort(id, async (signal) => {
        const r0 = await this.checkFn({
          url,
          outDir: this.store.dir(id, 'checks', runId, 'r0'),
          signal,
          onProgress: (p) => {
            if (state.check) {
              state.check.progress = p;
              this.emit({ type: 'check', id, state });
            }
          },
        });
        const initial = decorate(r0.found ?? [], 0);
        hasFirstResult = true;
        current = initial;
        state.check.found = initial;
        state.check.left = current;
        state.check.more = r0.more ?? {};
        state.check.tried = r0.tried ?? null;
        state.check.untested = r0.untested ?? [];
        let repairError = null;

        for (let round = 1; round <= 2 && current.length > 0 && !this.stopping; round++) {
          const agent = this.pickAgent(state.agent);
          if (!agent) {
            repairError = 'no-agent';
            break;
          }
          state.check.status = 'fixing';
          state.check.round = round;
          state.check.progress = `fixing-${round}`;
          await this.store.save(state);
          this.emit({ type: 'check', id, state });

          try {
            await runAgent({
              agent,
              cwd: siteDir,
              prompt: repairPrompt({ wish: state.wish, lang: state.lang, findings: current }),
              model: this.model,
              signal,
            });
            await stripSymlinks(siteDir);
            if (!(await hasValidIndex(siteDir))) {
              if (state.current) {
                try {
                  await this.store.restore(state, state.current);
                  repairError = 'empty';
                } catch {
                  repairError = 'rollback-failed';
                }
              } else {
                repairError = 'empty';
              }
              break;
            }
            await syncFactKeys(state, siteDir, { setSiteKeys: true });
            await this.store.snapshot(state, `Auto-fix ${round}`);
            state.check.version = state.current;
          } catch (err) {
            let code = err.code || 'unknown';
            if (state.current) {
              try {
                await this.store.restore(state, state.current);
              } catch {
                code = 'rollback-failed';
              }
            }
            repairError = code;
            break;
          }

          state.check.status = 'running';
          state.check.progress = 'look';
          await this.store.save(state);
          this.emit({ type: 'check', id, state });

          const rNext = await this.checkFn({
            url,
            outDir: this.store.dir(id, 'checks', runId, `r${round}`),
            signal,
            onProgress: (p) => {
              if (state.check) {
                state.check.progress = p;
                this.emit({ type: 'check', id, state });
              }
            },
          });
          current = decorate(rNext.found ?? [], round);
          state.check.left = current;
          state.check.more = rNext.more ?? {};
          state.check.tried = rNext.tried ?? state.check.tried;
          state.check.untested = rNext.untested ?? [];
        }

        const leftKeys = new Set(current.map(findingKey));
        const leftKindView = new Set(current.map((f) => `${f.kind}|${f.view}`));
        state.check.repaired = initial.filter((f) => (
          !leftKeys.has(findingKey(f)) && (f.selector ? true : !leftKindView.has(`${f.kind}|${f.view}`))
        ));
        state.check.left = current;
        delete state.check.progress;
        if (repairError) {
          state.check.status = 'failed';
          state.check.error = repairError;
        } else {
          state.check.status = 'done';
          delete state.check.error;
        }
      });
    } catch (err) {
      state.check.status = 'failed';
      state.check.error = err.code || 'unknown';
      state.check.left = hasFirstResult ? current : [];
      if (!hasFirstResult) state.check.tried = null;
      delete state.check.progress;
    } finally {
      try {
        refreshCheckStale(state);
        await this.store.save(state);
        this.emit({ type: 'check', id, state });
      } finally {
        this.releaseLock(id, 'check');
        if (!this.stopping) void this.drainRequests(id).catch(() => {});
      }
    }
  }

  async publish(id, { acceptTerms = false } = {}) {
    if (this.stopping) throw httpError(503, 'interrupted', 'Clickmade is closing');
    if (!this.acquireLock(id, 'publish')) {
      throw httpError(409, 'busy', 'Wait for current work to finish');
    }
    let state;
    try {
      state = await this.getProject(id);
      if (state.phase !== 'edit') throw httpError(409, 'not-editing', 'Pick a design first');
      const siteDir = this.store.dir(id, 'site');
      const missing = await missingFacts(siteDir, state.facts);
      if (missing.length > 0) {
        if (await syncFactKeys(state, siteDir, { setSiteKeys: true })) {
          await this.store.save(state);
          this.emit({ type: 'facts', id, state });
        }
        throw httpError(400, 'missing-facts', 'Fill in the missing details before publishing', { missing });
      }
      const badWa = await invalidWhatsAppFacts(siteDir, state.facts);
      if (badWa.length > 0) {
        throw httpError(400, 'invalid-whatsapp', 'WhatsApp number needs a country code (for example +84 901 234 567)', { missing: badWa });
      }
      const auth = await this.cloudflareStatus({ refresh: true });
      if (!auth.signedIn && auth.error === 'offline') {
        throw httpError(503, 'offline', 'Cannot reach Cloudflare');
      }
      if (!auth.signedIn && !acceptTerms) {
        throw httpError(400, 'terms-required', 'Accept Cloudflare terms to publish temporarily');
      }

      state.publish = { status: 'working' };
      await this.store.save(state);
      this.emit({ type: 'publish', id, state });

      await stripSymlinks(siteDir);
      const distDir = this.store.dir(id, 'dist');
      await buildDist(siteDir, distDir, state.facts);
      const deployed = await this.withAbort(id, (signal) => this.publishMod.deploySite({
        distDir,
        projectDir: this.store.dir(id),
        id: state.id,
        temporary: !auth.signedIn,
        signal,
      }));
      const qr = this.publishMod.qrSvg(deployed.url);
      state.live = { ...deployed, qr, version: state.current, at: new Date().toISOString() };
      state.publish = { status: 'idle' };
      await this.store.save(state);
      this.emit({ type: 'publish', id, state });
      return state;
    } catch (err) {
      if (err.status && err.status < 500 && err.code !== 'offline') throw err;
      const code = err.code || 'unknown';
      if (state) {
        state.publish = { status: 'failed', error: code };
        await this.store.save(state).catch(() => {});
        this.emit({ type: 'publish', id, state });
      }
      throw httpError(code === 'offline' ? 503 : 500, code, err.message);
    } finally {
      this.releaseLock(id, 'publish');
      if (!this.stopping) void this.drainRequests(id).catch(() => {});
    }
  }
}
