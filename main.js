/**
 * main.js — Anki TTS Web app controller
 */

import { parseAPKG, parseCSV, buildAPKG, cleanForTTS, hasAudio, stripHtmlForDisplay } from './apkg.js';

// ─── Runtime detection ────────────────────────────────────────────────────────

function detectRuntime() {
  if (typeof navigator !== 'undefined' && navigator.gpu) {
    return { device: 'webgpu', dtype: 'fp32', label: 'Running on WebGPU (fp32)' };
  }
  return { device: 'wasm', dtype: 'q8', label: 'Running on WASM q8' };
}

// ─── App state ────────────────────────────────────────────────────────────────

const state = {
  // Data
  allNotes:      [],
  filteredNotes: [],
  existingMedia: {},
  originalZip:   null,
  isAPKG:        false,

  // Runtime
  runtime:  { device: 'wasm', dtype: 'q8', label: 'Running on WASM q8' },
  voice:    'af_heart',
  mode:     'smart',   // 'smart' | 'overwrite' | 'missing'
  searchIn: 'both',    // 'both' | 'question' | 'answer'
  searchQ:  '',
  tag:      'All',

  // Processing
  worker:      null,
  workerReady: false,
  generating:  false,
};

// ─── DOM refs ─────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const els = {
  dropzone:     $('dropzone'),
  fileInput:    $('fileInput'),
  runtimeBadge: $('runtimeBadge'),
  runtimeMenu:  $('runtimeMenu'),
  searchBox:    $('searchBox'),
  searchIn:     $('searchIn'),
  tagFilter:    $('tagFilter'),
  voiceSelect:  $('voiceSelect'),
  modeRadios:   document.querySelectorAll('input[name="mode"]'),
  previewBody:  $('previewBody'),
  previewCount: $('previewCount'),
  generateBtn:  $('generateBtn'),
  progressWrap: $('progressWrap'),
  progressBar:  $('progressBar'),
  progressText: $('progressText'),
  loadBar:      $('loadBar'),
  loadText:     $('loadText'),
  loadWrap:     $('loadWrap'),
  downloadBtn:  $('downloadBtn'),
  statusMsg:    $('statusMsg'),
  etaText:      $('etaText'),
};

// ─── Runtime badge + menu ─────────────────────────────────────────────────────

const RUNTIME_OPTIONS = [
  { device: 'webgpu', dtype: 'fp32', label: 'Running on WebGPU (fp32)', menuLabel: 'WebGPU (fp32) — fastest' },
  { device: 'wasm', dtype: 'q8', label: 'Running on WASM q8', menuLabel: 'WASM q8 — default' },
  { device: 'wasm', dtype: 'q4', label: 'Running on WASM q4', menuLabel: 'WASM q4 — low memory' },
];

function buildRuntimeMenu() {
  const menu = els.runtimeMenu;
  menu.innerHTML = '';
  for (const opt of RUNTIME_OPTIONS) {
    const btn = document.createElement('button');
    btn.textContent = opt.menuLabel;
    btn.dataset.device = opt.device;
    btn.dataset.dtype  = opt.dtype;
    btn.addEventListener('click', () => {
      applyRuntime(opt);
    });
    menu.appendChild(btn);
  }
}

function applyRuntime(opt) {
  state.runtime = { device: opt.device, dtype: opt.dtype, label: opt.label };
  updateBadge();
  els.runtimeMenu.classList.add('hidden');
  els.runtimeBadge.setAttribute('aria-expanded', 'false');
  // Reset worker so it re-inits with the selected runtime on next generate.
  resetWorker();
}

function updateBadge() {
  els.runtimeBadge.textContent = `⚙ ${state.runtime.label}`;
  els.runtimeBadge.setAttribute('aria-expanded', String(!els.runtimeMenu.classList.contains('hidden')));
}

els.runtimeBadge.addEventListener('click', (e) => {
  e.stopPropagation();
  const isHidden = els.runtimeMenu.classList.toggle('hidden');
  els.runtimeBadge.setAttribute('aria-expanded', String(!isHidden));
});
document.addEventListener('click', () => {
  els.runtimeMenu.classList.add('hidden');
  els.runtimeBadge.setAttribute('aria-expanded', 'false');
});

// ─── File upload ──────────────────────────────────────────────────────────────

els.dropzone.addEventListener('click', () => els.fileInput.click());

els.dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.dropzone.classList.add('drag-over');
});
els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('drag-over'));
els.dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.dropzone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});

els.fileInput.addEventListener('change', () => {
  if (els.fileInput.files[0]) handleFile(els.fileInput.files[0]);
});

async function handleFile(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  setStatus('Parsing file…');
  resetDownload();

  try {
    let parsed;
    if (ext === 'csv') {
      const text = await file.text();
      parsed = parseCSV(text);
    } else if (ext === 'apkg' || ext === 'zip') {
      const buf = await file.arrayBuffer();
      parsed = await parseAPKG(buf);
    } else {
      setStatus('Unsupported file type. Use .csv or .apkg');
      return;
    }

    state.allNotes      = parsed.notes;
    state.existingMedia = parsed.existingMedia;
    state.originalZip   = parsed.originalZip ?? null;
    state.isAPKG        = parsed.isAPKG;
    state.tag           = 'All';
    state.searchQ       = '';

    els.searchBox.value = '';
    populateTagFilter();
    applyFilters();

    const audioCount = parsed.notes.filter((n) => hasAudio(n.question) || hasAudio(n.answer)).length;
    setStatus(
      `Loaded ${parsed.notes.length} notes` +
      (audioCount ? ` · ${audioCount} already have audio` : '')
    );
    updateETA();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
    console.error(err);
  }
}

// ─── Tag filter ───────────────────────────────────────────────────────────────

function populateTagFilter() {
  const tags = new Set();
  for (const note of state.allNotes) {
    if (note.tags) {
      for (const t of note.tags.split(/\s+/)) {
        if (t) tags.add(t);
      }
    }
  }

  els.tagFilter.innerHTML = '<option value="All">All tags</option>';
  for (const tag of [...tags].sort()) {
    const opt = document.createElement('option');
    opt.value = tag;
    opt.textContent = tag;
    els.tagFilter.appendChild(opt);
  }
}

// ─── Filters ──────────────────────────────────────────────────────────────────

function applyFilters() {
  let notes = state.allNotes;

  if (state.tag && state.tag !== 'All') {
    notes = notes.filter((n) => n.tags && n.tags.split(/\s+/).includes(state.tag));
  }

  if (state.searchQ) {
    const q = state.searchQ.toLowerCase();
    notes = notes.filter((n) => {
      const inQ = n.question.toLowerCase().includes(q);
      const inA = n.answer.toLowerCase().includes(q);
      if (state.searchIn === 'question') return inQ;
      if (state.searchIn === 'answer')   return inA;
      return inQ || inA;
    });
  }

  state.filteredNotes = notes;
  renderPreview();
  updateETA();
}

els.searchBox.addEventListener('input', (e) => { state.searchQ = e.target.value; applyFilters(); });
els.searchIn.addEventListener('change', (e) => { state.searchIn = e.target.value; applyFilters(); });
els.tagFilter.addEventListener('change', (e) => { state.tag = e.target.value; applyFilters(); });
els.voiceSelect.addEventListener('change', (e) => { state.voice = e.target.value; });
els.modeRadios.forEach((r) => r.addEventListener('change', (e) => { state.mode = e.target.value; updateETA(); }));

// ─── Preview table ────────────────────────────────────────────────────────────

const PREVIEW_LIMIT = 100;

function renderPreview() {
  const slice = state.filteredNotes.slice(0, PREVIEW_LIMIT);
  els.previewCount.textContent =
    `${state.filteredNotes.length} cards` +
    (state.filteredNotes.length > PREVIEW_LIMIT ? ` (showing first ${PREVIEW_LIMIT})` : '');

  if (slice.length === 0) {
    els.previewBody.innerHTML = '<tr><td colspan="4" class="empty-row">No cards match the current filter.</td></tr>';
    return;
  }

  els.previewBody.innerHTML = slice.map((n, i) => {
    const hasQ = hasAudio(n.question);
    const hasA = hasAudio(n.answer);
    const badge = (has) => has ? '<span class="audio-badge">♪</span>' : '';
    return `<tr>
      <td class="col-num">${i + 1}</td>
      <td>${badge(hasQ)}${escHtml(stripHtmlForDisplay(n.question))}</td>
      <td>${badge(hasA)}${escHtml(stripHtmlForDisplay(n.answer))}</td>
      <td class="col-tags">${escHtml(n.tags || '')}</td>
    </tr>`;
  }).join('');
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ─── ETA estimate ─────────────────────────────────────────────────────────────

function updateETA() {
  const total = state.filteredNotes.length;
  if (total === 0) { els.etaText.textContent = ''; return; }

  let toProcess = total;
  if (state.mode === 'smart' || state.mode === 'missing') {
    toProcess = state.filteredNotes.filter(
      (n) => !hasAudio(n.question) || !hasAudio(n.answer)
    ).length;
  }

  // Rough estimate: ~1.5 s per audio clip, 2 clips per card
  const secs = toProcess * 2 * 1.5;
  const mins = Math.floor(secs / 60);
  const rem  = Math.round(secs % 60);
  els.etaText.textContent = toProcess === 0
    ? 'All cards already have audio'
    : `~${mins}m ${rem}s for ${toProcess * 2} clips (${total} cards)`;
}

// ─── Worker lifecycle ─────────────────────────────────────────────────────────

function resetWorker() {
  if (state.worker) { state.worker.terminate(); state.worker = null; }
  state.workerReady = false;
}

async function ensureWorker() {
  if (state.workerReady) return;

  resetWorker();

  const worker = new Worker(new URL('./tts-worker.js', import.meta.url), { type: 'module' });
  state.worker = worker;

  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      const { type, ...data } = e.data;

      if (type === 'load_progress') {
        const pct = data.total ? Math.round((data.loaded / data.total) * 100) : 0;
        els.loadBar.style.width = `${pct}%`;
        els.loadText.textContent = data.file
          ? `Loading model… ${pct}% (${data.file.split('/').pop()})`
          : `Loading model… ${pct}%`;
        return;
      }

      if (type === 'ready') {
        state.workerReady = true;
        els.loadWrap.classList.add('hidden');
        resolve();
        return;
      }

      if (type === 'init_error') {
        els.loadWrap.classList.add('hidden');
        reject(new Error(data.message));
      }
    };

    // Show load UI
    els.loadWrap.classList.remove('hidden');
    els.loadBar.style.width = '0%';
    els.loadText.textContent = 'Loading model…';

    worker.postMessage({
      type:   'init',
      device: state.runtime.device,
      dtype:  state.runtime.dtype,
      voice:  state.voice,
    });
  });
}

// ─── Generate ─────────────────────────────────────────────────────────────────

els.generateBtn.addEventListener('click', generate);

async function generate() {
  if (state.generating) return;
  if (state.filteredNotes.length === 0) { setStatus('No cards to process.'); return; }

  state.generating = true;
  els.generateBtn.disabled = true;
  resetDownload();

  try {
    await ensureWorker();
  } catch (err) {
    setStatus(`Model load failed: ${err.message}`);
    state.generating = false;
    els.generateBtn.disabled = false;
    return;
  }

  const notes     = state.filteredNotes;
  const overwrite = state.mode === 'overwrite';
  const newMedia  = {}; // filename → ArrayBuffer (WAV bytes)

  // Clone notes so we don't mutate state.allNotes until done
  const workNotes = notes.map((n) => ({ ...n, _newFlds: undefined }));

  els.progressWrap.classList.remove('hidden');

  let completed  = 0;
  const total    = workNotes.length;
  const startTs  = Date.now();

  function updateProgress() {
    const pct = Math.round((completed / total) * 100);
    els.progressBar.style.width = `${pct}%`;
    const elapsed = (Date.now() - startTs) / 1000;
    const rate    = completed / elapsed || 0;
    const rem     = rate > 0 ? Math.round((total - completed) / rate) : '?';
    els.progressText.textContent = `${completed} / ${total} cards · ${rem}s remaining`;
  }

  // Process cards sequentially (keeps memory bounded; worker is async anyway)
  for (let i = 0; i < workNotes.length; i++) {
    const note = workNotes[i];

    const qText = cleanForTTS(note.question);
    const aText = cleanForTTS(note.answer);

    const skipQ = !overwrite && hasAudio(note.question);
    const skipA = !overwrite && hasAudio(note.answer);

    let qWav = null;
    let aWav = null;

    if (!skipQ && qText) {
      qWav = await workerGenerate(`q_${i}`, qText);
    }
    if (!skipA && aText) {
      aWav = await workerGenerate(`a_${i}`, aText);
    }

    // Build updated flds
    let qField = note.question;
    let aField = note.answer;

    if (qWav) {
      const fname = `tts_q_${i}.wav`;
      newMedia[fname] = qWav.buffer;
      qField = qField.replace(/\[sound:[^\]]+\]/g, '').trimEnd() + `[sound:${fname}]`;
    }
    if (aWav) {
      const fname = `tts_a_${i}.wav`;
      newMedia[fname] = aWav.buffer;
      aField = aField.replace(/\[sound:[^\]]+\]/g, '').trimEnd() + `[sound:${fname}]`;
    }

    if (qWav || aWav) {
      note._newFlds = `${qField}\x1f${aField}`;
    }

    completed++;
    updateProgress();
  }

  // Build APKG
  setStatus('Packaging deck…');
  try {
    const apkgBuf = await buildAPKG({
      notes:        workNotes,
      newMediaFiles: newMedia,
      existingMedia: state.existingMedia,
      originalZip:  state.originalZip,
      isAPKG:       state.isAPKG,
    });

    const blob = new Blob([apkgBuf], { type: 'application/octet-stream' });
    const url  = URL.createObjectURL(blob);
    els.downloadBtn.href     = url;
    els.downloadBtn.download = 'deck-with-audio.apkg';
    els.downloadBtn.classList.remove('hidden');

    const audioCount = Object.keys(newMedia).length;
    setStatus(`✓ Done — ${audioCount} audio files generated.`);
  } catch (err) {
    setStatus(`Package error: ${err.message}`);
    console.error(err);
  }

  state.generating = false;
  els.generateBtn.disabled = false;
}

function workerGenerate(id, text) {
  return new Promise((resolve) => {
    const handler = (e) => {
      const { type, id: rid, wav } = e.data;
      if ((type === 'audio' || type === 'audio_error' || type === 'audio_skip') && rid === id) {
        state.worker.removeEventListener('message', handler);
        resolve(type === 'audio' ? wav : null);
      }
    };
    state.worker.addEventListener('message', handler);
    state.worker.postMessage({ type: 'generate', id, text, voice: state.voice });
  });
}

// ─── Misc helpers ─────────────────────────────────────────────────────────────

function setStatus(msg) { els.statusMsg.textContent = msg; }
function resetDownload() { els.downloadBtn.classList.add('hidden'); }

// ─── Init ─────────────────────────────────────────────────────────────────────

async function init() {
  buildRuntimeMenu();
  state.runtime = detectRuntime();
  updateBadge();
}

init();
