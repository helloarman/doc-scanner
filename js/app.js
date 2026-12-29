/* Interface: page list, editor and PDF export. */
(() => {
  const $ = (id) => document.getElementById(id);
  const { clamp } = Imaging;

  const EFFECTS = [
    ['magic', 'Magic color'],
    ['bw', 'Black & white'],
    ['gray', 'Grayscale'],
    ['light', 'Lighten'],
    ['original', 'Original'],
  ];
  const QUALITY = {
    small: { side: 1400, jpeg: 0.6 },
    standard: { side: 2000, jpeg: 0.8 },
    high: { side: 2600, jpeg: 0.92 },
  };
  const THUMB_SIDE = 640;
  const EDITOR_SIDE = 1400;
  const EDITOR_SOURCE = 2600; // full detail, so zooming in to place corners stays sharp
  const MAX_ZOOM = 6;
  const ZOOM_BAR = 44; // strip under the photo kept clear for the zoom buttons

  /* page: { id, photoId, blob, corners, check, rotation, filter, brightness, contrast, thumb, thumbBlob }
     check: the edges were not found with confidence and nobody has looked yet. */
  let scan = null; // the open scan, or null on the start screen
  let pages = [];  // always scan.pages, or empty
  let library = [];
  let canStore = false;
  let defaultEffect = 'magic';
  let exporting = false;
  let lastPdf = null;
  let edits = 0; // tells whether anything changed while a PDF was being made

  // Let the browser paint between heavy steps. (A timer, because animation
  // frames stop when the tab is in the background.)
  const breathe = () => new Promise((r) => setTimeout(r, 0));

  /* ---------- Toast ---------- */

  /* onExpire runs when the action can no longer be used. */
  let toastTimer, toastExpire = null;
  function toast(text, action, onAction, onExpire) {
    const el = $('toast');
    hideToast();
    toastExpire = onExpire || null;
    $('toastText').textContent = text;
    $('toastAction').hidden = !action;
    $('toastAction').textContent = action || '';
    $('toastAction').onclick = () => { toastExpire = null; hideToast(); onAction(); };
    // Re-showing puts it above an open dialog.
    if (el.showPopover) el.showPopover();
    else el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, action ? 7000 : 4500);
  }
  function hideToast() {
    const el = $('toast'), expire = toastExpire;
    clearTimeout(toastTimer);
    toastExpire = null;
    if (!el.hidePopover) el.hidden = true;
    else if (el.matches(':popover-open')) el.hidePopover();
    expire?.();
  }
  if (!$('toast').showPopover) $('toast').hidden = true;

  /* ---------- Saving on this device ---------- */

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const live = new Map();  // scans left while photos were still being added
  let undoable = [];       // ids that an Undo button can still bring back
  const forget = (ids) => { undoable = undoable.filter((id) => !ids.includes(id)); };
  const tidyUp = () => { if (canStore) Store.tidy(new Set(undoable)).catch(console.error); };

  function pdfOutdated() {
    lastPdf = null;
    edits++;
    if (!exporting) $('exportState').hidden = true;
  }

  /* The open scan was changed. */
  function touch() {
    pdfOutdated();
    if (!scan) return;
    scan.updated = Date.now();
    saveSoon(scan);
  }

  function saveSoon(target) {
    if (!canStore) return;
    target.unsaved = true;
    showSaveState();
    clearTimeout(target.timer);
    target.timer = setTimeout(() => saveNow(target), 400);
  }

  /* Saves run one after another. A failed save stays `unsaved`. */
  function saveNow(target) {
    clearTimeout(target.timer);
    if (!canStore || !target.unsaved) return target.saving;
    target.unsaved = false;
    target.saving = Promise.resolve(target.saving).then(() => Store.save(target)).then(() => {
      target.saveFailed = false;
      if (!persistAsked) { persistAsked = true; navigator.storage?.persist?.().catch(() => {}); }
    }, (err) => {
      console.error(err);
      target.unsaved = true;
      if (!target.saveFailed) toast('This scan couldn’t be saved: the device may be out of space. Download the PDF now, or delete old scans.');
      target.saveFailed = true;
    }).then(showSaveState);
    return target.saving;
  }
  let persistAsked = false; // ask the browser not to clear our data by itself

  function showSaveState() {
    const el = $('saveState');
    el.classList.toggle('failed', Boolean(scan?.saveFailed));
    el.textContent = !scan ? '' : !canStore ? 'Not saved in this browser'
      : scan.saveFailed ? 'Not saved' : scan.unsaved ? 'Saving…' : scan.stored ? 'Saved' : '';
  }

  /* ---------- Start screen and moving between scans ---------- */

  const hashOf = (id) => `#scan-${id}`;
  const home = () => location.pathname + location.search;

  function useScan(next) {
    scan = next;
    pages = next ? next.pages : [];
    pdfOutdated();
    $('fileName').value = next ? next.name : '';
    showSaveState();
    renderPages();
  }

  function newScan() {
    const now = Date.now();
    const today = `Scan ${new Date().toLocaleDateString('en-CA')}`;
    let name = today;
    for (let n = 2; library.some((s) => s.name === name); n++) name = `${today} (${n})`;
    const next = { id: Store.newId(), name, created: now, updated: now,
      pages: [], photos: new Set(), stored: false, importing: 0 };
    if (canStore) history.pushState(null, '', hashOf(next.id));
    visit++;
    useScan(next);
    return next;
  }

  /* Show the scan named in the address, or the start screen. */
  let visit = 0; // a newer visit cancels one that is still loading
  async function route() {
    const id = location.hash.startsWith('#scan-') ? location.hash.slice(6) : '';
    if (!canStore || (scan ? scan.id === id : false)) return;
    const now = ++visit;
    if (scan) {
      const old = scan;
      hideToast(); // its Undo belongs to the scan being closed
      if ($('editor').open) $('editor').close();
      await saveNow(old);
      if (now !== visit) return;
      if (old.unsaved) { // it exists only here: don't throw it away
        history.pushState(null, '', hashOf(old.id));
        toast('This scan isn’t saved yet. Download its PDF or free up space first.');
        return;
      }
      if (old.importing) live.set(old.id, old);
      else old.pages.forEach((p) => URL.revokeObjectURL(p.thumb));
    }
    let next = live.get(id) || null;
    try {
      if (id && !next) next = await Store.load(id);
      if (now !== visit) return;
      if (next) {
        live.delete(id);
        next.importing ||= 0;
        for (const p of next.pages) if (p.thumbBlob) p.thumb = URL.createObjectURL(p.thumbBlob); else p.thumb ||= '';
      } else {
        library = await Store.list();
        if (now !== visit) return;
      }
    } catch (err) {
      console.error(err);
      toast('Your saved scans couldn’t be read. Reload the page to try again.');
      next = null;
    }
    if (id && !next) {
      history.replaceState(null, '', home());
      toast('That scan is no longer on this device.');
    }
    useScan(next);
    if (next) next.pages.filter((p) => !p.thumb).forEach((p) => refreshThumb(p, true));
    else renderLibrary();
    window.scrollTo(0, 0);
  }
  window.addEventListener('popstate', route);

  function goHome() {
    history.pushState(null, '', home());
    return route();
  }
  $('goHome').addEventListener('click', goHome);

  async function refreshLibrary() {
    const list = await Store.list();
    if (scan) return;
    library = list;
    renderPages();
    renderLibrary();
  }

  const shortDate = (date) => date.toLocaleDateString(undefined, { day: 'numeric', month: 'short',
    year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });

  let covers = [];
  function renderLibrary() {
    covers.forEach((url) => URL.revokeObjectURL(url));
    covers = [];
    $('scans').replaceChildren(...library.map((s) => {
      const item = document.createElement('li');
      item.className = 'scan';
      item.dataset.id = s.id;
      item.innerHTML = `
        <button class="scan-open" type="button" data-act="open">
          <span class="scan-cover"><img alt="" hidden></span>
          <span class="scan-name"></span><span class="scan-meta"></span>
        </button>
        <button class="icon-btn" type="button" data-act="delete">${icon('trash')}</button>`;
      const name = s.name || 'Scan';
      item.querySelector('.scan-name').textContent = name;
      item.querySelector('.scan-meta').textContent = `${plural(s.count, 'page')}, ${shortDate(new Date(s.updated))}`;
      item.querySelector('[data-act="delete"]').setAttribute('aria-label', `Delete ${name}`);
      item.classList.toggle('stack', s.count > 1);
      if (s.cover) {
        covers.push(URL.createObjectURL(s.cover));
        const img = item.querySelector('img');
        img.src = covers.at(-1);
        img.hidden = false;
      }
      return item;
    }));
    $('usage').textContent = 'Saved on this device only.';
    navigator.storage?.estimate?.().then(({ usage }) => {
      if (usage) $('usage').textContent = `Saved on this device only. Using ${formatSize(usage)}.`;
    }).catch(() => {});
  }

  $('scans').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const id = e.target.closest('.scan')?.dataset.id;
    if (act === 'open') { history.pushState(null, '', hashOf(id)); route(); }
    if (act === 'delete') deleteScan(id, library.find((s) => s.id === id).name);
  });

  async function deleteScan(id, name) {
    undoable.push(id);
    try {
      await Store.setDeleted(id, true);
      await refreshLibrary();
    } catch (err) {
      console.error(err);
      forget([id]);
      toast('The scan couldn’t be deleted. Try again.');
      return;
    }
    toast(`${name || 'Scan'} deleted.`, 'Undo', async () => {
      await Store.setDeleted(id, false);
      forget([id]);
      refreshLibrary();
    }, () => { forget([id]); tidyUp(); });
  }

  $('deleteScan').addEventListener('click', async () => {
    const old = scan;
    if (!canStore) {
      useScan(null);
      toast('Scan deleted.', 'Undo', () => useScan(old));
      return;
    }
    // A scan that can't be saved can still be thrown away.
    if (old.saveFailed) old.unsaved = false;
    await goHome();
    if (!scan) deleteScan(old.id, old.name);
  });

  async function start() {
    canStore = await Store.open();
    if (!canStore) {
      $('emptyHint').textContent = 'This browser doesn’t allow saving, so download your PDF before closing the page.';
      useScan(null);
      return;
    }
    await Store.tidy(new Set()).catch(console.error);
    await route();
  }

  /* ---------- Adding photos ---------- */

  async function addFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(f.name));
    if (!files.length) {
      if (fileList.length) toast('Only image files can be added.');
      return;
    }
    await ready;
    const target = scan || newScan();
    const failed = [], unsure = [];
    target.importing += files.length;
    renderPages();
    for (const file of files) {
      await breathe();
      let page = null;
      try {
        const photo = await Imaging.importPhoto(file);
        page = { id: Store.newId(), photoId: Store.newId(), ...photo, rotation: 0, filter: defaultEffect, brightness: 0, contrast: 0, thumb: '' };
        target.pages.push(page);
        if (page.check) unsure.push(page);
      } catch {
        failed.push(file.name);
      }
      target.importing--;
      if (target === scan) {
        renderPages();
        if (page) refreshThumb(page);
      } else {
        target.updated = Date.now();
        saveSoon(target); // the user went elsewhere; its previews are made when it is opened
      }
    }
    if (target !== scan && !target.importing) {
      await saveNow(target);
      if (!target.unsaved) live.delete(target.id);
      if (!scan) refreshLibrary();
    }
    if (target === scan && !pages.length && !target.importing) {
      if (canStore) goHome(); else useScan(null);
    }
    if (failed.length) {
      toast(failed.length === 1
        ? `Couldn't open ${failed[0]}. Save it as JPG or PNG and try again.`
        : `Couldn't open ${failed.length} photos. Save them as JPG or PNG and try again.`);
    } else if (unsure.length && target === scan) {
      toast(`The edges on ${plural(unsure.length, 'page')} need a quick look.`, 'Check', () => {
        const index = pages.findIndex((p) => p.check);
        if (index >= 0) openEditor(index, 'crop');
      });
    }
  }

  /* Thumbnails are drawn one at a time; a page queued twice is drawn once. */
  const queue = new Set();
  let draining = false;
  async function refreshThumb(page, opening = false) {
    page.thumbStale = true;
    if (!opening) touch();
    queue.add(page);
    markBusy(page);
    if (draining) return;
    draining = true;
    while (queue.size) {
      const [p] = queue;
      queue.delete(p);
      if (!pages.includes(p)) continue;
      await breathe();
      try {
        const blob = await Imaging.toJpeg(await Imaging.renderPage(p, THUMB_SIDE), 0.85);
        URL.revokeObjectURL(p.thumb);
        p.thumb = URL.createObjectURL(blob);
        p.thumbBlob = blob;
        p.thumbStale = queue.has(p);
        if (pages.includes(p)) saveSoon(scan);
      } catch (err) {
        console.error(err);
      }
      markBusy(p);
    }
    draining = false;
  }

  function markBusy(page) {
    const card = document.querySelector(`.page[data-id="${page.id}"]`);
    if (!card) return;
    card.classList.toggle('busy', queue.has(page) || !page.thumb);
    card.querySelector('.page-check').hidden = !page.check;
    const img = card.querySelector('img');
    if (page.thumb && img.src !== page.thumb) img.src = page.thumb;
    img.hidden = !page.thumb;
  }

  /* ---------- Page list ---------- */

  function icon(name) {
    return `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
  }

  function renderPages() {
    const focused = document.activeElement?.dataset?.act;
    const focusedId = document.activeElement?.closest?.('.page')?.dataset.id;
    $('pages').innerHTML = pages.map((p, i) => `
      <li class="page" data-id="${p.id}">
        <button class="page-open" type="button" data-act="open" aria-label="Edit page ${i + 1}"><img alt="" draggable="false" hidden></button>
        <button class="page-check" type="button" data-act="check" aria-label="Check the edges of page ${i + 1}" hidden>Check edges</button>
        <div class="page-bar">
          <button class="icon-btn" type="button" data-act="back" aria-label="Move page ${i + 1} earlier" ${i ? '' : 'disabled'}>${icon('left')}</button>
          <span class="page-num">${i + 1}</span>
          <button class="icon-btn" type="button" data-act="forward" aria-label="Move page ${i + 1} later" ${i < pages.length - 1 ? '' : 'disabled'}>${icon('right')}</button>
          <button class="icon-btn" type="button" data-act="delete" aria-label="Delete page ${i + 1}">${icon('trash')}</button>
        </div>
      </li>`).join('')
      + '<li class="page waiting" aria-hidden="true"><span class="page-open"></span></li>'.repeat(scan?.importing || 0);
    pages.forEach(markBusy);
    syncAllEffect();
    if (focused && focusedId) {
      const card = document.querySelector(`.page[data-id="${focusedId}"]`);
      const same = card?.querySelector(`[data-act="${focused}"]`);
      (same?.disabled ? card.querySelector('[data-act="open"]') : same)?.focus();
    }
    const home = !scan, empty = home ? !library.length : !pages.length && !scan.importing;
    $('empty').hidden = !empty;
    $('saved').hidden = !home || empty;
    $('app').classList.remove('is-loading');
    $('app').classList.toggle('is-empty', empty);
    $('app').classList.toggle('is-home', home);
    $('dock').hidden = empty;
    $('orderBar').hidden = pages.length < 2;
    $('openPanel').hidden = home;
    $('addLabel').textContent = home ? 'New scan' : 'Add';
    $('goHome').hidden = home || !canStore;
    if (home || !pages.length) closePanel();
    refreshCount();
  }

  function refreshCount() {
    const count = pages.length, importing = scan?.importing || 0;
    $('title').textContent = scan ? scan.name || 'Scan' : 'DocScanner';
    document.title = scan ? `${scan.name || 'Scan'} – DocScanner` : 'DocScanner';
    $('count').textContent = importing ? `Adding ${importing} more…` : count ? plural(count, 'page') : '';
    $('download').disabled = exporting || importing > 0 || !count;
    $('reverse').disabled = importing > 0;
    $('deleteScan').hidden = !count || importing > 0;
  }

  function orderChanged() {
    touch();
    renderPages();
  }

  function movePage(from, to) {
    if (to < 0 || to >= pages.length || from === to) return;
    pages.splice(to, 0, pages.splice(from, 1)[0]);
    orderChanged();
  }

  function deletePage(index) {
    const [page] = pages.splice(index, 1);
    const ids = [page.id, page.photoId];
    undoable.push(...ids);
    orderChanged();
    toast(`Page ${index + 1} deleted.`, 'Undo', () => {
      forget(ids);
      pages.splice(Math.min(index, pages.length), 0, page);
      orderChanged();
      if (!page.thumb) refreshThumb(page);
    }, () => { forget(ids); tidyUp(); });
  }

  $('pages').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const index = pages.findIndex((p) => p.id === e.target.closest('.page').dataset.id);
    if (act === 'open') openEditor(index);
    if (act === 'check') openEditor(index, 'crop');
    if (act === 'back') movePage(index, index - 1);
    if (act === 'forward') movePage(index, index + 1);
    if (act === 'delete') deletePage(index);
  });

  // For photos that were imported last page first. Pressing it again undoes it.
  $('reverse').addEventListener('click', () => {
    pages.reverse();
    orderChanged();
    toast('Page order reversed.');
  });

  /* Drag a page anywhere in the list. A mouse drags at once; a finger has to
     hold the page for a moment, because moving it straight away scrolls. */
  const HOLD = 300;
  let drag = null; // { id, pointer, x, y, active, ghost, dx, dy, timer }
  const cardOf = (id) => document.querySelector(`.page[data-id="${id}"]`);

  $('pages').addEventListener('pointerdown', (e) => {
    const card = e.target.closest('.page[data-id]');
    if (!card || drag || e.button || pages.length < 2 || e.target.closest('.page-bar button, .page-check')) return;
    drag = { id: card.dataset.id, pointer: e.pointerId, x: e.clientX, y: e.clientY, touch: e.pointerType !== 'mouse', active: false };
    if (drag.touch) drag.timer = setTimeout(startDrag, HOLD);
  });

  function startDrag() {
    const card = cardOf(drag.id), img = card?.querySelector('img');
    if (!card) { endDrag(false); return; }
    const box = (img.hidden ? card : img).getBoundingClientRect();
    const ghost = img.hidden ? document.createElement('div') : img.cloneNode();
    ghost.className = 'ghost';
    Object.assign(ghost.style, { width: `${box.width}px`, height: `${box.height}px`, left: `${box.left}px`, top: `${box.top}px` });
    document.body.append(ghost);
    Object.assign(drag, { active: true, ghost, dx: box.left - drag.x, dy: box.top - drag.y });
    $('pages').classList.add('sorting');
    card.classList.add('dragging');
    if (drag.touch) navigator.vibrate?.(15);
    drag.scroll = setInterval(scrollAtEdge, 16);
  }

  /* Open up the gap where the page would land. */
  function placeDragged() {
    const card = cardOf(drag.id);
    if (!card) return;
    card.classList.add('dragging');
    drag.ghost.style.left = `${drag.x + drag.dx}px`;
    drag.ghost.style.top = `${drag.y + drag.dy}px`;
    const over = document.elementFromPoint(drag.x, drag.y)?.closest('.page[data-id]');
    if (!over || over === card) return;
    const later = card.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING;
    if (later) over.after(card); else over.before(card);
  }

  function scrollAtEdge() {
    const mat = document.querySelector('.mat');
    const inner = mat.scrollHeight > mat.clientHeight + 1 && getComputedStyle(mat).overflowY === 'auto';
    const top = 130, bottom = innerHeight - 130;
    const by = drag.y < top ? (drag.y - top) / 8 : drag.y > bottom ? (drag.y - bottom) / 8 : 0;
    if (!by) return;
    (inner ? mat : window).scrollBy(0, clamp(by, -16, 16));
    placeDragged();
  }

  function endDrag(keep) {
    const { id, active, ghost, timer, scroll } = drag;
    clearTimeout(timer);
    clearInterval(scroll);
    drag = null;
    if (!active) return;
    ghost.remove();
    $('pages').classList.remove('sorting');
    // Letting go also clicks the page: don't open the editor.
    const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, true), 50);
    const from = pages.findIndex((p) => p.id === id);
    const to = [...document.querySelectorAll('.page[data-id]')].findIndex((c) => c.dataset.id === id);
    if (keep && from >= 0 && to >= 0 && from !== to) movePage(from, to);
    else renderPages();
  }

  window.addEventListener('pointermove', (e) => {
    if (e.pointerId !== drag?.pointer) return;
    const moved = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
    if (!drag.active) {
      if (drag.touch) { if (moved > 10) endDrag(false); return; }
      if (moved < 6) return;
      startDrag();
      if (!drag) return;
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    placeDragged();
  });
  window.addEventListener('pointerup', (e) => { if (e.pointerId === drag?.pointer) endDrag(true); });
  window.addEventListener('pointercancel', (e) => { if (e.pointerId === drag?.pointer) endDrag(false); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drag) endDrag(false); });
  $('pages').addEventListener('touchmove', (e) => { if (drag?.active) e.preventDefault(); }, { passive: false });
  $('pages').addEventListener('contextmenu', (e) => { if (drag?.touch) e.preventDefault(); });

  /* ---------- File inputs, drop, paste ---------- */

  document.querySelectorAll('[data-pick]').forEach((b) => {
    b.addEventListener('click', () => $(b.dataset.pick === 'camera' ? 'pickCamera' : 'pickFiles').click());
  });
  for (const id of ['pickFiles', 'pickCamera']) {
    $(id).addEventListener('change', (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      addFiles(files);
    });
  }

  const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $('drop').hidden = $('editor').open;
  });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').hidden = true; });
  window.addEventListener('drop', (e) => {
    $('drop').hidden = true;
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!$('editor').open) addFiles(e.dataTransfer.files);
  });
  window.addEventListener('paste', (e) => {
    if (e.clipboardData?.files.length && !$('editor').open) addFiles(e.clipboardData.files);
  });
  // Only warn when leaving would really lose something.
  window.addEventListener('beforeunload', (e) => {
    if (scan && (scan.unsaved || scan.importing || (!canStore && pages.length)) || live.size) e.preventDefault();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden && scan) saveNow(scan); });

  /* ---------- Settings panel ---------- */

  function openPanel() {
    $('panel').classList.add('open');
    $('scrim').hidden = false;
    $('panelClose').focus();
  }
  function closePanel() {
    if (!$('panel').classList.contains('open')) return;
    $('panel').classList.remove('open');
    $('scrim').hidden = true;
    $('openPanel').focus();
  }
  $('openPanel').addEventListener('click', openPanel);
  $('panelClose').addEventListener('click', closePanel);
  $('scrim').addEventListener('click', closePanel);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('editor').open) closePanel(); });

  $('allEffect').innerHTML = EFFECTS.map(([value, label]) => `<option value="${value}">${label.replace('&', '&amp;')}</option>`).join('')
    + '<option value="" disabled hidden>Mixed</option>';

  $('allEffect').addEventListener('change', (e) => {
    setDefaultEffect(e.target.value);
    for (const p of pages) {
      if (p.filter === defaultEffect) continue;
      p.filter = defaultEffect;
      refreshThumb(p);
    }
  });
  function syncAllEffect() {
    if (!pages.length) return;
    $('allEffect').value = pages.every((p) => p.filter === pages[0].filter) ? pages[0].filter : '';
  }

  function setDefaultEffect(effect) {
    defaultEffect = effect;
    Store.saveSettings({ effect });
  }

  $('fileName').addEventListener('input', () => {
    scan.name = $('fileName').value.trim();
    touch();
    refreshCount();
  });
  // The PDF choices are remembered for the next scan.
  const remembered = Store.settings();
  if (EFFECTS.some(([value]) => value === remembered.effect)) defaultEffect = remembered.effect;
  for (const id of ['pageSize', 'margin', 'quality']) {
    if ([...$(id).options].some((o) => o.value === remembered[id])) $(id).value = remembered[id];
    $(id).addEventListener('input', () => {
      Store.saveSettings({ [id]: $(id).value });
      pdfOutdated();
    });
  }

  /* ---------- PDF export ---------- */

  const formatSize = (bytes) => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

  function save(file) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  async function exportPdf() {
    if (exporting || !pages.length || scan.importing) return;
    if (lastPdf) { save(lastPdf); return; }

    exporting = true;
    const started = edits;
    refreshCount();
    $('share').hidden = true;
    $('exportState').hidden = false;
    $('exportBar').hidden = false;

    // Snapshot, so edits made meanwhile can't produce a half-changed file.
    const job = pages.map((p) => ({ ...p }));
    const title = $('fileName').value.trim() || 'Scan';
    const { side, jpeg } = QUALITY[$('quality').value];
    const options = { size: $('pageSize').value, margin: Number($('margin').value), title };
    try {
      const images = [];
      for (const [i, page] of job.entries()) {
        $('exportBar').value = i / job.length;
        $('exportText').textContent = `Scanning page ${i + 1} of ${job.length}…`;
        await breathe();
        const canvas = await Imaging.renderPage(page, side);
        const blob = await Imaging.toJpeg(canvas, jpeg);
        images.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height });
        canvas.width = canvas.height = 0; // free memory early on phones
      }
      const name = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/\.pdf$/i, '') + '.pdf';
      const pdf = new File([PdfWriter.build(images, options)], name, { type: 'application/pdf' });
      save(pdf);
      lastPdf = started === edits ? pdf : null;
      $('exportText').textContent = `${name} is ready: ${plural(job.length, 'page')}, ${formatSize(pdf.size)}.`;
      $('share').hidden = !lastPdf || !navigator.canShare?.({ files: [lastPdf] });
    } catch (err) {
      console.error(err);
      $('exportText').textContent = 'The PDF could not be made. Choose "Smaller file" under Quality and try again.';
    }
    $('exportBar').hidden = true;
    exporting = false;
    refreshCount();
  }
  $('download').addEventListener('click', exportPdf);
  $('share').addEventListener('click', async () => {
    try {
      await navigator.share({ files: [lastPdf], title: lastPdf.name });
    } catch (err) {
      if (err.name !== 'AbortError') toast('Sharing failed. Use Download PDF instead.');
    }
  });

  /* ---------- Editor ---------- */

  const ed = { index: 0, page: null, source: null, flat: null, tab: 'effect', load: 0, frameRequest: 0,
    zoom: 1, panX: 0, panY: 0,
    points: null, // corners tapped so far, while marking them by hand
    dragging: false };
  const corners = [...document.querySelectorAll('.corner')];
  const sides = [...document.querySelectorAll('.side')]; // top, right, bottom, left

  $('effects').innerHTML = EFFECTS.map(([value, label]) =>
    `<button type="button" data-effect="${value}"><canvas width="1" height="1"></canvas>${label.replace('&', '&amp;')}</button>`).join('');

  async function openEditor(index, tab = 'effect') {
    if (!$('editor').open) { ed.tab = tab; $('editor').showModal(); }
    const load = ++ed.load;
    ed.index = index;
    ed.page = pages[index];
    ed.source = ed.flat = null;
    ed.points = null;
    $('edTitle').textContent = `Page ${index + 1} of ${pages.length}`;
    $('edPrev').disabled = index === 0;
    $('edNext').disabled = index === pages.length - 1;
    syncControls();
    const source = await Imaging.toCanvas(ed.page.blob, EDITOR_SOURCE);
    if (load !== ed.load) return; // moved on to another page
    ed.source = source;
    reflatten();
    resetZoom();
    showTab(ed.tab);
  }

  function reflatten() {
    ed.flat = Imaging.rotate(Imaging.flatten(ed.source, ed.page.corners, EDITOR_SIDE), ed.page.rotation);
    const scale = Math.min(1, 260 / Math.max(ed.flat.width, ed.flat.height));
    const mini = Imaging.makeCanvas(ed.flat.width * scale, ed.flat.height * scale);
    const mctx = mini.getContext('2d', { willReadFrequently: true });
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(ed.flat, 0, 0, mini.width, mini.height);
    document.querySelectorAll('[data-effect]').forEach((b) => {
      const c = b.querySelector('canvas');
      c.width = mini.width;
      c.height = mini.height;
      c.getContext('2d').drawImage(Imaging.applyEffect(mini, { filter: b.dataset.effect }), 0, 0);
    });
  }

  function showTab(tab) {
    // Leaving the crop view applies the new corners.
    if (ed.tab === 'crop' && tab !== 'crop' && ed.source) {
      edgesChecked();
      reflatten();
    }
    if (tab !== ed.tab) resetZoom();
    ed.tab = tab;
    ed.points = null;
    $('loupe').hidden = true;
    for (const t of ['effect', 'crop', 'adjust']) {
      $(`tab-${t}`).setAttribute('aria-selected', t === tab);
      $(`tab-${t}`).tabIndex = t === tab ? 0 : -1;
      $(`pane-${t}`).hidden = t !== tab;
    }
    $('stage').classList.toggle('cropping', tab === 'crop');
    draw();
  }

  /* Moving on from the crop view means the outline was fine. */
  function edgesChecked() {
    if (!ed.page.check) return;
    ed.page.check = false;
    markBusy(ed.page);
    touch();
  }

  function draw() {
    if (!ed.source) return;
    const picture = ed.tab === 'crop' ? ed.source : Imaging.applyEffect(ed.flat, ed.page);
    const view = $('view');
    view.width = picture.width;
    view.height = picture.height;
    view.getContext('2d').drawImage(picture, 0, 0);
    fitFrame();
    drawCorners();
  }
  function drawSoon() {
    cancelAnimationFrame(ed.frameRequest);
    ed.frameRequest = requestAnimationFrame(draw);
  }

  function fitFrame() {
    const view = $('view'), stage = $('stage');
    const pad = 56; // room for corner handles that sit on the photo's edge
    const scale = ed.zoom * Math.min((stage.clientWidth - pad) / view.width, (stage.clientHeight - pad - ZOOM_BAR) / view.height);
    const w = Math.max(1, view.width * scale), h = Math.max(1, view.height * scale);
    const reachX = Math.max(0, (w + pad - stage.clientWidth) / 2);
    const reachY = Math.max(0, (h + pad + ZOOM_BAR - stage.clientHeight) / 2);
    ed.panX = clamp(ed.panX, -reachX, reachX);
    ed.panY = clamp(ed.panY, -reachY, reachY);
    const frame = $('frame').style;
    frame.width = `${w}px`;
    frame.height = `${h}px`;
    frame.transform = `translate(-50%, -50%) translate(${ed.panX}px, ${ed.panY - ZOOM_BAR / 2}px)`;
    stage.classList.toggle('zoomed', ed.zoom > 1);
    $('zoomFit').textContent = `${Math.round(ed.zoom * 100)}%`;
    $('zoomOut').disabled = ed.zoom <= 1;
    $('zoomIn').disabled = ed.zoom >= MAX_ZOOM;
  }

  /* ---------- Zoom and pan ---------- */

  function resetZoom() {
    ed.zoom = 1;
    ed.panX = ed.panY = 0;
  }

  /* Zoom while keeping the spot at (clientX, clientY) where it is. */
  function zoomTo(zoom, clientX, clientY) {
    if (!ed.source || ed.dragging) return;
    const box = $('stage').getBoundingClientRect();
    const x = clientX === undefined ? 0 : clientX - box.left - box.width / 2;
    const y = clientY === undefined ? 0 : clientY - box.top - (box.height - ZOOM_BAR) / 2;
    const next = clamp(zoom, 1, MAX_ZOOM);
    const ratio = next / ed.zoom;
    ed.panX = x - (x - ed.panX) * ratio;
    ed.panY = y - (y - ed.panY) * ratio;
    ed.zoom = next;
    fitFrame();
  }
  $('zoomIn').addEventListener('click', () => zoomTo(ed.zoom * 1.5));
  $('zoomOut').addEventListener('click', () => zoomTo(ed.zoom / 1.5));
  $('zoomFit').addEventListener('click', () => zoomTo(1));
  $('stage').addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomTo(ed.zoom * Math.exp(-clamp(e.deltaY, -100, 100) * 0.003), e.clientX, e.clientY);
  }, { passive: false });

  /* One finger pans (or marks a corner), two fingers zoom. */
  const touches = new Map();
  let placing = false;
  const toPhoto = (e) => {
    const box = $('frame').getBoundingClientRect();
    return { x: clamp((e.clientX - box.left) / box.width, 0, 1), y: clamp((e.clientY - box.top) / box.height, 0, 1) };
  };
  $('stage').addEventListener('pointerdown', (e) => {
    if (!ed.source || ed.dragging || e.button || e.target.closest('button')) return;
    $('stage').setPointerCapture(e.pointerId);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    placing = Boolean(ed.points) && touches.size === 1;
    if (placing) showLoupe(toPhoto(e));
    else $('loupe').hidden = true;
  });
  $('stage').addEventListener('pointermove', (e) => {
    const last = touches.get(e.pointerId);
    if (!last) {
      // With a mouse, preview the spot before clicking.
      if (ed.points && e.pointerType === 'mouse' && !e.target.closest('button')) showLoupe(toPhoto(e));
      return;
    }
    const now = { x: e.clientX, y: e.clientY };
    if (touches.size === 2) {
      const other = [...touches].find(([id]) => id !== e.pointerId)[1];
      const mid = (p) => ({ x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 });
      const spread = (p) => Math.max(20, Math.hypot(p.x - other.x, p.y - other.y));
      ed.panX += mid(now).x - mid(last).x;
      ed.panY += mid(now).y - mid(last).y;
      zoomTo(ed.zoom * (spread(now) / spread(last)), mid(now).x, mid(now).y);
    } else if (placing) {
      showLoupe(toPhoto(e));
    } else if (touches.size === 1) {
      ed.panX += now.x - last.x;
      ed.panY += now.y - last.y;
      fitFrame();
    }
    touches.set(e.pointerId, now);
  });
  const lift = (e) => {
    if (!touches.delete(e.pointerId) || !placing) return;
    placing = false;
    $('loupe').hidden = true;
    if (e.type === 'pointerup' && ed.points && ed.source) addPoint(toPhoto(e));
  };
  $('stage').addEventListener('pointerup', lift);
  $('stage').addEventListener('pointercancel', lift);
  $('stage').addEventListener('pointerleave', () => { if (ed.points && !placing) $('loupe').hidden = true; });

  new ResizeObserver(() => { if (ed.source) fitFrame(); }).observe($('stage'));

  function syncControls() {
    const p = ed.page;
    document.querySelectorAll('[data-effect]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.effect === p.filter));
    for (const key of ['brightness', 'contrast']) {
      $(key).value = p[key];
      $(`${key}Out`).textContent = p[key] > 0 ? `+${p[key]}` : p[key];
    }
    $('applyAll').hidden = pages.length < 2;
  }

  function change(patch) {
    Object.assign(ed.page, patch);
    syncControls();
    syncAllEffect();
    refreshThumb(ed.page);
    drawSoon();
  }

  $('effects').addEventListener('click', (e) => {
    const effect = e.target.closest('[data-effect]')?.dataset.effect;
    if (effect) change({ filter: effect });
  });
  $('applyAll').addEventListener('click', () => {
    const { filter, brightness, contrast } = ed.page;
    for (const p of pages) {
      if (p === ed.page) continue;
      Object.assign(p, { filter, brightness, contrast });
      refreshThumb(p);
    }
    setDefaultEffect(filter);
    syncAllEffect();
    toast(`Look applied to all ${pages.length} pages.`);
  });
  for (const key of ['brightness', 'contrast']) {
    $(key).addEventListener('input', () => {
      ed.page[key] = Number($(key).value);
      syncControls();
      drawSoon();
    });
    $(key).addEventListener('change', () => refreshThumb(ed.page));
  }
  $('adjustReset').addEventListener('click', () => {
    ed.page.rotation = 0;
    if (ed.source) reflatten();
    change({ brightness: 0, contrast: 0 });
  });
  const turn = (by) => {
    if (!ed.source) return;
    ed.page.rotation = (ed.page.rotation + by + 4) % 4;
    resetZoom();
    reflatten();
    change({});
  };
  $('rotL').addEventListener('click', () => turn(-1));
  $('rotR').addEventListener('click', () => turn(1));

  const tabs = ['effect', 'crop', 'adjust'];
  tabs.forEach((t, i) => {
    $(`tab-${t}`).addEventListener('click', () => showTab(t));
    $(`tab-${t}`).addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      const next = tabs[(i + step + tabs.length) % tabs.length];
      showTab(next);
      $(`tab-${next}`).focus();
    });
  });

  $('edPrev').addEventListener('click', () => openEditor(ed.index - 1));
  $('edNext').addEventListener('click', () => openEditor(ed.index + 1));
  $('edDone').addEventListener('click', () => {
    if (ed.tab === 'crop' && ed.source) edgesChecked();
    $('editor').close();
  });
  $('editor').addEventListener('close', () => {
    ed.load++;
    ed.source = ed.flat = null;
    ed.points = null;
    ed.dragging = false;
    touches.clear();
    document.querySelector(`.page[data-id="${ed.page.id}"] .page-open`)?.focus();
  });

  /* ---------- Crop corners ---------- */

  function drawCorners() {
    const marking = Boolean(ed.points);
    const shown = marking ? ed.points : ed.page.corners;
    corners.forEach((el, i) => {
      el.hidden = i >= shown.length;
      if (el.hidden) return;
      el.style.left = `${shown[i].x * 100}%`;
      el.style.top = `${shown[i].y * 100}%`;
    });
    $('stage').classList.toggle('pointing', marking);
    $('cropPoint').textContent = marking ? 'Cancel' : 'Tap 4 corners';
    $('cropApply').disabled = marking;
    $('cropNote').textContent = marking
      ? `Tap a corner of the sheet: ${ed.points.length} of 4 done.`
      : ed.page.check ? 'These edges may be off. Drag a corner or a side to fix them, or tap 4 corners.'
      : 'Drag a corner or a side onto the sheet’s edge.';
    if (marking) return;

    const view = $('view');
    const pts = shown.map((c) => [c.x * 100, c.y * 100]);
    sides.forEach((el, i) => {
      const a = shown[i], b = shown[(i + 1) % 4];
      el.style.left = `${(a.x + b.x) * 50}%`;
      el.style.top = `${(a.y + b.y) * 50}%`;
      el.style.transform = `rotate(${Math.atan2((b.y - a.y) * view.height, (b.x - a.x) * view.width)}rad)`;
    });
    $('quad').setAttribute('points', pts.join(' '));
    $('shade').setAttribute('d', `M0 0H100V100H0Z M${pts.join('L')}Z`);
  }

  function tryCorners(next) {
    if (!Imaging.isConvex(next)) return; // corners must not cross
    ed.page.corners = next;
    ed.page.check = false;
    drawCorners();
  }

  function moveCorner(from, i, x, y) {
    const next = from.map((c) => ({ ...c }));
    next[i] = { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
    tryCorners(next);
  }

  /* Move side i so that it passes through (x, y), keeping its angle. Its two
     corners slide along the neighbouring sides. */
  function moveSide(from, i, x, y) {
    const a = from[i], b = from[(i + 1) % 4];
    const slide = (corner, far) => {
      const dx = corner.x - far.x, dy = corner.y - far.y;
      const ex = b.x - a.x, ey = b.y - a.y;
      const t = ((x - far.x) * ey - (y - far.y) * ex) / (dx * ey - dy * ex);
      return { x: clamp(far.x + dx * t, 0, 1), y: clamp(far.y + dy * t, 0, 1) };
    };
    const next = from.map((c) => ({ ...c }));
    next[i] = slide(a, from[(i + 3) % 4]);
    next[(i + 1) % 4] = slide(b, from[(i + 2) % 4]);
    tryCorners(next);
  }

  /* Magnified view of the photo around p, with a crosshair on the exact spot. */
  function showLoupe(p) {
    const loupe = $('loupe'), ctx = loupe.getContext('2d');
    const { width: sw, height: sh } = ed.source;
    const size = loupe.width, half = size / 2;
    const scale = size / (Math.max(sw, sh) / 12 / Math.max(1, ed.zoom / 1.5));
    const at = (c) => [half + (c.x - p.x) * sw * scale, half + (c.y - p.y) * sh * scale];
    ctx.fillStyle = '#17352f';
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(ed.source, ...at({ x: 0, y: 0 }), sw * scale, sh * scale);
    if (!ed.points) {
      ctx.strokeStyle = '#f4bd3a';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ed.page.corners.forEach((c) => ctx.lineTo(...at(c)));
      ctx.closePath();
      ctx.stroke();
    }
    for (const [color, width] of [['#fff', 5], ['#c21f1f', 2]]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(half - 22, half); ctx.lineTo(half + 22, half);
      ctx.moveTo(half, half - 22); ctx.lineTo(half, half + 22);
      ctx.stroke();
    }
    // Keep the magnifier away from the finger.
    const frame = $('frame').getBoundingClientRect(), stage = $('stage').getBoundingClientRect();
    loupe.classList.toggle('right', frame.left + p.x * frame.width < stage.left + stage.width / 2);
    loupe.hidden = false;
  }

  /* Dragging a corner or a side. `spot` gives the handle's current position. */
  function makeDraggable(el, spot, move) {
    let grab = null;
    el.addEventListener('pointerdown', (e) => {
      if (!ed.source || ed.dragging || e.button) return;
      const box = $('frame').getBoundingClientRect(), p = spot();
      // Remember the offset so the handle doesn't jump to the finger.
      grab = { box, from: ed.page.corners, dx: box.left + p.x * box.width - e.clientX, dy: box.top + p.y * box.height - e.clientY };
      ed.dragging = true;
      el.setPointerCapture(e.pointerId);
      showLoupe(p);
    });
    el.addEventListener('pointermove', (e) => {
      if (!grab) return;
      move(grab.from, (e.clientX + grab.dx - grab.box.left) / grab.box.width, (e.clientY + grab.dy - grab.box.top) / grab.box.height);
      showLoupe(spot());
    });
    const release = () => {
      if (!grab) return;
      grab = null;
      ed.dragging = false;
      $('loupe').hidden = true;
      refreshThumb(ed.page);
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
  }

  sides.forEach((el, i) => makeDraggable(el, () => {
    const a = ed.page.corners[i], b = ed.page.corners[(i + 1) % 4];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }, (from, x, y) => moveSide(from, i, x, y)));

  corners.forEach((el, i) => {
    makeDraggable(el, () => ed.page.corners[i], (from, x, y) => moveCorner(from, i, x, y));
    el.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!step || !ed.source || ed.points) return;
      e.preventDefault();
      const by = e.shiftKey ? 0.02 : 0.002;
      const c = ed.page.corners[i];
      moveCorner(ed.page.corners, i, c.x + step[0] * by, c.y + step[1] * by);
      showLoupe(ed.page.corners[i]);
      refreshThumb(ed.page);
    });
    el.addEventListener('blur', () => { if (!ed.dragging) $('loupe').hidden = true; });
  });

  /* Marking the four corners by tapping them, in any order. */
  function addPoint(p) {
    ed.points.push(p);
    if (ed.points.length === 4) {
      const quad = EdgeFinder.orderCorners(ed.points);
      if (Imaging.isConvex(quad)) {
        setCorners(quad);
        return;
      }
      ed.points = [];
      toast('Those points don’t form a sheet. Tap its four corners again.');
    }
    drawCorners();
  }
  function stopMarking() {
    ed.points = null;
    $('loupe').hidden = true;
    drawCorners();
  }
  $('cropPoint').addEventListener('click', () => {
    if (!ed.source) return;
    if (ed.points) { stopMarking(); return; }
    ed.points = [];
    drawCorners();
  });
  $('cropApply').addEventListener('click', () => { showTab('effect'); $('tab-effect').focus(); });
  $('editor').addEventListener('cancel', (e) => {
    if (ed.points) { e.preventDefault(); stopMarking(); }
  });

  function setCorners(next, check = false) {
    ed.points = null;
    ed.page.corners = next;
    ed.page.check = check;
    drawCorners();
    refreshThumb(ed.page);
  }
  $('cropAuto').addEventListener('click', () => {
    if (!ed.source) return;
    const found = Imaging.detectPage(ed.source);
    setCorners(found.corners, !found.sure);
    if (!found.found) toast('No clear page edges found. Drag the corners to set them.');
  });
  $('cropFull').addEventListener('click', () => setCorners(Imaging.fullFrame()));

  /* One photo of an open book -> a left page and a right page. */
  $('cropSplit').addEventListener('click', () => {
    if (!ed.source) return;
    const [tl, tr, br, bl] = ed.page.corners;
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const turned = ed.page.rotation % 2 === 1;
    let halves = turned
      ? [[tl, tr, mid(tr, br), mid(tl, bl)], [mid(tl, bl), mid(tr, br), br, bl]]
      : [[tl, mid(tl, tr), mid(bl, br), bl], [mid(tl, tr), tr, br, mid(bl, br)]];
    // Order the halves left to right as the rotated page is seen.
    if (ed.page.rotation === 1 || ed.page.rotation === 2) halves = halves.reverse();
    const copy = (quad) => quad.map((c) => ({ ...c }));
    const second = { ...ed.page, id: Store.newId(), corners: copy(halves[1]), check: false, thumb: '', thumbBlob: null, thumbSaved: null };
    ed.page.corners = copy(halves[0]);
    ed.page.check = false;
    pages.splice(ed.index + 1, 0, second);
    orderChanged();
    refreshThumb(ed.page);
    refreshThumb(second);
    openEditor(ed.index);
    toast(`Split into pages ${ed.index + 1} and ${ed.index + 2}.`);
  });

  const ready = start();
})();
