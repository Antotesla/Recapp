// Chiamate a Google Gemini: caricamento di registrazioni lunghe (Files API),
// trascrizione a blocchi e recap strutturato della visita.

const BASE = 'https://generativelanguage.googleapis.com';
const SEGMENT_SEC = 10 * 60; // la trascrizione procede a blocchi di 10 minuti

export class ApiError extends Error {
  constructor(message, { status = 0, retryAfter = null } = {}) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
  get rateLimited() { return this.status === 429; }
}

const wait = ms => new Promise(r => setTimeout(r, ms));
const k = key => `key=${encodeURIComponent(key)}`;

function friendly(status, raw) {
  const r = String(raw || '');
  if (status === 429) return 'Limite gratuito di Gemini raggiunto per ora: riprova più tardi (il lavoro fatto finora resta salvato).';
  if (status === 401 || /API_KEY_INVALID|api key not valid|invalid api key/i.test(r)) return 'Chiave Gemini non valida: controllala nelle impostazioni.';
  if (status === 404) return 'Modello o file non trovato su Gemini. Controlla il modello nelle impostazioni e riprova.';
  if (status >= 500) return 'Gemini è sovraccarico o non disponibile, riprova tra poco.';
  if (!status) return 'Impossibile contattare Gemini: controlla la connessione.';
  return `Gemini: ${r || 'errore ' + status}`;
}

async function toError(r) {
  const j = await r.json().catch(() => ({}));
  const ri = (j.error?.details || []).find(d => String(d['@type']).includes('RetryInfo'));
  const retryAfter = ri ? parseFloat(ri.retryDelay) : null;
  return new ApiError(friendly(r.status, j.error?.message), { status: r.status, retryAfter: Number.isFinite(retryAfter) ? retryAfter : null });
}

async function call(url, init = {}) {
  let r;
  try { r = await fetch(url, init); } catch { throw new ApiError(friendly(0)); }
  if (!r.ok) throw await toError(r);
  return r.json().catch(() => ({}));
}

async function withRetry(fn, tries = 4) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      const transient = e.status >= 500 || (e.rateLimited && (e.retryAfter ?? 20) <= 70);
      if (i >= tries || !transient) throw e;
      await wait(((e.retryAfter ?? 5 * i) + 1) * 1000);
    }
  }
}

// ---------- Files API ----------

export async function uploadFile(key, blob, mimeType, displayName) {
  const meta = JSON.stringify({ file: { display_name: displayName } });
  let json;
  let r;
  try {
    r = await fetch(`${BASE}/upload/v1beta/files?${k(key)}`, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json',
      },
      body: meta,
    });
  } catch { throw new ApiError(friendly(0)); }
  if (!r.ok) throw await toError(r);
  const uploadUrl = r.headers.get('x-goog-upload-url');

  if (uploadUrl) {
    json = await call(uploadUrl, {
      method: 'POST',
      headers: { 'X-Goog-Upload-Command': 'upload, finalize', 'X-Goog-Upload-Offset': '0' },
      body: blob,
    });
  } else {
    // Se il browser non può leggere l'indirizzo di caricamento, invio tutto in una richiesta sola.
    const boundary = 'recapp' + Math.random().toString(16).slice(2);
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      blob,
      `\r\n--${boundary}--\r\n`,
    ]);
    json = await call(`${BASE}/upload/v1beta/files?uploadType=multipart&${k(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}`, 'X-Goog-Upload-Protocol': 'multipart' },
      body,
    });
  }

  let file = json.file;
  if (!file?.name) throw new ApiError('Caricamento su Gemini non riuscito.');
  for (let i = 0; file.state === 'PROCESSING' && i < 90; i++) {
    await wait(2000);
    file = await call(`${BASE}/v1beta/${file.name}?${k(key)}`);
  }
  if (file.state === 'FAILED') throw new ApiError('Gemini non è riuscito a leggere questo file audio.');
  return { name: file.name, uri: file.uri, mimeType: file.mimeType || mimeType, uploadedAt: Date.now() };
}

export async function deleteFile(key, name) {
  try { await fetch(`${BASE}/v1beta/${name}?${k(key)}`, { method: 'DELETE' }); } catch { /* scade comunque dopo 48 ore */ }
}

export async function listModels(key) {
  const j = await call(`${BASE}/v1beta/models?pageSize=1000&${k(key)}`);
  return (j.models || [])
    .filter(m => m.supportedGenerationMethods?.includes('generateContent') && /gemini/i.test(m.name))
    .map(m => ({ id: m.name.replace(/^models\//, ''), label: m.displayName || m.name }));
}

// ---------- Generazione ----------

async function generate(s, system, parts, schema) {
  const model = (s.model || 'gemini-flash-latest').replace(/^models\//, '');
  const j = await call(`${BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?${k(s.key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: schema },
    }),
  });
  const c = j.candidates?.[0];
  const text = (c?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  if (c?.finishReason === 'MAX_TOKENS') throw new ApiError('La risposta di Gemini è stata troncata perché troppo lunga. Riprova; se succede ancora, prova un altro modello.');
  if (!text) throw new ApiError(`Gemini non ha risposto (${c?.finishReason || j.promptFeedback?.blockReason || 'motivo sconosciuto'}).`);
  try { return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch {
    throw new ApiError('Gemini ha restituito una risposta non leggibile, riprova.');
  }
}

const T = (type, extra = {}) => ({ type, ...extra });
const STR = T('STRING');
const ARR = items => T('ARRAY', { items });
const OBJ = props => T('OBJECT', { properties: props, required: Object.keys(props), propertyOrdering: Object.keys(props) });
const RIF = ARR(STR);

const TRANSCRIPT_SCHEMA = OBJ({ segmenti: ARR(OBJ({ t: STR, parlante: STR, testo: STR })) });

export const RECAP_SCHEMA = OBJ({
  titolo: STR,
  sintesi: STR,
  punti_chiave: ARR(OBJ({ testo: STR, rif: RIF })),
  situazione: ARR(OBJ({ testo: STR, rif: RIF })),
  terapie: ARR(OBJ({ farmaco: STR, dose: STR, come_quando: STR, periodo: STR, per_chi: STR, note: STR, rif: RIF })),
  calendario: ARR(OBJ({ quando: STR, cosa: STR, rif: RIF })),
  da_fare: ARR(OBJ({ cosa: STR, chi: STR, entro: STR, rif: RIF })),
  domande_risposte: ARR(OBJ({ domanda: STR, risposta: STR, rif: RIF })),
  da_chiarire: ARR(OBJ({ testo: STR, rif: RIF })),
  costi_pratiche: ARR(OBJ({ testo: STR, rif: RIF })),
  glossario: ARR(OBJ({ termine: STR, spiegazione: STR })),
});

function normalize(v, s) {
  if (s.type === 'OBJECT') {
    const o = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    return Object.fromEntries(Object.entries(s.properties).map(([key, sub]) => [key, normalize(o[key], sub)]));
  }
  if (s.type === 'ARRAY') return Array.isArray(v) ? v.map(x => normalize(x, s.items)) : [];
  return v == null ? '' : String(v);
}

export const fmtSec = sec => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};
export const parseSec = t => {
  const p = String(t).trim().split(':').map(Number);
  if (p.some(n => !Number.isFinite(n))) return null;
  return p.reduce((acc, n) => acc * 60 + n, 0);
};

const fmtDate = day => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
};

const peopleLine = s => s.context?.trim()
  ? `Contesto fornito dai pazienti (usalo per riconoscere chi parla e cosa conta): ${s.context.trim()}`
  : 'Nella registrazione parlano un medico e uno o più pazienti.';

// Blocchi di trascrizione per una registrazione di durata nota (o un blocco unico se ignota).
export function segmentsFor(duration) {
  if (!duration) return [{ from: 0, to: null }];
  const out = [];
  for (let from = 0; from < duration; from += SEGMENT_SEC) out.push({ from, to: Math.min(duration, from + SEGMENT_SEC) });
  if (out.length > 1 && out.at(-1).to - out.at(-1).from < 90) { out.at(-2).to = out.pop().to; } // niente coda di pochi secondi
  return out;
}

export async function transcribeSegment(s, file, seg, visit) {
  const system = [
    'Sei un trascrittore professionale di conversazioni mediche in italiano.',
    'Regole:',
    '- Trascrivi parola per parola, fedelmente. Non riassumere, non correggere il contenuto, non aggiungere nulla. Togli solo esitazioni ("ehm", "mmm") e ripetizioni involontarie.',
    '- Nomi di farmaci, esami, ormoni, valori numerici, unità di misura, dosi e date vanno riportati esattamente come pronunciati. Se non sei sicuro di una parola scrivila al meglio e aggiungi [?] subito dopo.',
    '- Se un passaggio non si capisce scrivi [incomprensibile].',
    '- Crea un nuovo segmento a ogni cambio di persona che parla e comunque almeno ogni 45 secondi circa.',
    '- "t" è il momento di inizio del segmento nella registrazione, nel formato MM:SS (o H:MM:SS oltre l\'ora), misurato dall\'inizio del file.',
    '- "parlante": usa i nomi o i ruoli delle persone (es. "Dottoressa", "Paziente" o i nomi indicati nel contesto); se non riesci a capire chi parla scrivi "?".',
    peopleLine(s),
    visit.note ? `Note sulla visita: ${visit.note}` : '',
  ].filter(Boolean).join('\n');
  const range = seg.to == null
    ? 'Trascrivi l\'intera registrazione.'
    : `Trascrivi SOLO la parte della registrazione da ${fmtSec(seg.from)} a ${fmtSec(seg.to)}${seg.last ? ' (fino alla fine del file)' : ''}: includi le frasi che iniziano in questo intervallo e nient'altro.`;
  const out = await withRetry(() => generate(s, system, [
    { fileData: { mimeType: file.mimeType, fileUri: file.uri } },
    { text: range },
  ], TRANSCRIPT_SCHEMA));
  return normalize(out, TRANSCRIPT_SCHEMA).segmenti
    .map(x => ({ sec: parseSec(x.t), parlante: x.parlante.trim() || '?', testo: x.testo.trim() }))
    .filter(x => x.testo && x.sec != null && (seg.to == null || (x.sec >= seg.from - 15 && x.sec <= seg.to + 15)));
}

export async function makeRecap(s, visit, transcriptText) {
  const system = [
    'Ricevi la trascrizione di una visita medica. Prepara per i pazienti un recap completo, preciso e facile da consultare.',
    'Regole fondamentali:',
    '- Tutto il contenuto clinico (esiti, diagnosi, terapie, dosi, date, indicazioni) deve venire SOLO da quello che è stato detto nella visita. Non aggiungere consigli medici, interpretazioni o informazioni tue.',
    '- Riporta numeri, valori, dosi, unità di misura, nomi di farmaci e date esattamente. Le date relative ("tra due settimane", "dopo il prossimo esame") lasciale come dette e, se calcolabili dalla data della visita, aggiungi tra parentesi la data stimata.',
    '- Se qualcosa è ambiguo, contraddittorio, detto a metà, o la trascrizione segnala [?] o [incomprensibile] su un punto importante, NON indovinare: mettilo in "da_chiarire" spiegando cosa non è chiaro, così i pazienti lo chiedono alla dottoressa.',
    '- "rif": per ogni voce indica i riferimenti ai punti della trascrizione da cui proviene, copiando esattamente l\'etichetta tra parentesi quadre (es. "R1 12:34"). Almeno uno per voce.',
    '- "titolo": breve, descrive il tema principale della visita.',
    '- "sintesi": 4-8 frasi chiare su cosa è emerso e cosa succede adesso.',
    '- "punti_chiave": le 3-7 cose più importanti da ricordare.',
    '- "situazione": esiti di esami ed ecografie, valori, diagnosi o valutazioni della dottoressa, per ciascun paziente quando applicabile.',
    '- "terapie": ogni farmaco o integratore indicato, con dose, come e quando prenderlo, per quanto tempo, per chi; stringa vuota nei campi non detti.',
    '- "calendario": prossimi appuntamenti, esami, monitoraggi, procedure, scadenze, in ordine cronologico.',
    '- "da_fare": azioni concrete per i pazienti (prenotare, portare, chiamare, iniziare, sospendere...), con chi deve farle e entro quando.',
    '- "domande_risposte": domande fatte dai pazienti e risposta della dottoressa, sintetizzate senza perdere i dettagli.',
    '- "costi_pratiche": costi, ticket, impegnative, moduli, consensi, pratiche burocratiche citate.',
    '- "glossario": termini medici o sigle usati nella visita, spiegati in italiano semplice in una o due frasi. Qui (e solo qui) puoi usare conoscenze generali; non riferirle al caso specifico.',
    '- Scrivi in italiano chiaro, rivolgendoti ai pazienti. Elenchi vuoti se non c\'è nulla.',
    `Data della visita: ${fmtDate(visit.day)}.`,
    peopleLine(s),
    visit.note ? `Note sulla visita: ${visit.note}` : '',
  ].filter(Boolean).join('\n');
  const out = await withRetry(() => generate(s, system, [{ text: `Trascrizione:\n\n${transcriptText}` }], RECAP_SCHEMA));
  return normalize(out, RECAP_SCHEMA);
}
