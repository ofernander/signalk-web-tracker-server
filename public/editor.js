/* ============================================================
   Editor — direct edits to the track and logs.

   Loaded only after an editor logs in (loadEditor in app.js). It runs in
   app.js's global scope and uses its state and helpers directly: map,
   styleReady, refresh, allPoints, currentPoints, drawnPoints, allLogs,
   isNarrowed, closeLogModal, fmtWhen, fmtValue, FETCH_HEADERS, el and the
   LYR_* ids. app.js calls back in through the `editor` object below.

   Every change goes to /api/edit/* (src/edit.js), which checks the editor
   role again and validates exactly as the boat's ingest does. After a save
   the page refreshes from api/track like any other update.
   ============================================================ */

(() => {
  'use strict';

  // Mirrors of the server's limits (src/ingestLog.js) so problems show up in
  // the form instead of as a rejected save.
  const MAX_PHOTOS = 12;
  const MAX_PHOTO_BYTES = 1024 * 1024;
  // New photos travel base64'd (+33%) inside a 5mb request body.
  const MAX_NEW_PHOTO_BYTES = 3.5 * 1024 * 1024;
  // Photos are resized in the browser before upload, like noon-log does.
  const PHOTO_MAX_EDGE = 1600;

  const SRC_DRAFT = 'edit-draft';
  const LYR_DRAFT_LINE = 'edit-draft-line';
  const LYR_DRAFT_POINTS = 'edit-draft-points';

  // --- small helpers ---

  /**
   * Build an element. String children become text nodes, never markup —
   * log text and labels are user-written.
   */
  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, v);
    }
    for (const c of children) if (c !== null && c !== undefined) node.append(c);
    return node;
  }

  function icon(d) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.8');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);
    return svg;
  }

  const nowSec = () => Math.floor(Date.now() / 1000);
  const latestPoint = () => allPoints[allPoints.length - 1] || null;

  function sentence(s) {
    const t = String(s);
    return t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.');
  }

  /** POST to an edit route. Resolves with the JSON reply; throws a readable Error. */
  async function post(path, body) {
    let res;
    try {
      res = await fetch(path, { method: 'POST', headers: FETCH_HEADERS, body: JSON.stringify(body) });
    } catch {
      throw new Error('Could not reach the server.');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('Your editor login has expired. Log in again from the lock icon.');
    }
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw new Error(data && data.error ? sentence(data.error) : `Server error (${res.status}).`);
    return data;
  }

  function setPicking(on) {
    editor.picking = on;
    map.getCanvas().style.cursor = on ? 'crosshair' : '';
  }

  // Local date-time for <input type="datetime-local">, minute precision.
  function toLocalInput(ts) {
    const d = new Date(ts * 1000);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fromLocalInput(value) {
    const ms = new Date(value).getTime(); // no offset in the string = local time
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  }

  // --- draft layer: the line drawn while adding points ---

  function draftData(features) {
    return { type: 'FeatureCollection', features };
  }

  function ensureDraftLayers() {
    if (!styleReady || map.getSource(SRC_DRAFT)) return;
    map.addSource(SRC_DRAFT, { type: 'geojson', data: draftData([]) });
    map.addLayer({
      id: LYR_DRAFT_LINE,
      type: 'line',
      source: SRC_DRAFT,
      filter: ['==', ['geometry-type'], 'LineString'],
      paint: { 'line-color': '#c9a227', 'line-width': 3, 'line-dasharray': [2, 1.5] }
    });
    map.addLayer({
      id: LYR_DRAFT_POINTS,
      type: 'circle',
      source: SRC_DRAFT,
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-radius': 5,
        'circle-color': '#c9a227',
        'circle-stroke-width': 2,
        'circle-stroke-color': '#0b2b3a'
      }
    });
  }

  function setDraft(features) {
    const src = map.getSource(SRC_DRAFT);
    if (src) src.setData(draftData(features));
  }

  // ============================================================
  // Points: delete one, delete a range
  // ============================================================

  async function deletePoint(point) {
    // A drawn dot can stand for a run of stationary fixes (collapseCoincident);
    // delete the whole run or the dot stays.
    const from = point.runStart ?? point.ts;
    const to = point.ts;
    const n = allPoints.filter(p => p.ts >= from && p.ts <= to).length;
    const msg = n > 1
      ? `Delete this position? It stands for ${n} fixes, ${fmtWhen(from)} to ${fmtWhen(to)}.`
      : `Delete the fix at ${fmtWhen(to)}?`;
    if (!confirm(msg)) return;
    try {
      await post('api/edit/points/delete', { from, to });
    } catch (err) {
      alert(err.message);
      return;
    }
    refresh();
  }

  // Lives on the date-range row, shown only while the range is narrowed —
  // "the whole track" is never one click from deletion.
  const rangeDeleteBtn = h('button', {
    type: 'button',
    class: 'range-reset ed-range-delete',
    hidden: true,
    onclick: deleteRange
  });
  el.range.appendChild(rangeDeleteBtn);

  async function deleteRange() {
    if (currentPoints.length === 0) return;
    const from = currentPoints[0].ts;
    const to = currentPoints[currentPoints.length - 1].ts;
    const n = currentPoints.length;
    if (!confirm(`Delete ${n} point${n === 1 ? '' : 's'} from ${fmtWhen(from)} to ${fmtWhen(to)}? Logs in this range are kept.`)) return;
    try {
      await post('api/edit/points/delete', { from, to });
    } catch (err) {
      alert(err.message);
      return;
    }
    refresh();
  }

  // ============================================================
  // Points: add after a fix (fill a gap)
  // ============================================================

  let adding = null; // { after: point, next: point | null, coords: [[lon, lat], ...] }

  const addBar = h('div', { class: 'ed-bar', hidden: true },
    h('span', { class: 'ed-bar-text' }),
    h('button', { type: 'button', class: 'ed-btn', onclick: () => {
      adding.coords.pop();
      drawAdding();
    } }, 'Undo'),
    h('button', { type: 'button', class: 'ed-btn ed-primary', onclick: finishAdding }, 'Done'),
    h('button', { type: 'button', class: 'ed-btn', onclick: stopAdding }, 'Cancel')
  );
  document.body.appendChild(addBar);

  function startAddPoints(point) {
    closeForm();
    adding = {
      after: point,
      next: allPoints.find(p => p.ts > point.ts) || null,
      coords: []
    };
    ensureDraftLayers();
    setPicking(true);
    addBar.hidden = false;
    drawAdding();
  }

  function drawAdding() {
    const { after, next, coords } = adding;
    // The line runs from the chosen fix through the clicks and on to the next
    // fix, so it previews exactly how the track will reconnect.
    const line = [[after.lon, after.lat], ...coords];
    if (next) line.push([next.lon, next.lat]);
    setDraft([
      { type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: {} },
      ...coords.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties: {} }))
    ]);
    const n = coords.length;
    addBar.querySelector('.ed-bar-text').textContent =
      `Click the map to add points after ${fmtWhen(after.ts)} · ${n} added`;
  }

  function stopAdding() {
    adding = null;
    addBar.hidden = true;
    setDraft([]);
    setPicking(false);
  }

  async function finishAdding() {
    if (adding.coords.length === 0) {
      stopAdding();
      return;
    }
    try {
      await post('api/edit/points/add', {
        after: adding.after.ts,
        points: adding.coords.map(([lon, lat]) => ({ lat, lon }))
      });
    } catch (err) {
      alert(err.message);
      return; // stay in the mode so nothing drawn is lost
    }
    stopAdding();
    refresh();
  }

  // ============================================================
  // Logs: the form (new and existing)
  // ============================================================

  let draft = null;        // the log being edited; null when the form is closed
  let draftMarker = null;  // its position on the map, draggable

  const f = {}; // form controls, filled below

  const panelEl = h('aside', { class: 'ed-panel', hidden: true, 'aria-label': 'Log editor' },
    h('div', { class: 'ed-panel-head' },
      f.title = h('h2', { class: 'modal-title' }, 'New log'),
      h('button', { type: 'button', class: 'log-modal-close', 'aria-label': 'Close', onclick: closeForm }, '×')
    ),
    f.form = h('form', { class: 'ed-form', novalidate: true, onsubmit: saveLog },
      h('label', { class: 'ed-field' }, 'Date and time',
        f.when = h('input', { type: 'datetime-local', onchange: () => {
          const ts = fromLocalInput(f.when.value);
          if (ts !== null) {
            draft.ts = ts;
            draft.tsFromPoint = false;
          }
        } })),
      h('label', { class: 'ed-field' }, 'Entry',
        f.text = h('textarea', { rows: '6' })),
      h('div', { class: 'ed-field' }, 'Position',
        h('div', { class: 'ed-latlon' },
          f.lat = h('input', { type: 'number', step: 'any', min: '-90', max: '90', placeholder: 'Latitude', 'aria-label': 'Latitude', onchange: latLonTyped }),
          f.lon = h('input', { type: 'number', step: 'any', min: '-180', max: '180', placeholder: 'Longitude', 'aria-label': 'Longitude', onchange: latLonTyped })
        ),
        h('span', { class: 'ed-hint' }, 'Click the map or a track point to move the log, or drag its marker.')
      ),
      h('label', { class: 'ed-check' },
        f.readings = h('input', { type: 'checkbox', onchange: () => { draft.includeReadings = f.readings.checked; } }),
        'Include boat readings'),
      f.readingsList = h('p', { class: 'ed-hint ed-readings' }),
      h('div', { class: 'ed-field' }, 'Photos',
        f.photos = h('div', { class: 'ed-photos' }),
        h('label', { class: 'ed-btn ed-file' }, 'Add photos',
          f.file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple: true, onchange: addPhotos }))
      ),
      f.error = h('p', { class: 'login-error', role: 'alert', hidden: true }),
      h('div', { class: 'ed-form-actions' },
        f.save = h('button', { type: 'submit', class: 'login-submit' }, 'Save'),
        h('button', { type: 'button', class: 'modal-cancel', onclick: closeForm }, 'Cancel')
      )
    )
  );
  document.body.appendChild(panelEl);

  function readingsFor(point) {
    return point && Array.isArray(point.env) ? point.env : [];
  }

  /** A new log. `at` is a picked spot; otherwise the boat's latest position. */
  function newLogDraft(at) {
    const last = latestPoint();
    return {
      uuid: null,
      ts: nowSec(),
      tsFromPoint: false,
      lat: at ? at.lat : last ? last.lat : null,
      lon: at ? at.lon : last ? last.lon : null,
      // Voyages are noon-log's grouping; the tracker doesn't make its own.
      voyage: null,
      text: '',
      // Conditions when the entry is written: the boat's latest readings.
      readings: readingsFor(last),
      includeReadings: true,
      photos: []
    };
  }

  /** A new log back-dated to a track fix: that fix's time and readings. */
  function newLogAtPoint(point) {
    return {
      ...newLogDraft({ lat: point.lat, lon: point.lon }),
      ts: point.ts,
      tsFromPoint: true,
      readings: readingsFor(point)
    };
  }

  function existingLogDraft(log) {
    return {
      uuid: log.uuid,
      ts: log.ts,
      tsFromPoint: false,
      lat: log.lat,
      lon: log.lon,
      // Not editable here; carried through so an edit keeps a boat log's voyage.
      voyage: log.voyage || null,
      text: log.text || '',
      readings: log.env || [],
      includeReadings: (log.env || []).length > 0,
      photos: (log.photos || []).map(name => ({ keep: name, url: `photos/${name}` }))
    };
  }

  function openLogForm(d) {
    stopAddingIfActive();
    closeForm();
    draft = d;

    f.title.textContent = d.uuid ? 'Edit log' : 'New log';
    f.when.value = toLocalInput(d.ts);
    f.text.value = d.text;
    f.error.hidden = true;
    f.save.disabled = false;
    syncReadings();
    renderPhotos();

    if (styleReady && d.lat !== null && d.lon !== null) {
      const dot = h('div', { class: 'ed-draft-marker' });
      draftMarker = new maplibregl.Marker({ element: dot, draggable: true })
        .setLngLat([d.lon, d.lat])
        .addTo(map);
      draftMarker.on('dragend', () => {
        const { lat, lng } = draftMarker.getLngLat();
        setPosition(lat, lng);
      });
    }
    syncPositionInputs();

    panelEl.hidden = false;
    setPicking(true);
    f.text.focus();
  }

  function closeForm() {
    if (!draft) return;
    for (const p of draft.photos) if (p.blobUrl) URL.revokeObjectURL(p.blobUrl);
    draft = null;
    if (draftMarker) {
      draftMarker.remove();
      draftMarker = null;
    }
    panelEl.hidden = true;
    setPicking(false);
  }

  function stopAddingIfActive() {
    if (adding) stopAdding();
  }

  function syncPositionInputs() {
    f.lat.value = draft.lat === null ? '' : draft.lat.toFixed(5);
    f.lon.value = draft.lon === null ? '' : draft.lon.toFixed(5);
  }

  function setPosition(lat, lon) {
    draft.lat = lat;
    draft.lon = lon;
    syncPositionInputs();
    if (draftMarker) {
      draftMarker.setLngLat([lon, lat]);
    } else if (styleReady) {
      draftMarker = new maplibregl.Marker({ element: h('div', { class: 'ed-draft-marker' }), draggable: true })
        .setLngLat([lon, lat])
        .addTo(map);
      draftMarker.on('dragend', () => {
        const ll = draftMarker.getLngLat();
        setPosition(ll.lat, ll.lng);
      });
    }
  }

  function latLonTyped() {
    const lat = Number.parseFloat(f.lat.value);
    const lon = Number.parseFloat(f.lon.value);
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      setPosition(lat, lon);
    }
  }

  function syncReadings() {
    const r = draft.readings;
    f.readings.disabled = r.length === 0;
    f.readings.checked = r.length > 0 && draft.includeReadings;
    f.readingsList.textContent = r.length === 0
      ? 'No readings available.'
      : r.filter(i => i && i.value !== null && i.value !== undefined)
        .map(i => `${i.label || ''} ${fmtValue(i.value)}${i.unit ? ` ${i.unit}` : ''}`.trim())
        .join(' · ');
  }

  /** A map click while the form is open moves the log. */
  function formMapClick(e) {
    const hit = map.queryRenderedFeatures(e.point, { layers: [LYR_POINTS] })[0];
    const point = hit ? drawnPoints[hit.properties.idx] : null;

    if (point) {
      setPosition(point.lat, point.lon);
      // A new log placed on a fix is back-dated to it: its time and readings.
      if (!draft.uuid) {
        draft.ts = point.ts;
        draft.tsFromPoint = true;
        draft.readings = readingsFor(point);
        f.when.value = toLocalInput(draft.ts);
        syncReadings();
      }
      return;
    }

    setPosition(e.lngLat.lat, e.lngLat.lng);
    // Anywhere else (ashore, a hike) is written now, in today's conditions —
    // but only undo a back-date that a point pick made, never a time the
    // editor typed.
    if (!draft.uuid && draft.tsFromPoint) {
      draft.ts = nowSec();
      draft.tsFromPoint = false;
      draft.readings = readingsFor(latestPoint());
      f.when.value = toLocalInput(draft.ts);
      syncReadings();
    }
  }

  // --- photos ---

  function renderPhotos() {
    f.photos.replaceChildren(...draft.photos.map((p, i) =>
      h('div', { class: 'ed-photo' },
        h('img', { src: p.url, alt: '' }),
        h('button', {
          type: 'button',
          class: 'ed-photo-remove',
          'aria-label': 'Remove photo',
          onclick: () => {
            const [gone] = draft.photos.splice(i, 1);
            if (gone.blobUrl) URL.revokeObjectURL(gone.blobUrl);
            renderPhotos();
          }
        }, '×')
      )
    ));
  }

  function newPhotoBytes() {
    return draft.photos.reduce((sum, p) => sum + (p.bytes || 0), 0);
  }

  async function resizePhoto(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.85, 0.7, 0.55]) {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= MAX_PHOTO_BYTES) return blob;
    }
    throw new Error('A photo is too large even after resizing.');
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function addPhotos() {
    const files = [...f.file.files];
    f.file.value = '';
    f.error.hidden = true;
    for (const file of files) {
      if (draft.photos.length >= MAX_PHOTOS) {
        showError(`A log can have at most ${MAX_PHOTOS} photos.`);
        break;
      }
      try {
        const blob = await resizePhoto(file);
        if (newPhotoBytes() + blob.size > MAX_NEW_PHOTO_BYTES) {
          showError('That is as many new photos as one save can carry. Save, then add more.');
          break;
        }
        const blobUrl = URL.createObjectURL(blob);
        draft.photos.push({
          mime: 'image/jpeg',
          data: await blobToBase64(blob),
          bytes: blob.size,
          url: blobUrl,
          blobUrl
        });
      } catch (err) {
        showError(err.message || 'Could not read that photo.');
      }
    }
    renderPhotos();
  }

  function showError(message) {
    f.error.textContent = message;
    f.error.hidden = false;
  }

  // --- save / delete ---

  async function saveLog(e) {
    e.preventDefault();
    f.error.hidden = true;

    const log = {
      ts: draft.ts,
      lat: draft.lat,
      lon: draft.lon,
      voyageName: draft.voyage,
      logText: f.text.value,
      env: draft.includeReadings ? draft.readings : []
    };
    if (draft.uuid) log.uuid = draft.uuid;
    const photos = draft.photos.map(p => (p.keep ? { keep: p.keep } : { mime: p.mime, data: p.data }));

    f.save.disabled = true;
    try {
      await post('api/edit/log', { log, photos });
    } catch (err) {
      showError(err.message);
      f.save.disabled = false;
      return;
    }
    closeForm();
    refresh();
  }

  async function deleteLog(log) {
    const n = (log.photos || []).length;
    if (!confirm(`Delete this log${n ? ` and its ${n} photo${n === 1 ? '' : 's'}` : ''}? This can't be undone.`)) return;
    try {
      await post('api/edit/log/delete', { uuid: log.uuid });
    } catch (err) {
      alert(err.message);
      return;
    }
    closeLogModal();
    refresh();
  }

  // ============================================================
  // Entry points
  // ============================================================

  // "+ Log": a new entry at the boat's latest position, now.
  document.body.appendChild(h('button', {
    type: 'button',
    class: 'repo-tab ed-add-tab',
    onclick: () => openLogForm(newLogDraft())
  }, icon('M8 3v10M3 8h10'), 'Add Log Entry'));

  // MapLibre closes an open popup on 'preclick', before 'click' fires. Note it
  // here so the click that only dismisses a popup doesn't offer a new log.
  let popupWasOpen = false;
  map.on('preclick', () => {
    popupWasOpen = Boolean(document.querySelector('.maplibregl-popup'));
  });

  map.on('click', (e) => {
    if (!styleReady) return;
    if (adding) {
      adding.coords.push([e.lngLat.lng, e.lngLat.lat]);
      drawAdding();
      return;
    }
    if (draft) {
      formMapClick(e);
      return;
    }
    if (popupWasOpen) return;
    // A point or log under the cursor is app.js's to open.
    if (map.queryRenderedFeatures(e.point, { layers: [LYR_POINTS, LYR_LOGS] }).length > 0) return;

    const btn = h('button', { type: 'button', class: 'ed-btn' }, 'New log here');
    const popup = new maplibregl.Popup({ closeButton: true, maxWidth: 'none' })
      .setLngLat(e.lngLat)
      .setDOMContent(h('div', { class: 'ed-popup' }, btn))
      .addTo(map);
    btn.addEventListener('click', () => {
      popup.remove();
      openLogForm(newLogDraft({ lat: e.lngLat.lat, lon: e.lngLat.lng }));
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && adding) stopAdding();
  });

  // ============================================================
  // Hooks app.js calls
  // ============================================================

  editor = {
    picking: false,

    /** Extra buttons in a track point's popup. */
    pointPopup(content, point, popup) {
      const action = (label, fn, extra = '') => h('button', {
        type: 'button',
        class: `ed-btn ${extra}`,
        onclick: () => {
          popup.remove();
          fn();
        }
      }, label);
      content.appendChild(h('div', { class: 'ed-actions' },
        action('New log here', () => openLogForm(newLogAtPoint(point))),
        action('Add points after', () => startAddPoints(point)),
        action('Delete point', () => deletePoint(point), 'ed-danger')
      ));
    },

    /** Edit / Delete under a log in the log modal. */
    logModal(body, log) {
      body.appendChild(h('div', { class: 'ed-actions' },
        h('button', { type: 'button', class: 'ed-btn', onclick: () => {
          closeLogModal();
          openLogForm(existingLogDraft(log));
        } }, 'Edit'),
        h('button', { type: 'button', class: 'ed-btn ed-danger', onclick: () => deleteLog(log) }, 'Delete log')
      ));
    },

    afterRender() {
      const show = isNarrowed() && currentPoints.length > 0;
      rangeDeleteBtn.hidden = !show;
      if (show) {
        const n = currentPoints.length;
        rangeDeleteBtn.textContent = `Delete ${n} point${n === 1 ? '' : 's'} in range`;
      }
    }
  };

  // The track may already be on screen by the time this loads.
  editor.afterRender();
})();
