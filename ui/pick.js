// Injected only inside the Editor preview iframe (?pick=1). Lets a visitor click a part to change it.
(() => {
  if (window.__cmPicker) return;
  window.__cmPicker = true;

  let pickOn = true;
  let hovered = null;
  let selected = null;

  const hoverBox = document.createElement('div');
  const selectBox = document.createElement('div');
  const baseStyle = 'position:fixed;pointer-events:none;z-index:2147483646;display:none;border-radius:4px;box-sizing:border-box;';
  hoverBox.style.cssText = `${baseStyle}border:2px dashed #1B5E4A;background:rgba(27,94,74,0.08);`;
  selectBox.style.cssText = `${baseStyle}border:3px solid #A33719;background:rgba(163,55,25,0.08);`;

  const mount = () => {
    if (!hoverBox.parentNode) document.documentElement.append(hoverBox, selectBox);
  };
  if (document.documentElement) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });

  const place = (box, el) => {
    if (!el || !el.isConnected) {
      box.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      box.style.display = 'none';
      return;
    }
    box.style.display = 'block';
    box.style.left = `${Math.max(0, r.left - 2)}px`;
    box.style.top = `${Math.max(0, r.top - 2)}px`;
    box.style.width = `${Math.min(window.innerWidth, r.width + 4)}px`;
    box.style.height = `${Math.min(window.innerHeight, r.height + 4)}px`;
  };

  const validEl = (node) => {
    if (!(node instanceof Element)) return null;
    if (node === document.documentElement || node === document.body) return null;
    if (node === hoverBox || node === selectBox) return null;
    return node;
  };

  document.addEventListener('mousemove', (e) => {
    if (!pickOn) {
      hoverBox.style.display = 'none';
      return;
    }
    const el = validEl(e.target);
    hovered = el;
    place(hoverBox, el);
  }, true);

  document.addEventListener('mouseleave', () => {
    hovered = null;
    hoverBox.style.display = 'none';
  }, true);

  document.addEventListener('click', (e) => {
    if (!pickOn) return;
    const el = validEl(e.target);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    selected = el;
    place(selectBox, el);
    const selector = typeof window.__cmPath === 'function' ? window.__cmPath(el) : el.localName;
    const text = (el.innerText || el.getAttribute('alt') || el.getAttribute('aria-label') || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 200);
    const html = (el.outerHTML || '').slice(0, 1500);
    window.parent.postMessage({
      cm: 'picked',
      target: { selector, tag: el.localName, text, html },
    }, '*');
  }, true);

  window.addEventListener('scroll', () => {
    if (pickOn && hovered) place(hoverBox, hovered);
    if (selected) place(selectBox, selected);
  }, { passive: true, capture: true });

  window.addEventListener('resize', () => {
    if (pickOn && hovered) place(hoverBox, hovered);
    if (selected) place(selectBox, selected);
  }, { passive: true });

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data || typeof e.data !== 'object') return;
    if (e.data.cm === 'pick-mode') {
      pickOn = Boolean(e.data.on);
      if (!pickOn) {
        hoverBox.style.display = 'none';
        selectBox.style.display = 'none';
      }
    } else if (e.data.cm === 'clear-pick') {
      selected = null;
      selectBox.style.display = 'none';
    }
  });
})();
