'use strict';
(function () {
  const MODE_META = {
    chat: { label: 'Chat', title: 'Chat: Chỉ đọc code và hỏi đáp, không sửa file hay chạy lệnh' },
    edit: { label: 'Edit', title: 'Edit: Đọc và sửa file theo diff, không chạy lệnh terminal' },
    agent: { label: 'Agent', title: 'Agent: Đầy đủ quyền đọc, sửa file và chạy lệnh terminal (hỏi duyệt từng bước)' },
    turbo: { label: 'Turbo', title: 'Turbo: Tự động duyệt sửa file và chạy lệnh an toàn liên tục đến khi hoàn thành' },
    workflow: { label: 'Workflow', title: 'Workflow: Lập kế hoạch (Plan) → Duyệt → Thực thi (Execute) → Kiểm chứng (Verify)' },
  };

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function createComposer(ctx) {
    const {
      $, makeSvg, getBusy, setBusy, getMode, setModeState,
      getAttachedPaths, setAttachedPaths, getAttachedImages, setAttachedImages,
      consumeWorkflowRevise,
      save, saveDebounced, saveDraft, post, setStatus, setLastPrompt, expirePendingApprovals,
    } = ctx;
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
      const addChip = (text, cls, onRemove, prefixIcon = null) => {
        const chip = document.createElement('span');
        chip.className = 'chip ' + cls;
        if (prefixIcon) chip.append(prefixIcon);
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
      const imgs = getAttachedImages ? getAttachedImages() : [];
      imgs.forEach((img, idx) => {
        const icon = makeSvg(11, [
          { d: 'M2 3h12v10H2z' },
          { d: 'M2.5 11.2 6 8l2.5 2.4 2-1.8 3 2.6' },
        ]);
        addChip(`${img.name} (${formatBytes(img.size)})`, 'img', () => {
          const next = getAttachedImages().filter((_, i) => i !== idx);
          setAttachedImages(next);
          renderChips();
          resizePrompt();
        }, icon);
      });
      if ($('send')) {
        $('send').disabled = getBusy() || (!$('prompt').value.trim() && !imgs.length);
      }
    }

    function setEditorContext(next) {
      const prevSel = editorContext.selection;
      const nextSel = next.selection || null;
      const nextDiag = next.diagnosticsCount || 0;
      const selChanged = Boolean(nextSel) && (
        !prevSel || prevSel.path !== nextSel.path || prevSel.start_line !== nextSel.start_line || prevSel.end_line !== nextSel.end_line
      );
      if (!nextSel || selChanged) dismissed.selection = false;
      if (!nextDiag || nextDiag > editorContext.diagnosticsCount) dismissed.diagnostics = false;
      editorContext = {
        activeFile: next.activeFile || null,
        selection: nextSel,
        diagnosticsCount: nextDiag,
      };
      renderChips();
    }

    function closeMention() {
      $('mentionMenu').hidden = true;
      $('prompt').removeAttribute('aria-activedescendant');
      mentionRange = null;
      mentionMatches = [];
      mentionIndex = 0;
    }

    function applyMention(filePath) {
      const attached = getAttachedPaths();
      if (!attached.includes(filePath)) {
        if (attached.length < 5) {
          setAttachedPaths([...attached, filePath]);
        } else {
          setStatus('Tối đa 5 file đính kèm cùng lúc.');
        }
      }
      let caretPos = $('prompt').selectionStart ?? $('prompt').value.length;
      if (mentionRange) {
        const box = $('prompt');
        box.value = box.value.slice(0, mentionRange.start) + box.value.slice(mentionRange.end);
        caretPos = mentionRange.start;
        resizePrompt();
      }
      closeMention();
      save();
      saveDraft();
      renderChips();
      const box = $('prompt');
      box.focus();
      if (typeof box.setSelectionRange === 'function') {
        box.setSelectionRange(caretPos, caretPos);
      }
    }

    function updateMentionHighlight() {
      const items = $('mentionMenu').querySelectorAll('.mention-item');
      items.forEach((el, idx) => {
        const active = idx === mentionIndex;
        el.classList.toggle('active', active);
        el.setAttribute('aria-selected', String(active));
        if (active) {
          $('prompt').setAttribute('aria-activedescendant', el.id);
          el.scrollIntoView?.({ block: 'nearest' });
        }
      });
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
        item.id = `mention-opt-${idx}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(idx === mentionIndex));
        item.className = 'mention-item' + (idx === mentionIndex ? ' active' : '');
        item.textContent = filePath;
        item.addEventListener('click', () => applyMention(filePath));
        menu.append(item);
      });
      menu.hidden = false;
      updateMentionHighlight();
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
      const hasImages = getAttachedImages ? getAttachedImages().length > 0 : false;
      $('send').disabled = getBusy() || (!box.value.trim() && !hasImages);
    }

    function closeModeMenu() {
      $('modeMenu').hidden = true;
      $('modeTrigger').setAttribute('aria-expanded', 'false');
    }

    function setMode(next, { persist = true } = {}) {
      const validMode = ['chat', 'edit', 'agent', 'turbo', 'workflow'].includes(next) ? next : 'agent';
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
      if (persist) save();
    }

    function start() {
      const rawText = $('prompt').value.trim();
      const images = getAttachedImages ? getAttachedImages() : [];
      if (getBusy() || (!rawText && !images.length)) return;
      const text = rawText || 'Hãy phân tích hình ảnh đính kèm.';
      const currentMode = getMode();
      const isRevise = Boolean(consumeWorkflowRevise?.());
      const isWorkflow = currentMode === 'workflow' || isRevise || /^\/workflow\b/i.test(text);
      const effectiveMode = currentMode === 'edit' ? 'edit' : (currentMode === 'chat' ? 'chat' : 'agent');
      setLastPrompt(text);
      closeMention();
      post('start', {
        prompt: text,
        provider: 'browser',
        mode: isWorkflow ? (currentMode === 'edit' ? 'edit' : 'agent') : (currentMode === 'turbo' ? 'agent' : effectiveMode),
        autoApprove: !isWorkflow && currentMode === 'turbo',
        ...(isWorkflow ? { workflow: 'plan' } : {}),
        includeSelection: !dismissed.selection,
        includeDiagnostics: !dismissed.diagnostics,
        attachedPaths: getAttachedPaths().slice(0, 5),
        ...(images.length ? { attachedImages: images.slice(0, 4).map(({ name, mime, size, data_b64 }) => ({ name, mime, size, data_b64 })) } : {}),
      });
      if (setAttachedImages) setAttachedImages([]);
      $('prompt').value = '';
      renderChips();
      resizePrompt();
      if (isWorkflow) setStatus('Đang lập kế hoạch (Plan)…');
      else if (currentMode === 'turbo') setStatus('Đang chạy (Turbo · tự duyệt)…');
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
    document.querySelector('.mode-picker')?.addEventListener('focusout', event => {
      if (!$('modeMenu').hidden && !event.currentTarget.contains(event.relatedTarget)) {
        closeModeMenu();
      }
    });
    for (const btn of document.querySelectorAll('.mode-option')) {
      btn.addEventListener('click', () => { if (!getBusy()) setMode(btn.dataset.mode); });
    }
    document.addEventListener('click', event => {
      if (!$('modeMenu').hidden && !event.target.closest('.mode-picker')) closeModeMenu();
      if (!$('mentionMenu').hidden && !event.target.closest('#mentionMenu') && event.target !== $('prompt')) closeMention();
    });
    function handleEscape(event, fromPrompt) {
      if (!$('mentionMenu').hidden) {
        if (fromPrompt) event.stopPropagation();
        closeMention();
        return true;
      }
      if (!$('modeMenu').hidden) {
        if (fromPrompt) event.stopPropagation();
        closeModeMenu();
        if (fromPrompt) $('modeTrigger').focus();
        return true;
      }
      if (!$('configuration').hidden) {
        if (fromPrompt) event.stopPropagation();
        $('configuration').hidden = true;
        $('settings').setAttribute('aria-expanded', 'false');
        $('settings').focus();
        return true;
      }
      if (getBusy()) {
        if (fromPrompt) { event.preventDefault(); event.stopPropagation(); }
        expirePendingApprovals();
        post('stop');
        return true;
      }
      return false;
    }

    $('attach').addEventListener('click', () => post('pickFiles'));
    if ($('attachImage')) $('attachImage').addEventListener('click', () => post('pickImages'));
    $('send').addEventListener('click', start);
    $('prompt').addEventListener('paste', event => {
      if (getBusy() || !getAttachedImages || !setAttachedImages) return;
      const items = [...(event.clipboardData?.items || [])];
      const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
      const imgItems = items.filter(it => it.kind === 'file' && allowed.has((it.type || '').toLowerCase()));
      if (!imgItems.length) return;
      const hasPlainText = Boolean(event.clipboardData?.getData('text/plain'));
      if (!hasPlainText) event.preventDefault();
      for (const item of imgItems) {
        const file = item.getAsFile();
        if (!file) continue;
        if (file.size > 5 * 1024 * 1024) {
          setStatus('Ảnh dán vượt quá giới hạn 5 MB.');
          continue;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const cur = getAttachedImages();
          if (cur.length >= 4) {
            setStatus('Tối đa 4 ảnh đính kèm mỗi lượt.');
            return;
          }
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          const b64 = comma >= 0 ? result.slice(comma + 1) : result;
          const mime = (file.type || item.type || 'image/png').toLowerCase();
          const ext = mime === 'image/jpeg' ? '.jpg' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.png';
          const name = file.name && file.name !== 'image.png' ? file.name : `pasted-${cur.length + 1}${ext}`;
          setAttachedImages([...cur, { name: name.slice(0, 120), mime, size: file.size, data_b64: b64 }]);
          renderChips();
          resizePrompt();
          setStatus(`Đã đính kèm ảnh ${name}.`);
        };
        reader.readAsDataURL(file);
      }
    });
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
        handleEscape(event, true);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        start();
      }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') handleEscape(event, false);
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
