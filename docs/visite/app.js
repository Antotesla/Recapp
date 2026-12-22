import * as db from './db.js';
import { uploadFile, deleteFile, listModels, transcribeSegment, makeRecap, segmentsFor, fmtSec } from './gemini.js';

// ---------- Impostazioni ----------

const DEFAULTS = {
  key: '',
  model: 'gemini-flash-latest',
  context: '',
};
const SETTINGS_KEY = 'visite.settings';

function loadSettings() {
  let s = { ...DEFAULTS };
  try { s = { ...s, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch { /* default */ }
  if (!s.key) {
    // Stesso sito di Recapp: se la chiave Gemini c'è già, la riusa.
    try { s.key = JSON.parse(localStorage.getItem('recapp.settings') || '{}').geminiKey || ''; } catch { /* niente */ }
  }
  return s;
}
let settings = loadSettings();
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { toast('Impossibile salvare le impostazioni su questo browser.'); }
}

// ---------- Utilità ----------

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fmtDay = day => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
};
const fmtDur = sec => {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

let toastTimer;
function toast(msg, ms = 4000) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function mimeOf(f) {
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  const t = (f.type || '').toLowerCase().split(';')[0];
  if (t.startsWith('video/')) return t;
  if (['m4a', 'mp4', 'm4b'].includes(ext) || /m4a|mp4/.test(t)) return 'audio/mp4';
  if (ext === 'mp3' || t === 'audio/mpeg' || t === 'audio/mp3') return 'audio/mp3';
  if (['ogg', 'opus', 'oga'].includes(ext) || /ogg|opus/.test(t)) return 'audio/ogg';
  if (ext === 'wav' || /wav/.test(t)) return 'audio/wav';
  if (ext === 'aac') return 'audio/aac';
  if (ext === 'flac') return 'audio/flac';
  if (['aif', 'aiff'].includes(ext)) return 'audio/aiff';
  if (ext === 'webm') return 'audio/webm';
  return t.startsWith('audio/') ? t : 'audio/mp4';
}

function mediaDuration(blob) {
  return new Promise(res => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    let settled = false;
    const done = d => { if (settled) return; settled = true; URL.revokeObjectURL(url); res(Number.isFinite(d) && d > 0 ? d : null); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => {
      if (a.duration === Infinity) { // alcuni formati non dichiarano la durata: la si ricava spostandosi alla fine
        a.ontimeupdate = () => { a.ontimeupdate = null; done(a.duration); };
        a.currentTime = 1e9;
      } else done(a.duration);
    };
    a.onerror = () => done(null);
    setTimeout(() => done(null), 15000);
    a.src = url;
  });
}

// ---------- Stato ----------

let running = false;
let wakeLock = null;
const ui = { transcriptOpen: false, search: '' };

const currentId = () => new URLSearchParams(location.hash.slice(1)).get('v');
const go = id => { location.hash = id ? `v=${id}` : ''; };

// ---------- Elaborazione ----------

async function saveVisit(v) { await db.put('visits', v); }

async function setStage(v, stage) {
  v.stage = stage;
  await saveVisit(v);
  render();
}

function transcriptText(v) {
  return v.recs.map((r, i) => r.transcript.map(x => `[R${i + 1} ${fmtSec(x.sec)}] ${x.parlante}: ${x.testo}`).join('\n')).join('\n\n');
}

async function processVisit(v) {
  const n = v.recs.length;
  for (let i = 0; i < n; i++) {
    const r = v.recs[i];
    const label = n > 1 ? `registrazione ${i + 1} di ${n}` : 'registrazione';
    if (!r.segs) {
      r.segs = segmentsFor(r.duration).map((s, j, a) => ({ ...s, last: j === a.length - 1, done: false }));
      r.transcript = [];
    }
    if (r.segs.every(s => s.done)) continue;

    if (!r.file || Date.now() - r.file.uploadedAt > 40 * 3600e3) {
      await setStage(v, `Carico la ${label} su Gemini (${(r.size / 1048576).toFixed(1)} MB)…`);
      const { blob } = await db.get('audio', r.id);
      r.file = await uploadFile(settings.key, blob, r.mime, r.name);
      await saveVisit(v);
    }
    for (let j = 0; j < r.segs.length; j++) {
      const seg = r.segs[j];
      if (seg.done) continue;
      const where = seg.to == null ? '' : ` · ${fmtSec(seg.from)}–${fmtSec(seg.to)}`;
      await setStage(v, `Trascrivo la ${label}${where} (blocco ${j + 1} di ${r.segs.length})…`);
      const parts = await transcribeSegment(settings, r.file, seg, v);
      // Evita doppioni ai bordi tra un blocco e l'altro.
      const tail = r.transcript.slice(-3);
      const lastSec = tail.at(-1)?.sec ?? -1;
      r.transcript.push(...parts.filter(p => p.sec >= lastSec && !tail.some(x => x.testo === p.testo && Math.abs(x.sec - p.sec) <= 20)));
      seg.done = true;
      await saveVisit(v);
    }
    await deleteFile(settings.key, r.file.name);
    r.file = null;
    await saveVisit(v);
  }

  await setStage(v, 'Preparo il recap della visita…');
  const recap = await makeRecap(settings, v, transcriptText(v));
  // Mantiene le spunte delle attività già fatte se ricompaiono uguali.
  const oldTasks = v.recap?.da_fare || [];
  const done = {};
  recap.da_fare.forEach((t, i) => {
    const j = oldTasks.findIndex(o => o.cosa.trim().toLowerCase() === t.cosa.trim().toLowerCase());
    if (j >= 0 && v.done?.[j]) done[i] = true;
  });
  Object.assign(v, { recap, recapAt: Date.now(), done, status: 'done', stage: '', error: null });
  if (!v.titleUser) v.title = recap.titolo;
  await saveVisit(v);
}

async function runQueue() {
  if (running) return;
  if (!settings.key) { render(); return; }
  running = true;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* non disponibile */ }
  try {
    for (;;) {
      const v = (await db.all('visits')).filter(x => x.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!v) break;
      v.status = 'processing';
      v.error = null;
      await saveVisit(v);
      try {
        await processVisit(v);
        toast('Recap pronto ✓');
      } catch (e) {
        Object.assign(v, { status: 'error', error: e.message, stage: '' });
        await saveVisit(v);
        if (e.rateLimited) break;
      }
      render();
    }
  } finally {
    running = false;
    try { await wakeLock?.release(); } catch { /* già rilasciato */ }
    wakeLock = null;
    render();
  }
}

// ---------- Creazione visite ----------

async function addRecordings(v, files) {
  for (const f of files) {
    const id = crypto.randomUUID();
    const mime = mimeOf(f);
    const blob = new Blob([await f.arrayBuffer()], { type: mime });
    await db.put('audio', { id, blob });
    v.recs.push({ id, name: f.name || 'registrazione', mime, size: blob.size, duration: await mediaDuration(blob), file: null, segs: null, transcript: [] });
  }
}

async function createVisit({ day, title, note, files }) {
  const v = {
    id: crypto.randomUUID(),
    day,
    title: title || 'Visita',
    titleUser: Boolean(title),
    note,
    createdAt: Date.now(),
    recs: [],
    status: 'queued',
    stage: 'In attesa…',
    notes: '',
    done: {},
  };
  await addRecordings(v, files);
  await saveVisit(v);
  return v;
}

// ---------- Rendering ----------

function rifChips(v, rif) {
  if (!rif?.length) return '';
  const multi = v.recs.length > 1;
  return rif.map(r => {
    const m = String(r).match(/R?(\d+)\s+(\d{1,2}(?::\d{2}){1,2})/);
    if (!m) return '';
    const label = multi ? `R${m[1]} ${m[2]}` : m[2];
    return `<button class="rif" data-act="play" data-rec="${+m[1] - 1}" data-t="${esc(m[2])}" title="Ascolta da qui">▶ ${esc(label)}</button>`;
  }).join('');
}

function section(title, items, render, cls = '') {
  if (!items?.length) return '';
  return `<section class="card rsec ${cls}"><h2>${esc(title)}</h2>${render(items)}</section>`;
}

const ul = (v, items, fn) => `<ul class="rlist">${items.map(x => `<li>${fn(x)} ${rifChips(v, x.rif)}</li>`).join('')}</ul>`;

function recapHTML(v) {
  const r = v.recap;
  const kv = (k, val) => (val ? `<div class="kv"><span>${esc(k)}</span>${esc(val)}</div>` : '');
  return `
    ${r.sintesi ? `<section class="card rsec"><h2>In breve</h2><p class="sintesi">${esc(r.sintesi)}</p></section>` : ''}
    ${section('Punti chiave', r.punti_chiave, xs => ul(v, xs, x => esc(x.testo)), 'key')}
    ${section('Da chiarire con la dottoressa', r.da_chiarire, xs => ul(v, xs, x => esc(x.testo)), 'warn')}
    ${section('Terapie', r.terapie, xs => xs.map(t => `
      <div class="therapy">
        <div class="therapy-name">${esc(t.farmaco)}${t.per_chi ? ` <span class="who">${esc(t.per_chi)}</span>` : ''}</div>
        ${kv('Dose', t.dose)}${kv('Come e quando', t.come_quando)}${kv('Periodo', t.periodo)}${kv('Note', t.note)}
        <div>${rifChips(v, t.rif)}</div>
      </div>`).join(''))}
    ${section('Calendario', r.calendario, xs => `<ul class="rlist timeline">${xs.map(x => `<li><b>${esc(x.quando)}</b> — ${esc(x.cosa)} ${rifChips(v, x.rif)}</li>`).join('')}</ul>`)}
    ${section('Da fare', r.da_fare, xs => `<ul class="tasks">${xs.map((t, i) => `
      <li class="${v.done?.[i] ? 'done' : ''}">
        <input type="checkbox" data-act="task" data-i="${i}" ${v.done?.[i] ? 'checked' : ''} aria-label="Fatto">
        <div><div class="task-text">${esc(t.cosa)}</div>
        <div class="task-meta">${t.chi ? `<span>👤 ${esc(t.chi)}</span>` : ''}${t.entro ? `<span class="due">⏰ ${esc(t.entro)}</span>` : ''}${rifChips(v, t.rif)}</div></div>
      </li>`).join('')}</ul>`)}
    ${section('Situazione ed esiti', r.situazione, xs => ul(v, xs, x => esc(x.testo)))}
    ${section('Domande e risposte', r.domande_risposte, xs => xs.map(q => `
      <div class="qa"><div class="q">${esc(q.domanda)}</div><div class="a">${esc(q.risposta)} ${rifChips(v, q.rif)}</div></div>`).join(''))}
    ${section('Costi e pratiche', r.costi_pratiche, xs => ul(v, xs, x => esc(x.testo)))}
    ${section('Glossario', r.glossario, xs => `<dl class="gloss">${xs.map(g => `<dt>${esc(g.termine)}</dt><dd>${esc(g.spiegazione)}</dd>`).join('')}</dl>
      <p class="meta">Spiegazioni generali, non riferite al vostro caso.</p>`)}
  `;
}

function transcriptHTML(v) {
  const q = ui.search.trim().toLowerCase();
  const hl = t => {
    const e = esc(t);
    if (!q) return e;
    return e.replace(new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `<mark>${m}</mark>`);
  };
  const multi = v.recs.length > 1;
  let count = 0;
  const body = v.recs.map((r, i) => {
    const rows = r.transcript.filter(x => !q || `${x.parlante} ${x.testo}`.toLowerCase().includes(q));
    count += rows.length;
    if (!rows.length) return '';
    return `${multi ? `<h3 class="rec-title">Registrazione ${i + 1}</h3>` : ''}${rows.map(x => `
      <p class="tline"><button class="rif" data-act="play" data-rec="${i}" data-t="${fmtSec(x.sec)}">${fmtSec(x.sec)}</button>
      <b class="spk spk-${esc(x.parlante.toLowerCase().replace(/[^a-z]/g, '').slice(0, 12))}">${esc(x.parlante)}</b> ${hl(x.testo)}</p>`).join('')}`;
  }).join('');
  return count ? body : `<p class="meta">${q ? 'Nessun risultato.' : 'Trascrizione non ancora disponibile.'}</p>`;
}

function statusHTML(v) {
  if (v.status === 'processing' || (v.status === 'queued' && running)) {
    return `<div class="card progress"><span class="spinner"></span> ${esc(v.stage || 'In elaborazione…')}
      <p class="meta">Tieni l'app aperta e lo schermo acceso finché non finisce. Il lavoro fatto resta salvato: se si interrompe, riprende da dove era arrivata.</p></div>`;
  }
  if (v.status === 'queued') {
    return `<div class="card progress">${settings.key ? 'In coda…' : 'Inserisci la chiave Gemini nelle impostazioni ⚙︎ per iniziare.'}</div>`;
  }
  if (v.status === 'error') {
    return `<div class="card progress error"><b>Elaborazione interrotta.</b> ${esc(v.error)}
      <div class="row"><button class="btn primary" data-act="resume">Riprendi</button></div></div>`;
  }
  return '';
}

async function renderList() {
  const visits = (await db.all('visits')).sort((a, b) => b.day.localeCompare(a.day) || b.createdAt - a.createdAt);
  $('#view').innerHTML = `
    ${!settings.key ? `<section class="card"><h2>Benvenuto</h2>
      <p>Per iniziare apri le <a href="#" data-act="settings">impostazioni ⚙︎</a>: inserisci la chiave Gemini (la stessa di Recapp) e scrivi chi partecipa alle visite.</p></section>` : ''}
    <button class="btn primary big" data-act="new">＋ Nuova visita</button>
    <div class="visits">${visits.map(v => `
      <a class="card visit" href="#v=${v.id}">
        <div class="meta">${esc(fmtDay(v.day))} · ${v.recs.length} ${v.recs.length === 1 ? 'registrazione' : 'registrazioni'}${v.recs.some(r => r.duration) ? ' · ' + fmtDur(v.recs.reduce((s, r) => s + (r.duration || 0), 0)) : ''}</div>
        <div class="visit-title">${esc(v.title)}</div>
        <div class="meta">${v.status === 'done' ? (v.recap?.punti_chiave?.[0]?.testo ? esc(v.recap.punti_chiave[0].testo) : 'Recap pronto') : v.status === 'error' ? '⚠︎ Interrotta: apri per riprendere' : '⏳ In elaborazione'}</div>
      </a>`).join('') || '<p class="empty">Nessuna visita ancora. Registra la prossima visita (con il permesso della dottoressa) e caricala qui.</p>'}
    </div>`;
}

async function renderDetail(id) {
  const v = await db.get('visits', id);
  if (!v) { go(null); return; }
  const tot = v.recs.reduce((s, r) => s + (r.duration || 0), 0);
  $('#view').innerHTML = `
    <div class="detail-head">
      <a href="#" class="back" data-act="home">‹ Visite</a>
      <h2 class="visit-h">${esc(v.title)}</h2>
      <div class="meta">${esc(fmtDay(v.day))} · ${v.recs.length} ${v.recs.length === 1 ? 'registrazione' : 'registrazioni'}${tot ? ' · ' + fmtDur(tot) : ''}${v.recapAt ? ' · recap delle ' + new Date(v.recapAt).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }) : ''}</div>
    </div>
    ${statusHTML(v)}
    ${v.recap ? recapHTML(v) : ''}
    ${v.recap ? `<section class="card rsec"><h2>Le vostre note</h2>
      <textarea id="notes" rows="4" placeholder="Appunti, domande per la prossima visita…">${esc(v.notes)}</textarea></section>` : ''}
    ${v.recs.some(r => r.transcript?.length) ? `<details class="card transcript" ${ui.transcriptOpen ? 'open' : ''}>
      <summary><h2>Trascrizione completa</h2></summary>
      <input id="tsearch" type="search" placeholder="Cerca nella trascrizione…" value="${esc(ui.search)}">
      <div id="tbody">${transcriptHTML(v)}</div>
    </details>` : ''}
    <div class="actions noprint">
      ${v.recap ? '<button class="btn" data-act="copy">Copia recap</button><button class="btn" data-act="print">Stampa / PDF</button>' : ''}
      <label class="btn" for="add-input">＋ Registrazione</label>
      <input id="add-input" type="file" accept="audio/*,video/*,.m4a,.mp3,.wav,.aac,.ogg,.opus,.flac" multiple hidden>
      ${v.status === 'done' ? '<button class="btn" data-act="redo-recap">Rifai il recap</button><button class="btn" data-act="redo-all">Rifai tutto</button>' : ''}
      <button class="btn danger" data-act="delete">Elimina visita</button>
    </div>
    <p class="meta noprint disclaimer">Il recap è generato automaticamente e può contenere errori: per dosi, date e indicazioni importanti verifica sempre ascoltando il punto indicato (▶) o chiedendo alla dottoressa.</p>`;
  $('#tsearch')?.addEventListener('input', e => { ui.search = e.target.value; $('#tbody').innerHTML = transcriptHTML(v); });
  $('#view .transcript')?.addEventListener('toggle', e => { ui.transcriptOpen = e.target.open; });
  let notesTimer;
  $('#notes')?.addEventListener('input', e => {
    clearTimeout(notesTimer);
    notesTimer = setTimeout(async () => { const cur = await db.get('visits', id); cur.notes = e.target.value; await saveVisit(cur); }, 400);
  });
  $('#add-input').addEventListener('change', async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    const cur = await db.get('visits', id);
    toast('Aggiungo la registrazione…');
    await addRecordings(cur, files);
    Object.assign(cur, { status: 'queued', stage: 'In attesa…', error: null });
    await saveVisit(cur);
    render();
    runQueue();
  });
}

let rendering = null, again = false;
function render() {
  if (rendering) { again = true; return rendering; }
  rendering = (async () => {
    try {
      do {
        again = false;
        // Non ridisegnare mentre si scrive nelle note.
        if (document.activeElement?.id === 'notes' || document.activeElement?.id === 'tsearch') continue;
        const id = currentId();
        if (id) await renderDetail(id); else await renderList();
      } while (again);
    } finally { rendering = null; }
  })();
  return rendering;
}

// ---------- Lettore audio ----------

let playerUrl = null, playerRec = null;
async function play(visitId, recIndex, t) {
  const v = await db.get('visits', visitId);
  const r = v?.recs[recIndex];
  if (!r) return;
  const audio = $('#player audio');
  const key = `${visitId}:${r.id}`;
  if (playerRec !== key) {
    const rec = await db.get('audio', r.id);
    if (!rec) { toast('Audio non disponibile.'); return; }
    if (playerUrl) URL.revokeObjectURL(playerUrl);
    playerUrl = URL.createObjectURL(rec.blob);
    playerRec = key;
    audio.src = playerUrl;
    $('#player-label').textContent = v.recs.length > 1 ? `Registrazione ${recIndex + 1}` : 'Registrazione';
  }
  const sec = String(t).split(':').map(Number).reduce((a, n) => a * 60 + n, 0);
  $('#player').hidden = false;
  document.body.classList.add('has-player');
  const start = () => { audio.currentTime = Math.max(0, sec - 2); audio.play().catch(() => {}); };
  if (audio.readyState >= 1) start(); else audio.addEventListener('loadedmetadata', start, { once: true });
}

$('#player-close').addEventListener('click', () => {
  const audio = $('#player audio');
  audio.pause();
  $('#player').hidden = true;
  document.body.classList.remove('has-player');
});

// ---------- Copia ----------

function recapText(v) {
  const r = v.recap;
  const multi = v.recs.length > 1;
  const rf = rif => (rif?.length ? ` [${rif.map(x => (multi ? x : String(x).replace(/^R\d+\s+/, ''))).join(', ')}]` : '');
  const sec = (title, lines) => (lines.length ? `\n${title.toUpperCase()}\n${lines.map(l => `• ${l}`).join('\n')}\n` : '');
  return [
    `${v.title} — ${fmtDay(v.day)}\n`,
    r.sintesi ? `\n${r.sintesi}\n` : '',
    sec('Punti chiave', r.punti_chiave.map(x => x.testo + rf(x.rif))),
    sec('Da chiarire con la dottoressa', r.da_chiarire.map(x => x.testo + rf(x.rif))),
    sec('Terapie', r.terapie.map(t => [t.farmaco, t.dose, t.come_quando, t.periodo, t.per_chi && `per ${t.per_chi}`, t.note].filter(Boolean).join(' — ') + rf(t.rif))),
    sec('Calendario', r.calendario.map(x => `${x.quando}: ${x.cosa}` + rf(x.rif))),
    sec('Da fare', r.da_fare.map((t, i) => `${v.done?.[i] ? '[x]' : '[ ]'} ${t.cosa}${t.chi ? ` (${t.chi})` : ''}${t.entro ? ` entro ${t.entro}` : ''}` + rf(t.rif))),
    sec('Situazione ed esiti', r.situazione.map(x => x.testo + rf(x.rif))),
    sec('Domande e risposte', r.domande_risposte.map(q => `${q.domanda} → ${q.risposta}` + rf(q.rif))),
    sec('Costi e pratiche', r.costi_pratiche.map(x => x.testo + rf(x.rif))),
    sec('Glossario', r.glossario.map(g => `${g.termine}: ${g.spiegazione}`)),
    v.notes?.trim() ? `\nNOTE\n${v.notes.trim()}\n` : '',
  ].join('');
}

// ---------- Dialog: impostazioni e nuova visita ----------

const sDlg = $('#settings');
const sForm = $('#settings-form');
function openSettings() {
  sForm.elements.key.value = settings.key;
  sForm.elements.model.value = settings.model;
  sForm.elements.context.value = settings.context;
  $('#models-status').textContent = '';
  sDlg.showModal();
}
sDlg.addEventListener('close', () => {
  if (sDlg.returnValue !== 'save') return;
  settings.key = sForm.elements.key.value.trim();
  settings.model = sForm.elements.model.value.trim() || DEFAULTS.model;
  settings.context = sForm.elements.context.value.trim();
  saveSettings();
  toast('Impostazioni salvate');
  render();
  runQueue();
});
$('#btn-models').addEventListener('click', async () => {
  const key = sForm.elements.key.value.trim();
  const out = $('#models-status');
  if (!key) { out.textContent = 'Inserisci prima la chiave.'; return; }
  out.textContent = 'Verifico…';
  try {
    const models = await listModels(key);
    $('#models').innerHTML = models.map(m => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
    const pick = models.filter(m => /flash|pro/i.test(m.id) && !/lite|image|tts|live|audio|embed/i.test(m.id)).map(m => m.id);
    out.textContent = `Chiave valida ✓ ${models.length} modelli. Adatti: ${pick.slice(0, 6).join(', ') || '—'}.`;
  } catch (e) { out.textContent = e.message; }
});

const nDlg = $('#newvisit');
const nForm = $('#newvisit-form');
function openNew() {
  nForm.reset();
  nForm.elements.day.value = todayStr();
  $('#nv-files').textContent = '';
  nDlg.showModal();
}
nForm.elements.files.addEventListener('change', e => {
  const fs = [...e.target.files];
  $('#nv-files').textContent = fs.length ? fs.map(f => `${f.name} (${(f.size / 1048576).toFixed(1)} MB)`).join(' · ') : '';
});
nDlg.addEventListener('close', async () => {
  if (nDlg.returnValue !== 'create') return;
  const files = [...nForm.elements.files.files];
  if (!files.length) { toast('Scegli almeno una registrazione.'); return; }
  toast('Salvo le registrazioni…');
  const v = await createVisit({
    day: nForm.elements.day.value || todayStr(),
    title: nForm.elements.title.value.trim(),
    note: nForm.elements.note.value.trim(),
    files,
  });
  ui.transcriptOpen = false;
  ui.search = '';
  go(v.id);
  runQueue();
});
// Il pulsante "Crea" non chiude il dialog se manca il file.
$('#nv-create').addEventListener('click', e => {
  if (!nForm.elements.files.files.length) { e.preventDefault(); toast('Scegli almeno una registrazione.'); }
});

// ---------- Eventi ----------

$('#btn-settings').addEventListener('click', openSettings);
window.addEventListener('hashchange', () => { ui.search = ''; ui.transcriptOpen = false; render(); window.scrollTo(0, 0); });

document.addEventListener('click', async e => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const act = t.dataset.act;
  const id = currentId();
  if (act === 'settings') { e.preventDefault(); openSettings(); }
  else if (act === 'new') openNew();
  else if (act === 'home') { e.preventDefault(); go(null); }
  else if (act === 'play') play(id, +t.dataset.rec, t.dataset.t);
  else if (act === 'print') window.print();
  else if (act === 'copy') {
    const v = await db.get('visits', id);
    const text = recapText(v);
    try { await navigator.clipboard.writeText(text); toast('Recap copiato'); } catch {
      if (navigator.share) navigator.share({ title: v.title, text }).catch(() => {}); else toast('Copia non riuscita');
    }
  } else if (act === 'resume') {
    const v = await db.get('visits', id);
    Object.assign(v, { status: 'queued', error: null, stage: 'In attesa…' });
    await saveVisit(v);
    render();
    runQueue();
  } else if (act === 'redo-recap' || act === 'redo-all') {
    const all = act === 'redo-all';
    if (all && !confirm('Rifare da capo trascrizione e recap?')) return;
    const v = await db.get('visits', id);
    if (all) v.recs.forEach(r => { r.segs = null; r.transcript = []; r.file = null; });
    Object.assign(v, { status: 'queued', error: null, stage: 'In attesa…' });
    await saveVisit(v);
    render();
    runQueue();
  } else if (act === 'delete') {
    if (!confirm('Eliminare questa visita, le registrazioni e il recap da questo telefono?')) return;
    const v = await db.get('visits', id);
    for (const r of v.recs) await db.del('audio', r.id);
    await db.del('visits', id);
    go(null);
  }
});

document.addEventListener('change', async e => {
  const t = e.target;
  if (t.dataset.act !== 'task') return;
  const v = await db.get('visits', currentId());
  v.done = { ...(v.done || {}), [t.dataset.i]: t.checked };
  await saveVisit(v);
  t.closest('li').classList.toggle('done', t.checked);
});

// ---------- Avvio ----------

async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.storage?.persist?.().catch(() => {});
  for (const v of await db.all('visits')) {
    if (v.status === 'processing') { v.status = 'queued'; await saveVisit(v); }
  }
  await render();
  runQueue();
}

start();
