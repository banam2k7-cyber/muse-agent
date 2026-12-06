([selector, reqId, mode, stopSel]) => {
  const isVis = el => {
    if (!el || el.hidden) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };
  const now = Date.now();
  let scrollEl = window.__bridgeScrollEl;
  if (!scrollEl || !scrollEl.isConnected || scrollEl.scrollHeight <= scrollEl.clientHeight + 60) {
    scrollEl = null;
    if (!window.__bridgeScrollCheckedAt || now - window.__bridgeScrollCheckedAt >= 1000) {
      window.__bridgeScrollCheckedAt = now;
      const preferred = document.querySelector('main [class*="scroll"], [class*="hatch-chat-scroll"], [class*="chat-scroll"]');
      if (preferred && preferred.scrollHeight > preferred.clientHeight + 60) {
        scrollEl = preferred;
      } else {
        const candidates = [...document.querySelectorAll('div, main, section')].filter(el => {
          if (el.scrollHeight <= el.clientHeight + 60) return false;
          const oy = getComputedStyle(el).overflowY;
          return oy === 'auto' || oy === 'scroll';
        });
        candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
        scrollEl = candidates[0] || null;
      }
      window.__bridgeScrollEl = scrollEl;
    }
  }
  if (scrollEl && scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight > 40) {
    scrollEl.scrollTop = scrollEl.scrollHeight;
  }
  const hasStop = stopSel ? [...document.querySelectorAll(stopSel)].some(isVis) : false;
  const bodies = [...document.querySelectorAll(selector)].filter(e =>
    !e.dataset.bridgeSeen ||
    (e.closest('[data-message-role="assistant"]')?.getAttribute('data-message-id') &&
     e.closest('[data-message-role="assistant"]').getAttribute('data-message-id') !== e.dataset.bridgeSeenId)
  );
  let pageIssue = '';
  if (bodies.length === 0) {
    for (const el of document.querySelectorAll('span, div, p, button')) {
      if (el.children.length > 0 || !isVis(el)) continue;
      if (el.closest('pre, code, textarea, [data-hatch-assistant-message-body], [data-message-role="assistant"], [data-message-role="user"]')) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 60) continue;
      if (/^still sending\b/i.test(txt)) { pageIssue = 'still_sending'; break; }
      if (txt.length <= 40 && /^connecting\.{0,3}$/i.test(txt)) { pageIssue = 'connecting'; break; }
    }
  }
  return {
    revision: window.__bridgeRevision,
    hasStop,
    pageIssue,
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
