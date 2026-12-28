// A short CSS selector that finds exactly this element. Used by the picker and by the stranger test.
window.__cmPath = (el) => {
  const parts = [];
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
      parts.unshift(`#${CSS.escape(node.id)}`);
      break;
    }
    const tag = node.localName;
    if (tag === 'html' || tag === 'body') { parts.unshift(tag); if (tag === 'html') break; continue; }
    const same = [...node.parentElement?.children ?? []].filter((n) => n.localName === tag);
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
  }
  return parts.join(' > ');
};
