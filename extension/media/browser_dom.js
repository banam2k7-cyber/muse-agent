([selector, reqId, mode, stopSel]) => {
  const isVis = el => {
    if (!el || el.hidden) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };
  const hasStop = stopSel ? [...document.querySelectorAll(stopSel)].some(isVis) : false;
  const bodies = [...document.querySelectorAll(selector)].filter(e =>
    !e.dataset.bridgeSeen ||
    (e.closest('[data-message-role="assistant"]')?.getAttribute('data-message-id') &&
     e.closest('[data-message-role="assistant"]').getAttribute('data-message-id') !== e.dataset.bridgeSeenId)
  );
  return {
    revision: window.__bridgeRevision,
    hasStop,
    texts: bodies.map(e => {
      const codes = [...e.querySelectorAll('pre code')];
      const wrapper = e.closest('[data-message-role="assistant"]');
      const nodeToMd = (node) => {
        if (node.nodeType === 3) return node.nodeValue || '';
        if (node.nodeType !== 1) return '';
        const tag = node.tagName.toLowerCase();
        if (tag === 'button' || tag === 'svg') return '';
        if (tag === 'br') return '\n';
        if (tag === 'pre') {
          const codeEl = node.querySelector('code');
          if (codeEl) {
            const langM = (codeEl.className || '').match(/language-([A-Za-z0-9_+-]+)/);
            const lang = langM ? langM[1] : '';
            return '\n```' + lang + '\n' + (codeEl.textContent || '').replace(/\n$/, '') + '\n```\n';
          }
          return '\n```\n' + (node.textContent || '').trim() + '\n```\n';
        }
        const inner = [...node.childNodes].map(nodeToMd).join('');
        if (tag === 'code') return '`' + inner + '`';
        if (tag === 'strong' || tag === 'b') return '**' + inner + '**';
        if (tag === 'li') return '- ' + inner.trim() + '\n';
        if (/^h[1-6]$/.test(tag)) return '### ' + inner.trim() + '\n\n';
        if (tag === 'p' || tag === 'ul' || tag === 'ol') return inner.trim() + '\n\n';
        if (tag === 'div') return inner.endsWith('\n') ? inner : inner + '\n';
        return inner;
      };
      const rawFull = nodeToMd(e).replace(/\n{3,}/g, '\n\n').trim();
      if (codes.length >= 1) {
        const byReq = codes.slice().reverse().find(c => reqId && c.innerText.includes(reqId));
        const byProto = codes.slice().reverse().find(c => /"protocol_version"|"type"\s*:\s*"|protocol_version\s*:/.test(c.innerText || ''));
        const chosen = byReq || byProto || (mode === 'chat' ? null : codes[codes.length - 1]);
        if (chosen) {
          const clone = e.cloneNode(true);
          clone.querySelectorAll('pre, button').forEach(p => p.remove());
          const prose = (clone.textContent || '').replace(/(?:json|muse_action)\s*$/i, '').trim();
          return { id: wrapper?.getAttribute('data-message-id'), text: chosen.innerText, full_text: rawFull, thought: prose };
        }
      }
      return { id: wrapper?.getAttribute('data-message-id'), text: rawFull, full_text: rawFull, thought: '' };
    }),
  };
}
