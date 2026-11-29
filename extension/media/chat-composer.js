'use strict';
(function () {
  const MODE_META = {
    chat: { label: 'Chat', title: 'Chat: Chỉ đọc code và hỏi đáp, không sửa file hay chạy lệnh' },
    edit: { label: 'Edit', title: 'Edit: Đọc và sửa file theo diff, không chạy lệnh terminal' },
    agent: { label: 'Agent', title: 'Agent: Đầy đủ quyền đọc, sửa file và chạy lệnh terminal (hỏi duyệt từng bước)' },
    turbo: { label: 'Turbo', title: 'Turbo: Tự động duyệt sửa file và chạy lệnh an toàn liên tục đến khi hoàn thành' },
  };

  function createComposer(ctx) {
    const { $, makeSvg, getBusy, setBusy, getMode, setModeState, getAttachedPaths, setAttachedPaths, save, saveDebounced, saveDraft, post, setStatus, setLastPrompt, expirePendingApprovals } = ctx;
    let editorContext = { activeFile: null, selection: null, diagnosticsCount: 0 };
    let dismissed = { selection: false, diagnostics: false };
    let workspaceFiles = [];
    let filesLoadedAt = 0;
    let mentionRange = null;
    let mentionMatches = [];
    let mentionIndex = 0;

    function renderChips() {
      const container = $('chips');
      container.replaceChildren();
      const addChip = (text, cls, onRemove) => {
        const chip = document.createElement('span');
        chip.className = 'chip ' + cls;
        const label = document.createElement('span');
        label.className = 'chip-label';
        label.textContent = text;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'chip-x';
        x.title = 'Bỏ khỏi ngữ cảnh';
        x.setAttribute('aria-label', 'Bỏ khỏi ngữ cảnh');
        x.append(makeSvg(10, [{ d: 'M3.5 3.5 12.5 12.5M12.5 3.5 3.5 12.5' }]));
        x.addEventListener('click', onRemove);
        chip.append(label, x);
        container.append(chip);
      };
      if (editorContext.selection && !dismissed.selection) {
        const s = editorContext.selection;
        const name = s.path.split('/').pop();
        addChip(`${name}:${s.start_line}-${s.end_line}`, '', () => { dismissed.selection = true; renderChips(); });
      }
      if (editorContext.diagnosticsCount > 0 && !dismissed.diagnostics) {
        addChip(`${editorContext.diagnosticsCount} lỗi đỏ`, 'diag', () => { dismissed.diagnostics = true; renderChips(); });
      }
      for (const filePath of getAttachedPaths()) {
        addChip('@' + filePath, '', () => {
          setAttachedPaths(getAttachedPaths().filter(item => item !== filePath));
          save();
          renderChips();
        });
      }
    }

    function setEditorContext(next) {
      editorContext = {
        activeFile: next.activeFile || null,
        selection: next.selection || null,
        diagnosticsCount: next.diagnosticsCount || 0,
      };
      if (!editorContext.selection) dismissed.selection = false;
      if (!editorContext.diagnosticsCount) dismissed.diagnostics = false;
      renderChips();
    }

    function closeMention() {
      $('mentionMenu').hidden = true;
      mentionRange = null;
      mentionMatches = [];
      mentionIndex = 0;
    }

    function applyMention(filePath) {
      const attached = getAttachedPaths();
      if (!attached.includes(filePath) && attached.length < 5) setAttachedPaths([...attached, filePath]);
      if (mentionRange) {
        const box = $('prompt');
        box.value = box.value.slice(0, mentionRange.start) + box.value.slice(mentionRange.end);
        resizePrompt();
      }
      closeMention();
      save();
      renderChips();
      $('prompt').focus();
    }

    function updateMentionHighlight() {
      const items = $('mentionMenu').querySelectorAll('.mention-item');
      items.forEach((el, idx) => el.classList.toggle('active', idx === mentionIndex));
    }

    function renderMentionMenu(query) {
      const menu = $('mentionMenu');
      mentionMatches = workspaceFiles.filter(f => f.toLowerCase().includes(query)).slice(0, 8);
      if (!mentionMatches.length) { menu.hidden = true; return; }
      if (mentionIndex >= mentionMatches.length) mentionIndex = 0;
      menu.replaceChildren();
      mentionMatches.forEach((filePath, idx) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'mention-item' + (idx === mentionIndex ? ' active' : '');
        item.textContent = filePath;
        item.addEventListener('click', () => applyMention(filePath));
        menu.append(item);
      });
      menu.hidden = false;
    }

    function checkMention() {
      const box = $('prompt');
      const pos = box.selectionStart;
      const before = box.value.slice(0, pos);
      const match = before.match(/(?:^|\s)@([^\s]*)$/);
      if (!match) { closeMention(); return; }
      const query = match[1].toLowerCase();
      mentionRange = { start: pos - match[1].length - 1, end: pos };
      if (!workspaceFiles.length || Date.now() - filesLoadedAt > 5000) post('listFiles');
      renderMentionMenu(query);
    }

    function setFiles(files) {
      workspaceFiles = Array.isArray(files) ? files : [];
      filesLoadedAt = Date.now();
      if (mentionRange) checkMention();
    }

    function invalidateFiles() {
      filesLoadedAt = 0;
    }

    function resizePrompt() {
      const box = $('prompt');
      box.style.height = 'auto';
      box.style.height = Math.min(box.scrollHeight, 160) + 'px';
      $('send').disabled = getBusy() || !box.value.trim();
    }

    function closeModeMenu() {
      $('modeMenu').hidden = true;
      $('modeTrigger').setAttribute('aria-expanded', 'false');
    }

    function setMode(next) {
      const validMode = ['chat', 'edit', 'agent', 'turbo'].includes(next) ? next : 'agent';
      setModeState(validMode);
      document.body.dataset.mode = validMode;
      const meta = MODE_META[validMode];
      $('modeLabel').textContent = meta.label;
      $('modeTrigger').title = meta.title;
      const activeOption = document.querySelector(`.mode-option[data-mode="${validMode}"]`);
      const iconSvg = activeOption?.querySelector('svg');
      if (iconSvg) $('modeIcon').replaceChildren(iconSvg.cloneNode(true));
      for (const btn of document.querySelectorAll('.mode-option')) {
        const active = btn.dataset.mode === validMode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-checked', String(active));
      }
      closeModeMenu();
      save();
    }

    function start() {
      const text = $('prompt').value.trim();
      if (getBusy() || !text) return;
      const currentMode = getMode();
      setLastPrompt(text);
      closeMention();
      post('start', {
        prompt: text,
        provider: 'browser',
        mode: currentMode === 'turbo' ? 'agent' : currentMode,
        autoApprove: currentMode === 'turbo',
        includeSelection: !dismissed.selection,
        includeDiagnostics: !dismissed.diagnostics,
        attachedPaths: getAttachedPaths().slice(0, 5),
      });
      $('prompt').value = '';
      resizePrompt();
      if (currentMode === 'turbo') setStatus('Đang chạy (Turbo · tự duyệt)…');
      setBusy(true);
    }

    $('modeTrigger').addEventListener('click', event => {
      event.stopPropagation();
      if (getBusy()) return;
      const open = $('modeMenu').hidden;
      $('modeMenu').hidden = !open;
      $('modeTrigger').setAttribute('aria-expanded', String(open));
      if (open) {
        const active = $('modeMenu').querySelector('.mode-option.active') || $('modeMenu').querySelector('.mode-option');
        active?.focus();
      }
    });
    $('modeMenu').addEventListener('keydown', event => {
      const options = [...$('modeMenu').querySelectorAll('.mode-option')];
      const idx = options.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        options[(idx + 1 + options.length) % options.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        options[(idx - 1 + options.length) % options.length]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeModeMenu();
        $('modeTrigger').focus();
      }
    });
    for (const btn of document.querySelectorAll('.mode-option')) {
      btn.addEventListener('click', () => { if (!getBusy()) setMode(btn.dataset.mode); });
    }
    document.addEventListener('click', event => {
      if (!$('modeMenu').hidden && !event.target.closest('.mode-picker')) closeModeMenu();
    });
    $('attach').addEventListener('click', () => post('pickFiles'));
    $('send').addEventListener('click', start);
    $('prompt').addEventListener('input', () => { resizePrompt(); saveDebounced(); saveDraft(); checkMention(); });
    $('prompt').addEventListener('keydown', event => {
      if (!$('mentionMenu').hidden && mentionMatches.length) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          mentionIndex = (mentionIndex + 1) % mentionMatches.length;
          updateMentionHighlight();
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          mentionIndex = (mentionIndex - 1 + mentionMatches.length) % mentionMatches.length;
          updateMentionHighlight();
          return;
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
          event.preventDefault();
          applyMention(mentionMatches[mentionIndex] || mentionMatches[0]);
          return;
        }
      }
      if (event.key === 'Escape') {
        if (!$('mentionMenu').hidden) { event.stopPropagation(); closeMention(); return; }
        if (getBusy()) { event.preventDefault(); event.stopPropagation(); expirePendingApprovals(); post('stop'); return; }
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        start();
      }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        if (!$('modeMenu').hidden) { closeModeMenu(); return; }
        if (getBusy()) { expirePendingApprovals(); post('stop'); }
      }
    });

    return {
      renderChips,
      setEditorContext,
      setFiles,
      invalidateFiles,
      resizePrompt,
      closeModeMenu,
      setMode,
      start,
    };
  }

  window.MuseComposer = { createComposer };
})();
