import { STRINGS } from './strings.js';

const TOKEN = document.querySelector('meta[name="clickmade-token"]')?.content || '';
const PREVIEW = document.querySelector('meta[name="clickmade-preview"]')?.content || '';

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'open') node[k] = Boolean(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
};

function detectLang() {
  const saved = localStorage.getItem('clickmade-lang');
  if (saved === 'en' || saved === 'vi') return saved;
  return /^vi/i.test(navigator.language || '') ? 'vi' : 'en';
}

const state = {
  lang: detectLang(),
  doctor: null,
  cloudflare: null,
  cloudflareLoading: false,
  choosing: false,
  projects: [],
  project: null,
  screen: 'wish', // wish | table | edit | check | live
  view: 'phone', // phone | desktop
  pickMode: true,
  target: null,
  picture: null, // { name, dataUrl }
  wishText: '',
  changeText: '',
  termsAccepted: false,
  actionError: null,
  missingPublishKeys: [],
  invalidPublishKeys: [],
  liveShownKeys: [],
  factsTimer: null,
  pendingFacts: {},
  factsStamp: 0,
  countdownTimer: null,
  previewObservers: [],
  renderedKey: '',
};

const t = () => STRINGS[state.lang];
const errText = (code) => t().errors[code] || t().errors.unknown;
const stepText = (step) => (step === 'write' ? t().stepWrite : step === 'look' ? t().stepLook : t().stepThink);

function announce(msg) {
  const live = document.getElementById('live-status');
  if (live) live.textContent = msg;
}

async function api(url, opts = {}) {
  const headers = { 'x-clickmade-token': TOKEN, ...(opts.body ? { 'content-type': 'application/json' } : {}) };
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || 'unknown');
    err.code = data.error || 'unknown';
    err.missing = data.missing;
    throw err;
  }
  return data;
}

function clearObservers() {
  for (const ro of state.previewObservers) ro.disconnect();
  state.previewObservers = [];
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
}

function parseQrSvg(svgString) {
  const doc = new DOMParser().parseFromString(String(svgString || ''), 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.localName !== 'svg') return null;
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', t().liveQrAlt);
  return document.importNode(svg, true);
}

function scaledPreview(src, { title, mode, isEditor = false, idSuffix = '' }) {
  const logicalW = mode === 'phone' ? 375 : 1280;
  const logicalH = mode === 'phone' ? (isEditor ? 660 : 580) : 800;
  const shell = el('div', {
    class: `preview-frame-shell${mode === 'phone' ? ' preview-phone' : ''}`,
    'data-preview-key': idSuffix,
  });
  const frame = el('iframe', {
    src,
    title,
    style: `width:${logicalW}px;height:${logicalH}px;`,
    sandbox: 'allow-scripts allow-forms allow-same-origin allow-popups allow-modals',
  });
  shell.append(frame);

  const fit = () => {
    const w = shell.clientWidth;
    if (!w) return;
    const scale = Math.min(1, w / logicalW);
    frame.style.transform = `scale(${scale})`;
    frame.style.transformOrigin = 'top left';
    if (scale < 1) {
      frame.style.marginLeft = '0';
      shell.style.height = `${Math.max(220, Math.round(logicalH * scale))}px`;
    } else {
      frame.style.marginLeft = `${Math.max(0, Math.floor((w - logicalW) / 2))}px`;
      shell.style.height = `${logicalH}px`;
    }
  };
  const ro = new ResizeObserver(fit);
  ro.observe(shell);
  state.previewObservers.push(ro);
  requestAnimationFrame(fit);

  if (isEditor) {
    frame.addEventListener('load', () => {
      frame.contentWindow?.postMessage({ cm: 'pick-mode', on: state.pickMode }, PREVIEW);
    });
  }
  return { shell, frame };
}

function updateNav() {
  document.documentElement.lang = state.lang;
  document.title = t().brand;
  document.getElementById('lang-btn').textContent = t().langSwitch;
  const nav = document.getElementById('step-nav');
  nav.replaceChildren();
  if (!state.project) {
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  const hasEdit = state.project.phase === 'edit';
  const items = [
    ['wish', t().navBack, false],
    ['table', t().navTable, false],
    ['edit', t().navEdit, !hasEdit],
    ['check', t().navCheck, !hasEdit],
    ['live', t().navLive, !hasEdit],
  ];
  for (const [screen, label, disabled] of items) {
    nav.append(el('button', {
      type: 'button',
      class: `step-btn${state.screen === screen ? ' active' : ''}`,
      'aria-current': state.screen === screen ? 'step' : null,
      disabled,
      text: label,
      onclick: () => {
        state.actionError = null;
        if (screen === 'wish') {
          state.project = null;
          state.screen = 'wish';
          state.liveShownKeys = [];
          render();
          loadProjects();
        } else {
          if (screen !== 'live') state.liveShownKeys = [];
          state.screen = screen;
          render();
        }
      },
    }));
  }
}

function renderBannerError() {
  const code = state.actionError || state.project?.recoverError;
  if (!code) return null;
  return el('div', { class: 'banner banner-error', role: 'alert' },
    el('span', { text: errText(code) }),
    state.actionError ? el('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      text: t().dismiss,
      onclick: () => { state.actionError = null; updateBannerSlot(); },
    }) : null,
  );
}

function bannerSlot() {
  const slot = el('div', { id: 'banner-slot' });
  const banner = renderBannerError();
  if (banner) slot.append(banner);
  return slot;
}

function updateBannerSlot() {
  const slot = document.getElementById('banner-slot');
  if (!slot) return;
  const banner = renderBannerError();
  slot.replaceChildren(...(banner ? [banner] : []));
}

function viewToggle() {
  return el('div', { class: 'seg', role: 'group', 'aria-label': 'Screen size' },
    el('button', {
      type: 'button',
      'aria-pressed': String(state.view === 'phone'),
      text: t().viewPhone,
      onclick: () => { state.view = 'phone'; render(); },
    }),
    el('button', {
      type: 'button',
      'aria-pressed': String(state.view === 'desktop'),
      text: t().viewDesktop,
      onclick: () => { state.view = 'desktop'; render(); },
    }),
  );
}

function scheduleFactSave(key, value) {
  if (!state.project) return;
  state.project.facts[key] = value;
  state.pendingFacts[key] = value;
  clearTimeout(state.factsTimer);
  state.factsTimer = setTimeout(() => flushFacts(), 250);
}

async function flushFacts() {
  clearTimeout(state.factsTimer);
  if (!state.project) return;
  const patch = { ...state.pendingFacts };
  if (!Object.keys(patch).length) return;
  state.pendingFacts = {};
  const projectId = state.project.id;
  try {
    const updated = await api(`/api/projects/${encodeURIComponent(projectId)}/facts`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    if (state.project?.id === projectId) {
      state.project = { ...updated, facts: { ...updated.facts, ...state.pendingFacts } };
      state.factsStamp++;
      // Clear edited keys from invalid/missing publish blockers so user can retry Publish immediately.
      let cleared = false;
      for (const k of Object.keys(patch)) {
        if (state.invalidPublishKeys.includes(k)) {
          state.invalidPublishKeys = state.invalidPublishKeys.filter((x) => x !== k);
          cleared = true;
        }
        if (state.missingPublishKeys.includes(k) && String(patch[k] ?? '').trim()) {
          state.missingPublishKeys = state.missingPublishKeys.filter((x) => x !== k);
          cleared = true;
        }
      }
      if (cleared && state.actionError === 'invalid-whatsapp' && !state.invalidPublishKeys.length) {
        state.actionError = null;
      }
      // Reload visible preview iframes in place without resetting scroll/focus on inputs.
      for (const frame of document.querySelectorAll('.preview-frame-shell iframe')) {
        try { frame.src = frame.src; } catch {}
      }
      if (state.screen === 'live') {
        patchLiveInPlace();
      }
      announce(t().saved);
    }
  } catch (e) {
    Object.assign(state.pendingFacts, patch);
    state.actionError = e.code;
    render();
  }
}

function buildFactField(f, { isMissing = false } = {}) {
  const inputId = `fact-${f.key}`;
  return el('div', { class: 'field', 'data-fact-field': f.key },
    el('label', { for: inputId, text: f.label + (f.required === false ? '' : ' *') }),
    el('input', {
      id: inputId,
      type: 'text',
      maxlength: '2000',
      value: state.project.facts?.[f.key] ?? '',
      placeholder: f.example || '',
      style: isMissing ? 'border-color:#A33719;background:#FDF2EE' : null,
      oninput: (e) => scheduleFactSave(f.key, e.target.value),
      onblur: () => flushFacts(),
    }),
  );
}

function factsForm(factsList, { highlightKeys = [] } = {}) {
  if (!factsList?.length) {
    return el('p', { class: 'muted', text: t().factsNone });
  }
  const hi = new Set(highlightKeys);
  return el('div', { class: 'grid-facts' }, factsList.map((f) => {
    const isMissing = hi.has(f.key) && (!String(state.project.facts?.[f.key] ?? '').trim() || state.invalidPublishKeys.includes(f.key));
    return buildFactField(f, { isMissing });
  }));
}

function buildDoctorBanners() {
  const box = el('div', { id: 'doctor-banners', class: 'stack-sm' });
  if (state.doctor && !state.doctor.agents?.length) {
    box.append(el('div', { class: 'banner banner-warn', role: 'alert' },
      el('span', { text: t().doctorNoAgent }),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: t().doctorRecheck, onclick: () => loadDoctor(true) }),
    ));
  }
  if (state.doctor && !state.doctor.hasBrowser) {
    box.append(el('div', { class: 'banner banner-warn', role: 'alert' },
      el('span', { text: t().doctorNoBrowser }),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: t().doctorRecheck, onclick: () => loadDoctor(true) }),
    ));
  }
  if (!box.childElementCount) box.hidden = true;
  return box;
}

function buildProjectsSection() {
  return el('section', { id: 'projects-section', class: 'stack-sm' },
    el('h2', { text: t().projectsTitle }),
    state.projects.length === 0
      ? el('div', { class: 'card muted', text: t().projectsEmpty })
      : el('div', { class: 'project-list' }, state.projects.map((p) => {
          const statusLabel = p.live?.url
            ? t().projectLive
            : p.phase === 'edit' ? t().phaseEdit
            : p.phase === 'pick' ? t().phasePick
            : t().phaseDrafting;
          return el('article', { class: 'card stack-sm' },
            el('div', { class: 'row space-between' },
              el('h3', { text: p.brief?.name || p.wish.slice(0, 48) }),
              el('span', { class: `badge${p.live?.url ? ' badge-ok' : ''}`, text: statusLabel }),
            ),
            el('p', { class: 'muted', style: 'margin:0', text: p.wish }),
            el('div', {},
              el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-sm',
                text: t().resume,
                onclick: () => openProject(p.id),
              }),
            ),
          );
        })),
  );
}

function patchDoctor() {
  if (state.screen !== 'wish' && state.project) return;
  const banners = document.getElementById('doctor-banners');
  if (banners) banners.replaceWith(buildDoctorBanners());
  const btn = document.getElementById('wish-submit-btn');
  if (btn) btn.disabled = Boolean(state.doctor && !state.doctor.agents?.length);
  const line = document.getElementById('doctor-agent-line');
  if (line) {
    const hasAgent = Boolean(state.doctor?.agents?.length);
    line.hidden = !hasAgent;
    line.textContent = hasAgent
      ? `${t().doctorUsing}: ${state.doctor.agents[0] === 'claude' ? 'Claude Code' : 'Codex'}`
      : '';
  }
}

function patchProjects() {
  if (state.screen !== 'wish' && state.project) return;
  const sec = document.getElementById('projects-section');
  if (sec) sec.replaceWith(buildProjectsSection());
}

function renderWish() {
  const wrap = el('div', { class: 'stack' });
  wrap.append(buildDoctorBanners());
  wrap.append(bannerSlot());

  const wishInput = el('textarea', {
    id: 'wish-input',
    maxlength: '2000',
    placeholder: t().wishPlaceholder,
    oninput: (e) => { state.wishText = e.target.value; },
  });
  wishInput.value = state.wishText;

  const hasAgent = Boolean(state.doctor?.agents?.length);
  const form = el('form', {
    class: 'card stack',
    onsubmit: async (e) => {
      e.preventDefault();
      state.actionError = null;
      const text = state.wishText.trim();
      if (!text) return;
      try {
        const proj = await api('/api/projects', {
          method: 'POST',
          body: JSON.stringify({ wish: text, lang: state.lang }),
        });
        state.wishText = '';
        state.project = proj;
        state.screen = 'table';
        render();
      } catch (err) {
        state.actionError = err.code;
        render();
      }
    },
  },
    el('div', {},
      el('h1', { text: t().wishTitle }),
      el('p', { class: 'lead', text: t().wishLead }),
    ),
    el('div', { class: 'field' },
      el('label', { for: 'wish-input', text: t().wishLabel }),
      wishInput,
    ),
    el('div', { class: 'row space-between' },
      el('p', { class: 'tiny', style: 'margin:0', text: t().wishQuotaNote }),
      el('button', {
        type: 'submit',
        id: 'wish-submit-btn',
        class: 'btn',
        disabled: state.doctor && !state.doctor.agents?.length,
        text: t().wishSubmit,
      }),
    ),
    el('p', {
      id: 'doctor-agent-line',
      class: 'tiny',
      style: 'margin:0',
      hidden: !hasAgent,
      text: hasAgent ? `${t().doctorUsing}: ${state.doctor.agents[0] === 'claude' ? 'Claude Code' : 'Codex'}` : '',
    }),
  );
  wrap.append(form);

  const starters = el('section', { class: 'stack-sm' },
    el('h2', { text: t().wishStartersTitle }),
    el('div', { class: 'starters' }, t().wishStarters.map((s) => el('button', {
      type: 'button',
      class: 'starter-btn',
      text: s,
      onclick: () => {
        state.wishText = s;
        wishInput.value = s;
        wishInput.focus();
      },
    }))),
  );
  wrap.append(starters);
  wrap.append(buildProjectsSection());
  return wrap;
}

function draftBadgeMeta(dr) {
  const badgeClass = dr.status === 'ready' ? 'badge badge-ok'
    : dr.status === 'failed' ? 'badge badge-err'
    : 'badge badge-warn';
  const badgeText = dr.status === 'ready' ? t().draftReady
    : dr.status === 'failed' ? t().draftFailed
    : dr.status === 'working' ? stepText(dr.step)
    : t().draftWaiting;
  return { badgeClass, badgeText };
}

function buildDraftBody(p, d, idx, dir, dr) {
  const box = el('div', { class: 'stack-sm', 'data-draft-body': d, 'data-draft-status': dr.status });
  if (dr.status === 'ready') {
    const { shell } = scaledPreview(`${PREVIEW}/draft/${encodeURIComponent(p.id)}/${d}/?v=${state.factsStamp}`, {
      title: dir?.title || `Option ${d.toUpperCase()}`,
      mode: state.view,
      idSuffix: `draft-${d}`,
    });
    box.append(shell);
    box.append(el('button', {
      type: 'button',
      class: 'btn',
      disabled: state.choosing,
      text: t().chooseThis,
      onclick: async () => {
        if (state.choosing) return;
        state.choosing = true;
        patchChooseButtons();
        try {
          await flushFacts();
          state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/choose`, {
            method: 'POST',
            body: JSON.stringify({ draft: d }),
          });
          state.target = null;
          state.screen = 'edit';
          render();
        } catch (e) {
          state.actionError = e.code;
          render();
        } finally {
          state.choosing = false;
          patchChooseButtons();
        }
      },
    }));
  } else if (dr.status === 'failed') {
    box.append(el('div', { class: 'preview-placeholder' },
      el('p', { class: 'muted', style: 'margin:0', text: errText(dr.error) }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary',
        text: t().tryAgain,
        onclick: async () => {
          try {
            state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/drafts/${d}/retry`, { method: 'POST' });
            render();
          } catch (e) { state.actionError = e.code; render(); }
        },
      }),
    ));
  } else {
    box.append(el('div', { class: 'preview-placeholder' },
      el('div', { class: 'spinner', 'aria-hidden': 'true' }),
      el('p', { class: 'muted', style: 'margin:0', 'data-draft-step': d, text: dr.status === 'working' ? stepText(dr.step) : t().draftWaiting }),
    ));
  }
  return box;
}

function patchChooseButtons() {
  for (const btn of document.querySelectorAll('[data-draft-status="ready"] > .btn')) {
    btn.disabled = state.choosing;
  }
}

function patchTableInPlace() {
  const p = state.project;
  if (!p?.brief) return false;
  const grid = document.querySelector('.draft-grid');
  if (!grid) return false;
  updateBannerSlot();
  const factsGrid = document.querySelector('.grid-facts');
  if (factsGrid && p.brief.facts?.length) {
    for (const f of p.brief.facts) {
      if (!factsGrid.querySelector(`[data-fact-field="${CSS.escape(f.key)}"]`)) {
        factsGrid.append(buildFactField(f));
      }
    }
  }
  ['a', 'b', 'c'].forEach((d, idx) => {
    const dir = p.brief.directions[idx];
    const dr = p.drafts[d] || { status: 'waiting' };
    const { badgeClass, badgeText } = draftBadgeMeta(dr);
    const badge = grid.querySelector(`[data-draft-badge="${d}"]`);
    if (badge) {
      badge.className = badgeClass;
      badge.textContent = badgeText;
    }
    const body = grid.querySelector(`[data-draft-body="${d}"]`);
    if (!body) return;
    if (body.getAttribute('data-draft-status') !== dr.status) {
      // Only rebuild this single card body when its status changes; keep other ready iframes mounted.
      body.replaceWith(buildDraftBody(p, d, idx, dir, dr));
    } else if (dr.status === 'working') {
      const stepEl = body.querySelector(`[data-draft-step="${d}"]`);
      if (stepEl) stepEl.textContent = stepText(dr.step);
    }
  });
  return true;
}

function renderTable() {
  const p = state.project;
  const wrap = el('div', { class: 'stack' });
  wrap.append(bannerSlot());

  wrap.append(el('div', { class: 'row space-between' },
    el('div', {},
      el('h1', { text: p.brief?.name || t().tableTitle }),
      el('p', { class: 'lead', style: 'margin:0', text: p.brief ? t().tableLead : t().tablePlanning }),
    ),
    viewToggle(),
  ));

  if (!p.brief) {
    if (p.briefError) {
      wrap.append(el('div', { class: 'card stack-sm' },
        el('h2', { text: t().briefFailedTitle }),
        el('p', { class: 'muted', text: errText(p.briefError) }),
        el('div', {},
          el('button', {
            type: 'button',
            class: 'btn',
            text: t().retryAll,
            onclick: async () => {
              try {
                state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/drafts/a/retry`, { method: 'POST' });
                render();
              } catch (e) { state.actionError = e.code; render(); }
            },
          }),
        ),
      ));
    } else {
      wrap.append(el('div', { class: 'card preview-placeholder' },
        el('div', { class: 'spinner', 'aria-hidden': 'true' }),
        el('p', { style: 'margin:0', text: t().tablePlanning }),
      ));
    }
    return wrap;
  }

  // Inline missing-facts form updating all previews without calling the agent.
  wrap.append(el('section', { class: 'card stack-sm' },
    el('h2', { text: t().factsTitle }),
    el('p', { class: 'muted', style: 'margin:0', text: t().factsLead }),
    factsForm(p.brief.facts),
  ));

  const grid = el('div', { class: 'draft-grid' });
  ['a', 'b', 'c'].forEach((d, idx) => {
    const dir = p.brief.directions[idx];
    const dr = p.drafts[d] || { status: 'waiting' };
    const { badgeClass, badgeText } = draftBadgeMeta(dr);
    const card = el('article', { class: 'card draft-card', 'data-draft-card': d },
      el('div', { class: 'row space-between' },
        el('h2', { style: 'font-size:18px;margin:0', text: dir?.title || `Option ${d.toUpperCase()}` }),
        el('span', { class: badgeClass, 'data-draft-badge': d, text: badgeText }),
      ),
      el('p', { class: 'muted', style: 'margin:0', text: dir?.note || '' }),
      buildDraftBody(p, d, idx, dir, dr),
    );
    grid.append(card);
  });

  wrap.append(grid);
  return wrap;
}

function buildEditorSidebar(p) {
  const right = el('div', { class: 'stack', id: 'editor-sidebar' });

  const changeInput = el('textarea', {
    id: 'change-input',
    maxlength: '4000',
    placeholder: t().changePlaceholder,
    oninput: (e) => { state.changeText = e.target.value; },
  });
  changeInput.value = state.changeText;

  const fileInput = el('input', {
    id: 'pic-input',
    type: 'file',
    accept: 'image/png,image/jpeg,image/webp,image/gif',
    onchange: (e) => {
      const file = e.target.files?.[0];
      if (!file) { state.picture = null; patchEditorInPlace(); return; }
      if (file.size > 8 * 1024 * 1024) {
        state.actionError = 'bad-picture';
        e.target.value = '';
        render();
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        state.picture = { name: file.name, dataUrl: String(reader.result || '') };
        patchEditorInPlace();
      };
      reader.readAsDataURL(file);
    },
  });

  const targetRow = state.target
    ? el('div', { class: 'chip' },
        el('span', { text: `${t().selectedLabel} ${state.target.text || state.target.tag}` }),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          text: t().cancel,
          onclick: () => {
            state.target = null;
            document.querySelector('.preview-frame-shell iframe')?.contentWindow?.postMessage({ cm: 'clear-pick' }, PREVIEW);
            patchEditorInPlace();
          },
        }),
      )
    : el('p', { class: 'muted', style: 'margin:0', text: t().noPartSelected });

  const editForm = el('form', {
    class: 'card stack-sm',
    onsubmit: async (e) => {
      e.preventDefault();
      state.actionError = null;
      const text = state.changeText.trim();
      if (!text) return;
      try {
        const res = await api(`/api/projects/${encodeURIComponent(p.id)}/requests`, {
          method: 'POST',
          body: JSON.stringify({ text, target: state.target, picture: state.picture }),
        });
        state.project = res.state;
        state.changeText = '';
        state.target = null;
        state.picture = null;
        document.querySelector('.preview-frame-shell iframe')?.contentWindow?.postMessage({ cm: 'clear-pick' }, PREVIEW);
        patchEditorInPlace();
      } catch (err) {
        state.actionError = err.code;
        render();
      }
    },
  },
    targetRow,
    el('div', { class: 'field' },
      el('label', { for: 'change-input', text: t().changeLabel }),
      changeInput,
    ),
    el('div', { class: 'field' },
      el('label', { for: 'pic-input', text: t().pictureLabel }),
      fileInput,
      state.picture ? el('div', { class: 'row' },
        el('span', { class: 'tiny', text: state.picture.name }),
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: t().pictureClear, onclick: () => { state.picture = null; patchEditorInPlace(); } }),
      ) : null,
    ),
    el('button', { type: 'submit', class: 'btn', text: t().sendChange }),
    el('p', { class: 'tiny', style: 'margin:0', text: t().queueNote }),
  );
  right.append(editForm);

  // Requests queue
  const reqCard = el('section', { class: 'card stack-sm' },
    el('h2', { text: t().requestsTitle }),
    !(p.requests?.length)
      ? el('p', { class: 'muted', style: 'margin:0', text: t().requestsEmpty })
      : el('div', { class: 'stack-sm' }, [...p.requests].reverse().map((r) => {
          const badgeCls = r.status === 'done' ? 'badge badge-ok'
            : r.status === 'failed' ? 'badge badge-err'
            : 'badge badge-warn';
          const label = r.status === 'done' ? t().reqDone
            : r.status === 'failed' ? t().reqFailed
            : r.status === 'working' ? stepText(r.step)
            : t().reqWaiting;
          return el('div', { class: 'req-item' },
            el('div', { class: 'row space-between' },
              el('span', { style: 'font-weight:600', text: r.text }),
              el('span', { class: badgeCls, text: label }),
            ),
            r.reply ? el('p', { class: 'muted', style: 'margin:0', text: r.reply }) : null,
            r.status === 'failed' ? el('div', { class: 'row space-between' },
              el('span', { class: 'tiny', text: errText(r.error) }),
              el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-sm',
                text: t().tryAgain,
                onclick: async () => {
                  try {
                    state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/requests/${encodeURIComponent(r.id)}/retry`, { method: 'POST' });
                    patchEditorInPlace();
                  } catch (e) { state.actionError = e.code; render(); }
                },
              }),
            ) : null,
          );
        })),
  );
  right.append(reqCard);

  // Collapsible facts
  right.append(el('details', { class: 'card' },
    el('summary', { text: t().factsToggle }),
    el('div', { style: 'margin-top:10px' }, factsForm(p.brief?.facts || [])),
  ));

  // Version history
  const busy = p.requests?.some((r) => r.status === 'working' || r.status === 'waiting')
    || ['running', 'fixing'].includes(p.check?.status);
  right.append(el('details', { class: 'card' },
    el('summary', { text: `${t().versionsTitle} (${p.versions?.length || 0})` }),
    el('div', { class: 'stack-sm', style: 'margin-top:10px' }, [...(p.versions || [])].reverse().map((v) => (
      el('div', { class: 'ver-item' },
        el('div', { class: 'row space-between' },
          el('span', { text: `${t().versionLabel} #${v.n}: ${v.label}` }),
          v.n === p.current
            ? el('span', { class: 'badge badge-ok', text: t().versionCurrent })
            : el('button', {
                type: 'button',
                class: 'btn btn-secondary btn-sm',
                disabled: busy,
                text: t().restoreVersion,
                onclick: async () => {
                  try {
                    state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/versions/${v.n}/restore`, { method: 'POST' });
                    render();
                  } catch (e) { state.actionError = e.code; render(); }
                },
              }),
        ),
      )
    ))),
  ));

  right.append(el('button', {
    type: 'button',
    class: 'btn',
    text: t().nextCheck,
    onclick: () => { state.screen = 'check'; render(); },
  }));

  return right;
}

function patchEditorInPlace() {
  const p = state.project;
  const sidebar = document.getElementById('editor-sidebar');
  if (!sidebar || !p) return false;
  updateBannerSlot();
  const activeId = document.activeElement?.id;
  const prevSelStart = document.activeElement?.selectionStart;
  const prevSelEnd = document.activeElement?.selectionEnd;
  const openFlags = [...sidebar.querySelectorAll('details')].map((d) => d.open);
  const next = buildEditorSidebar(p);
  [...next.querySelectorAll('details')].forEach((d, i) => { if (openFlags[i]) d.open = true; });
  sidebar.replaceWith(next);
  const pointBtn = document.getElementById('mode-point-btn');
  const browseBtn = document.getElementById('mode-browse-btn');
  const hint = document.getElementById('editor-mode-hint');
  if (pointBtn) pointBtn.setAttribute('aria-pressed', String(state.pickMode));
  if (browseBtn) browseBtn.setAttribute('aria-pressed', String(!state.pickMode));
  if (hint) hint.textContent = state.pickMode ? t().modePointHint : t().modeBrowseHint;
  if (activeId) {
    const elFocus = document.getElementById(activeId);
    if (elFocus) {
      elFocus.focus();
      if (typeof prevSelStart === 'number' && typeof elFocus.setSelectionRange === 'function') {
        try { elFocus.setSelectionRange(prevSelStart, prevSelEnd ?? prevSelStart); } catch {}
      }
    }
  }
  return true;
}

function renderEditor() {
  const p = state.project;
  const wrap = el('div', { class: 'stack' });
  wrap.append(bannerSlot());

  wrap.append(el('div', { class: 'row space-between' },
    el('h1', { style: 'margin:0', text: t().editTitle }),
    el('div', { class: 'row' },
      el('div', { class: 'seg', role: 'group', 'aria-label': 'Preview mode' },
        el('button', {
          type: 'button',
          id: 'mode-point-btn',
          'aria-pressed': String(state.pickMode),
          text: t().modePoint,
          onclick: () => {
            state.pickMode = true;
            document.querySelector('.preview-frame-shell iframe')?.contentWindow?.postMessage({ cm: 'pick-mode', on: true }, PREVIEW);
            patchEditorInPlace();
          },
        }),
        el('button', {
          type: 'button',
          id: 'mode-browse-btn',
          'aria-pressed': String(!state.pickMode),
          text: t().modeBrowse,
          onclick: () => {
            state.pickMode = false;
            document.querySelector('.preview-frame-shell iframe')?.contentWindow?.postMessage({ cm: 'pick-mode', on: false }, PREVIEW);
            patchEditorInPlace();
          },
        }),
      ),
      viewToggle(),
    ),
  ));

  const grid = el('div', { class: 'editor-grid' });

  const left = el('div', { class: 'stack-sm' },
    el('p', { class: 'tiny', id: 'editor-mode-hint', style: 'margin:0', text: state.pickMode ? t().modePointHint : t().modeBrowseHint }),
  );
  const { shell } = scaledPreview(`${PREVIEW}/site/${encodeURIComponent(p.id)}/?pick=1&v=${p.current}-${state.factsStamp}`, {
    title: p.brief?.name || 'Preview',
    mode: state.view,
    isEditor: true,
    idSuffix: `site-${p.current}`,
  });
  left.append(shell);
  grid.append(left);
  grid.append(buildEditorSidebar(p));
  wrap.append(grid);
  return wrap;
}

function findingCard(f, { allowAskFix = false } = {}) {
  const card = el('article', { class: 'finding-card' });
  if (f.shotUrl) {
    card.append(el('img', {
      class: 'finding-shot',
      src: f.shotUrl,
      alt: t().findings[f.kind] || f.kind,
    }));
  } else {
    card.append(el('div', { class: 'muted', text: f.view === 'phone' ? t().checkViewPhone : t().checkViewDesktop }));
  }
  const body = el('div', { class: 'stack-sm' },
    el('div', { class: 'row' },
      el('span', { class: 'badge', text: f.view === 'phone' ? t().checkViewPhone : t().checkViewDesktop }),
      el('h3', { style: 'margin:0', text: t().findings[f.kind] || f.kind }),
    ),
    el('p', { class: 'muted', style: 'margin:0', text: f.detail }),
  );
  if (allowAskFix) {
    body.append(el('div', {},
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        text: t().checkAskFix,
        onclick: () => {
          state.changeText = `${t().findings[f.kind] || f.kind}: ${f.detail}`;
          state.target = f.selector ? { selector: f.selector, tag: 'element', text: '', html: '' } : null;
          state.screen = 'edit';
          render();
        },
      }),
    ));
  }
  card.append(body);
  return card;
}

function renderCheck() {
  const p = state.project;
  const ch = p.check;
  const wrap = el('div', { class: 'stack' });
  wrap.append(bannerSlot());

  const running = ch && ['running', 'fixing'].includes(ch.status);
  wrap.append(el('div', { class: 'row space-between' },
    el('div', {},
      el('h1', { text: t().checkTitle }),
      el('p', { class: 'lead', style: 'margin:0', text: t().checkLead }),
    ),
    el('button', {
      type: 'button',
      class: 'btn',
      disabled: running,
      text: ch ? t().checkRerun : t().checkRun,
      onclick: async () => {
        state.actionError = null;
        try {
          state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/check`, { method: 'POST' });
          render();
        } catch (e) { state.actionError = e.code; render(); }
      },
    }),
  ));

  wrap.append(el('p', { class: 'tiny', style: 'margin:0', text: t().checkQuotaNote }));

  if (!ch) {
    return wrap;
  }

  if (running) {
    const label = ch.status === 'fixing'
      ? `${t().checkProgressFix} ${ch.round}/2`
      : ch.progress === 'phone' ? t().checkProgressPhone
      : ch.progress === 'desktop' ? t().checkProgressDesktop
      : t().checkProgressLook;
    wrap.append(el('div', { class: 'card preview-placeholder' },
      el('div', { class: 'spinner', 'aria-hidden': 'true' }),
      el('p', { style: 'margin:0', text: label }),
    ));
    return wrap;
  }

  if (ch.status === 'failed') {
    wrap.append(el('div', { class: 'banner banner-error', role: 'alert' },
      el('span', { text: errText(ch.error) }),
    ));
  }

  if (ch.stale) {
    wrap.append(el('div', { class: 'banner banner-warn', role: 'status' },
      el('span', { text: t().checkStaleText }),
    ));
  }

  if (ch.status === 'done' || ch.tried) {
    wrap.append(el('div', { class: 'stats-grid' },
      el('div', { class: 'stat' },
        el('div', { class: 'stat-num', text: String(ch.found?.length || 0) }),
        el('div', { class: 'muted', text: t().checkSummaryFound }),
      ),
      el('div', { class: 'stat' },
        el('div', { class: 'stat-num', text: String(ch.repaired?.length || 0) }),
        el('div', { class: 'muted', text: t().checkSummaryRepaired }),
      ),
      el('div', { class: 'stat' },
        el('div', { class: 'stat-num', text: ch.status === 'failed' && !ch.tried ? '—' : String(ch.left?.length || 0) }),
        el('div', { class: 'muted', text: t().checkSummaryLeft }),
      ),
    ));
  }

  if (ch.tried) {
    wrap.append(el('p', { class: 'muted', style: 'margin:0', text: `${t().checkTried}: ${ch.tried.buttons} ${t().checkButtons}, ${ch.tried.forms} ${t().checkForms}, ${ch.tried.links} ${t().checkLinks}.` }));
  }
  if (ch.untested?.length) {
    wrap.append(el('p', { class: 'muted', style: 'margin:0', text: `${t().checkUntested} ${ch.untested.join(', ')}` }));
  }
  const extraCount = Object.values(ch.more || {}).reduce((sum, n) => sum + Number(n || 0), 0);
  if (extraCount > 0) {
    wrap.append(el('p', { class: 'muted', style: 'margin:0', text: `+${extraCount} ${t().checkMoreLikeThis}.` }));
  }

  if (ch.status === 'done' && !ch.stale && !ch.left?.length) {
    wrap.append(el('div', { class: 'banner banner-ok' },
      el('strong', { text: t().checkAllClearTitle }),
      el('span', { text: t().checkAllClearText }),
    ));
  }

  if (ch.left?.length) {
    wrap.append(el('section', { class: 'stack-sm' },
      el('h2', { text: t().checkSectionLeft }),
      ch.left.map((f) => findingCard(f, { allowAskFix: true })),
    ));
  }
  if (ch.repaired?.length) {
    wrap.append(el('section', { class: 'stack-sm' },
      el('h2', { text: t().checkSectionRepaired }),
      ch.repaired.map((f) => findingCard(f)),
    ));
  }

  wrap.append(el('div', {},
    el('button', {
      type: 'button',
      class: 'btn',
      text: t().checkNextShare,
      onclick: () => { state.screen = 'live'; render(); },
    }),
  ));
  return wrap;
}

function formatLeft(iso) {
  const diff = Math.max(0, Date.parse(iso) - Date.now());
  if (!diff) return t().liveExpired;
  const mins = Math.floor(diff / 60000);
  const secs = Math.floor((diff % 60000) / 1000);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function liveBlockers(p) {
  const missingKeys = Array.isArray(p.siteKeys)
    ? p.siteKeys.filter((k) => !String(p.facts?.[k] ?? '').trim())
    : (p.brief?.facts || []).filter((f) => f.required !== false && !String(p.facts?.[f.key] ?? '').trim()).map((f) => f.key);
  const blockKeys = [...new Set([...missingKeys, ...state.missingPublishKeys])];
  const invalidKeys = state.invalidPublishKeys;
  const blockingKeys = [...new Set([...blockKeys, ...invalidKeys])];
  return { missingKeys, blockKeys, invalidKeys, blockingKeys };
}

function patchLiveInPlace() {
  const p = state.project;
  if (!p) return;
  updateBannerSlot();
  const { blockKeys, invalidKeys, blockingKeys } = liveBlockers(p);
  const heading = document.getElementById('live-facts-title');
  const lead = document.getElementById('live-facts-lead');
  const onlyInvalid = blockKeys.length === 0 && invalidKeys.length > 0;
  if (heading && lead && blockingKeys.length) {
    heading.textContent = onlyInvalid ? t().liveInvalidWaTitle : t().liveMissingTitle;
    lead.textContent = onlyInvalid ? t().liveInvalidWaLead : t().liveMissingLead;
  }
  const hi = new Set(blockingKeys);
  for (const field of document.querySelectorAll('[data-fact-field]')) {
    const key = field.getAttribute('data-fact-field');
    const input = field.querySelector('input');
    if (!input) continue;
    const bad = hi.has(key) && (!String(p.facts?.[key] ?? '').trim() || invalidKeys.includes(key));
    input.style.borderColor = bad ? '#A33719' : '';
    input.style.background = bad ? '#FDF2EE' : '';
  }
  const btn = document.getElementById('publish-btn');
  if (btn) {
    const signedIn = Boolean(state.cloudflare?.signedIn);
    const pubWorking = p.publish?.status === 'working';
    btn.disabled = pubWorking || state.cloudflareLoading || blockingKeys.length > 0 || (!signedIn && !state.termsAccepted);
  }
}

function buildPublishCard(p, blockingKeys) {
  const signedIn = Boolean(state.cloudflare?.signedIn);
  const pubWorking = p.publish?.status === 'working';
  const pubCard = el('section', { id: 'live-pub-card', class: 'card stack-sm' },
    el('p', {
      class: 'muted',
      style: 'margin:0',
      text: state.cloudflareLoading ? t().loading : signedIn ? t().liveSignedInNote : t().liveTempNote,
    }),
  );

  if (!state.cloudflareLoading && !signedIn) {
    pubCard.append(
      el('p', { class: 'tiny', style: 'margin:0' },
        t().liveTermsPrefix, ' ',
        el('a', { href: 'https://www.cloudflare.com/terms/', target: '_blank', rel: 'noopener noreferrer', text: t().liveTermsLink }),
        ' & ',
        el('a', { href: 'https://www.cloudflare.com/privacypolicy/', target: '_blank', rel: 'noopener noreferrer', text: t().livePrivacyLink }),
      ),
      el('label', { class: 'checkbox-row' },
        el('input', {
          type: 'checkbox',
          checked: state.termsAccepted,
          onchange: (e) => { state.termsAccepted = e.target.checked; patchPublishCard(); },
        }),
        el('span', { text: t().liveTermsCheck }),
      ),
    );
  }

  pubCard.append(el('div', {},
    el('button', {
      type: 'button',
      id: 'publish-btn',
      class: 'btn',
      disabled: pubWorking || state.cloudflareLoading || blockingKeys.length > 0 || (!signedIn && !state.termsAccepted),
      text: pubWorking ? t().liveWorking : p.live?.url ? t().liveUpdateBtn : signedIn ? t().livePublishBtn : t().livePublishTempBtn,
      onclick: async () => {
        state.actionError = null;
        state.missingPublishKeys = [];
        state.invalidPublishKeys = [];
        try {
          await flushFacts();
          state.project = await api(`/api/projects/${encodeURIComponent(p.id)}/publish`, {
            method: 'POST',
            body: JSON.stringify({ acceptTerms: signedIn ? false : state.termsAccepted }),
          });
          state.liveShownKeys = [];
          render();
        } catch (e) {
          state.actionError = e.code;
          if (e.code === 'invalid-whatsapp') state.invalidPublishKeys = e.missing || [];
          else state.missingPublishKeys = e.missing || [];
          if (e.code === 'terms-required' || e.code === 'not-signed-in') {
            await loadCloudflare(true);
          }
          render();
        }
      },
    }),
  ));
  return pubCard;
}

function patchPublishCard() {
  const existing = document.getElementById('live-pub-card');
  if (!existing || !state.project) return render();
  const { blockingKeys } = liveBlockers(state.project);
  existing.replaceWith(buildPublishCard(state.project, blockingKeys));
}

function renderLive() {
  const p = state.project;
  const wrap = el('div', { class: 'stack' });
  wrap.append(bannerSlot());

  wrap.append(el('div', {},
    el('h1', { text: t().liveTitle }),
    el('p', { class: 'lead', style: 'margin:0', text: t().liveLead }),
  ));

  const { blockKeys, invalidKeys, blockingKeys } = liveBlockers(p);
  // Keep shown fact inputs mounted while the user is typing on Live until they leave or publish succeeds.
  const shownKeys = [...new Set([...state.liveShownKeys, ...blockingKeys])];
  state.liveShownKeys = shownKeys;
  if (shownKeys.length) {
    const known = new Map((p.brief?.facts || []).map((f) => [f.key, f]));
    const shown = shownKeys.map((k) => known.get(k) || { key: k, label: k, example: '', required: true });
    const onlyInvalid = blockKeys.length === 0 && invalidKeys.length > 0;
    wrap.append(el('section', { class: 'card stack-sm' },
      el('h2', { id: 'live-facts-title', text: onlyInvalid ? t().liveInvalidWaTitle : t().liveMissingTitle }),
      el('p', { id: 'live-facts-lead', class: 'muted', style: 'margin:0', text: onlyInvalid ? t().liveInvalidWaLead : t().liveMissingLead }),
      factsForm(shown, { highlightKeys: blockingKeys }),
    ));
  }

  if (state.cloudflare === null && !state.cloudflareLoading) void loadCloudflare(false);
  wrap.append(buildPublishCard(p, blockingKeys));

  if (p.live?.url) {
    const countdown = p.live.temporary && p.live.expiresAt
      ? el('span', { style: 'font-weight:700', text: formatLeft(p.live.expiresAt) })
      : null;
    if (countdown) {
      state.countdownTimer = setInterval(() => {
        countdown.textContent = formatLeft(p.live.expiresAt);
      }, 1000);
    }

    const qrNode = parseQrSvg(p.live.qr);
    const leftBox = el('div', { class: 'stack-sm' },
      el('h2', { text: t().liveDoneTitle }),
      el('a', { class: 'live-url', href: p.live.url, target: '_blank', rel: 'noopener noreferrer', text: p.live.url }),
      el('div', { class: 'row' },
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          text: t().copy,
          onclick: async (e) => {
            await navigator.clipboard?.writeText(p.live.url).catch(() => {});
            e.target.textContent = t().copied;
            setTimeout(() => { e.target.textContent = t().copy; }, 1500);
          },
        }),
        el('a', { class: 'btn btn-ghost btn-sm', href: p.live.url, target: '_blank', rel: 'noopener noreferrer', text: t().openPage }),
      ),
      countdown ? el('div', { class: 'banner banner-warn', style: 'margin:0' },
        el('span', {}, `${t().liveTempBanner} `, countdown),
      ) : null,
      p.live.claimUrl ? el('div', { class: 'stack-sm' },
        el('div', {},
          el('a', { class: 'btn', href: p.live.claimUrl, target: '_blank', rel: 'noopener noreferrer', text: t().liveClaimBtn }),
        ),
        el('p', { class: 'tiny', style: 'margin:0', text: t().liveClaimHint }),
      ) : null,
    );

    wrap.append(el('section', { class: 'card live-grid' },
      leftBox,
      qrNode ? el('div', { class: 'qr-box' }, qrNode) : null,
    ));
  }

  return wrap;
}

function renderKey() {
  const p = state.project;
  if (!p || state.screen === 'wish') return `wish|${state.lang}`;
  if (state.screen === 'table') return `table|${p.id}|${Boolean(p.brief)}|${state.view}|${state.lang}`;
  if (state.screen === 'edit') return `edit|${p.id}|${p.current}|${state.view}|${state.lang}`;
  return `${state.screen}|${p.id}|${state.lang}`;
}

function render() {
  clearObservers();
  updateNav();
  const root = document.getElementById('app');
  if (!state.project || state.screen === 'wish') root.replaceChildren(renderWish());
  else if (state.screen === 'table') root.replaceChildren(renderTable());
  else if (state.screen === 'edit') root.replaceChildren(renderEditor());
  else if (state.screen === 'check') root.replaceChildren(renderCheck());
  else root.replaceChildren(renderLive());
  state.renderedKey = renderKey();
}

async function loadDoctor(refresh = false) {
  try {
    state.doctor = await api(`/api/doctor${refresh ? '?refresh=1' : ''}`);
    patchDoctor();
  } catch {}
}

async function loadCloudflare(refresh = false) {
  if (state.cloudflareLoading) return;
  state.cloudflareLoading = true;
  try {
    state.cloudflare = await api(`/api/cloudflare${refresh ? '?refresh=1' : ''}`);
  } catch {
    state.cloudflare = { signedIn: false };
  } finally {
    state.cloudflareLoading = false;
    if (state.screen === 'live') patchPublishCard();
  }
}

async function loadProjects() {
  try {
    const res = await api('/api/projects');
    state.projects = res.projects || [];
    patchProjects();
  } catch {}
}

async function openProject(id) {
  try {
    const p = await api(`/api/projects/${encodeURIComponent(id)}`);
    state.project = p;
    state.screen = p.phase === 'edit' ? 'edit' : 'table';
    state.target = null;
    state.actionError = null;
    state.missingPublishKeys = [];
    state.invalidPublishKeys = [];
    state.liveShownKeys = [];
    render();
  } catch (e) {
    state.actionError = e.code;
    render();
  }
}

async function connectEvents() {
  try {
    const res = await fetch('/api/events', { headers: { 'x-clickmade-token': TOKEN } });
    if (!res.ok || !res.body) throw new Error('stream failed');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop() || '';
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.state && state.project && ev.id === state.project.id) {
          const merged = { ...ev.state, facts: { ...ev.state.facts, ...state.pendingFacts } };
          // Do not clobber focused fact input DOM while user is typing.
          if (ev.type === 'facts' && document.activeElement?.id?.startsWith('fact-')) {
            state.project = merged;
            if (state.screen === 'live') patchLiveInPlace();
            continue;
          }
          const prevKey = state.renderedKey;
          state.project = merged;
          const nextKey = renderKey();
          // Keep preview iframes mounted when only badges, steps, or request statuses changed.
          if (prevKey === nextKey && state.screen === 'table' && ev.type === 'draft' && patchTableInPlace()) {
            continue;
          }
          if (prevKey === nextKey && state.screen === 'edit' && ev.type === 'request' && patchEditorInPlace()) {
            continue;
          }
          const activeId = document.activeElement?.id;
          const prevSelStart = document.activeElement?.selectionStart;
          const prevSelEnd = document.activeElement?.selectionEnd;
          render();
          if (activeId) {
            const next = document.getElementById(activeId);
            if (next) {
              next.focus();
              if (typeof prevSelStart === 'number' && typeof next.setSelectionRange === 'function') {
                try { next.setSelectionRange(prevSelStart, prevSelEnd ?? prevSelStart); } catch {}
              }
            }
          }
        }
      }
    }
  } catch {}
  setTimeout(connectEvents, 2000);
}

window.addEventListener('message', (e) => {
  if (e.origin !== PREVIEW || !e.data || e.data.cm !== 'picked') return;
  const frame = document.querySelector('.preview-frame-shell iframe');
  if (!frame || e.source !== frame.contentWindow) return;
  const target = e.data.target;
  if (!target || typeof target.selector !== 'string' || typeof target.tag !== 'string') return;
  state.target = target;
  if (!patchEditorInPlace()) render();
  document.getElementById('change-input')?.focus();
});

document.getElementById('brand-btn').addEventListener('click', () => {
  state.project = null;
  state.screen = 'wish';
  state.actionError = null;
  state.liveShownKeys = [];
  render();
  loadProjects();
});

document.getElementById('lang-btn').addEventListener('click', () => {
  state.lang = state.lang === 'en' ? 'vi' : 'en';
  localStorage.setItem('clickmade-lang', state.lang);
  render();
});

render();
loadDoctor();
loadProjects();
connectEvents();
