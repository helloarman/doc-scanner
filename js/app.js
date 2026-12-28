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

  /* page: { id, blob, corners, rotation, filter, brightness, contrast, thumb } */
  let pages = [];
  let nextId = 1;
  let defaultEffect = 'magic';
  let importing = 0;
  let exporting = false;
  let lastPdf = null;

  // Let the browser paint between heavy steps. (A timer, because animation
  // frames stop when the tab is in the background.)
  const breathe = () => new Promise((r) => setTimeout(r, 0));

  /* ---------- Toast ---------- */

  let toastTimer;
  function toast(text, action, onAction) {
    const el = $('toast');
    $('toastText').textContent = text;
    $('toastAction').hidden = !action;
    $('toastAction').textContent = action || '';
    $('toastAction').onclick = () => { hideToast(); onAction(); };
    // Re-showing puts it above an open dialog.
    if (el.showPopover) { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); }
    else el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, action ? 7000 : 4500);
  }
  function hideToast() {
    const el = $('toast');
    if (!el.hidePopover) el.hidden = true;
    else if (el.matches(':popover-open')) el.hidePopover();
  }
  if (!$('toast').showPopover) $('toast').hidden = true;

  /* ---------- Adding photos ---------- */

  async function addFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(f.name));
    if (!files.length) {
      if (fileList.length) toast('Only image files can be added.');
      return;
    }
    const failed = [];
    importing += files.length;
    refreshCount();
    for (const file of files) {
      await breathe();
      try {
        const photo = await Imaging.importPhoto(file);
        const page = { id: nextId++, ...photo, rotation: 0, filter: defaultEffect, brightness: 0, contrast: 0, thumb: '' };
        pages.push(page);
        renderPages();
        refreshThumb(page);
      } catch {
        failed.push(file.name);
      }
      importing--;
      refreshCount();
    }
    if (failed.length) {
      toast(failed.length === 1
        ? `Couldn't open ${failed[0]}. Save it as JPG or PNG and try again.`
        : `Couldn't open ${failed.length} photos. Save them as JPG or PNG and try again.`);
    }
  }

  /* Thumbnails are drawn one at a time; a page queued twice is drawn once. */
  const queue = new Set();
  let draining = false;
  async function refreshThumb(page) {
    lastPdf = null;
    $('exportState').hidden = !exporting;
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
      <li class="page" data-id="${p.id}" draggable="true">
        <button class="page-open" type="button" data-act="open" aria-label="Edit page ${i + 1}"><img alt="" draggable="false" hidden></button>
        <div class="page-bar">
          <button class="icon-btn" type="button" data-act="back" aria-label="Move page ${i + 1} earlier" ${i ? '' : 'disabled'}>${icon('left')}</button>
          <span class="page-num">${i + 1}</span>
          <button class="icon-btn" type="button" data-act="forward" aria-label="Move page ${i + 1} later" ${i < pages.length - 1 ? '' : 'disabled'}>${icon('right')}</button>
          <button class="icon-btn" type="button" data-act="delete" aria-label="Delete page ${i + 1}">${icon('trash')}</button>
        </div>
      </li>`).join('');
    pages.forEach(markBusy);
    syncAllEffect();
    if (focused && focusedId) {
      const card = document.querySelector(`.page[data-id="${focusedId}"]`);
      const same = card?.querySelector(`[data-act="${focused}"]`);
      (same?.disabled ? card.querySelector('[data-act="open"]') : same)?.focus();
    }
    $('empty').hidden = pages.length > 0;
    $('app').classList.toggle('is-empty', !pages.length);
    $('dock').hidden = !pages.length;
    $('clearAll').hidden = !pages.length;
    if (!pages.length) closePanel();
    refreshCount();
  }

  function refreshCount() {
    const el = $('count');
    el.hidden = !pages.length && !importing;
    const total = `${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`;
    el.textContent = importing ? `Adding ${importing} more…` : total;
    $('download').disabled = exporting || importing > 0 || !pages.length;
  }

  function orderChanged() {
    lastPdf = null;
    if (!exporting) $('exportState').hidden = true;
    renderPages();
  }

  function movePage(from, to) {
    if (to < 0 || to >= pages.length || from === to) return;
    pages.splice(to, 0, pages.splice(from, 1)[0]);
    orderChanged();
  }

  function deletePage(index) {
    const [page] = pages.splice(index, 1);
    orderChanged();
    toast(`Page ${index + 1} deleted.`, 'Undo', () => {
      pages.splice(Math.min(index, pages.length), 0, page);
      orderChanged();
      if (!page.thumb) refreshThumb(page);
    });
  }

  $('pages').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const index = pages.findIndex((p) => p.id === Number(e.target.closest('.page').dataset.id));
    if (act === 'open') openEditor(index);
    if (act === 'back') movePage(index, index - 1);
    if (act === 'forward') movePage(index, index + 1);
    if (act === 'delete') deletePage(index);
  });

  $('clearAll').addEventListener('click', () => {
    const removed = pages;
    pages = [];
    orderChanged();
    toast('All pages removed.', 'Undo', () => {
      pages = removed.concat(pages);
      orderChanged();
      removed.filter((p) => !p.thumb).forEach(refreshThumb);
    });
  });

  // Drag to reorder (mouse); touch screens use the arrow buttons.
  let dragId = null;
  $('pages').addEventListener('dragstart', (e) => {
    const card = e.target.closest?.('.page');
    if (!card) return;
    dragId = Number(card.dataset.id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', '');
    card.classList.add('dragging');
  });
  $('pages').addEventListener('dragover', (e) => {
    if (dragId === null) return;
    e.preventDefault();
    document.querySelectorAll('.page.over').forEach((c) => c.classList.remove('over'));
    e.target.closest('.page:not(.dragging)')?.classList.add('over');
  });
  $('pages').addEventListener('drop', (e) => {
    const target = e.target.closest('.page');
    if (dragId === null || !target) return;
    e.preventDefault();
    const at = (id) => pages.findIndex((p) => p.id === id);
    movePage(at(dragId), at(Number(target.dataset.id)));
  });
  $('pages').addEventListener('dragend', () => {
    dragId = null;
    document.querySelectorAll('.page').forEach((c) => c.classList.remove('dragging', 'over'));
  });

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

  const hasFiles = (e) => dragId === null && e.dataTransfer?.types.includes('Files');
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
  window.addEventListener('beforeunload', (e) => { if (pages.length) e.preventDefault(); });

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

  $('fileName').value = `Scan ${new Date().toLocaleDateString('en-CA')}`;
  $('allEffect').innerHTML = EFFECTS.map(([value, label]) => `<option value="${value}">${label.replace('&', '&amp;')}</option>`).join('')
    + '<option value="" disabled hidden>Mixed</option>';

  $('allEffect').addEventListener('change', (e) => {
    defaultEffect = e.target.value;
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

  for (const id of ['fileName', 'pageSize', 'margin', 'quality']) {
    $(id).addEventListener('input', () => {
      lastPdf = null;
      if (!exporting) $('exportState').hidden = true;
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
    if (exporting || importing || !pages.length) return;
    if (lastPdf) { save(lastPdf); return; }

    exporting = true;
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
      lastPdf = new File([PdfWriter.build(images, options)], name, { type: 'application/pdf' });
      save(lastPdf);
      $('exportText').textContent = `${name} is ready: ${job.length} ${job.length === 1 ? 'page' : 'pages'}, ${formatSize(lastPdf.size)}.`;
      $('share').hidden = !navigator.canShare?.({ files: [lastPdf] });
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

  async function openEditor(index) {
    if (!$('editor').open) { ed.tab = 'effect'; $('editor').showModal(); }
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
    if (ed.tab === 'crop' && tab !== 'crop' && ed.source) reflatten();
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
    defaultEffect = filter;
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
  $('edDone').addEventListener('click', () => $('editor').close());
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
      const quad = Imaging.orderCorners(ed.points);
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

  function setCorners(next) {
    ed.points = null;
    ed.page.corners = next;
    drawCorners();
    refreshThumb(ed.page);
  }
  $('cropAuto').addEventListener('click', () => {
    if (!ed.source) return;
    const found = Imaging.detectPage(ed.source);
    setCorners(found);
    if (found.every((c) => c.x % 1 === 0 && c.y % 1 === 0)) toast('No clear page edges found. Drag the corners to set them.');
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
    const second = { ...ed.page, id: nextId++, corners: copy(halves[1]), thumb: '' };
    ed.page.corners = copy(halves[0]);
    pages.splice(ed.index + 1, 0, second);
    orderChanged();
    refreshThumb(ed.page);
    refreshThumb(second);
    openEditor(ed.index);
    toast(`Split into pages ${ed.index + 1} and ${ed.index + 2}.`);
  });

  renderPages();
})();
