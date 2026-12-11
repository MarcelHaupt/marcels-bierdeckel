/**
 * trend-layer.mjs – Trend-Radar für die Bierdeckel-App
 *
 * Liest den Trend-Radar live aus dem LEO-Repo (eine Quelle für beide Apps).
 * Die TypeScript-Datei wird NICHT ausgeführt, sondern mit einem kleinen,
 * sicheren Parser gelesen (nur Daten: Objekte, Listen, Texte, Zahlen).
 * Klappt das nicht, nimmt die App den mitgelieferten Snapshot.
 */

import SNAPSHOT from './trends-snapshot.mjs';

const RAW_URL = 'https://raw.githubusercontent.com/MarcelHaupt/leo-strategy-lab/main/client/src/lib/trends.ts';
const CACHE_MS = 6 * 60 * 60 * 1000; // 6 Stunden pro warmer Function
const FETCH_TIMEOUT_MS = 3000;

let cache = { at: 0, signals: null, origin: 'snapshot', stand: '' };

// ─────────────────────────────────────────────
// Sicherer Parser für JS-Literale (kein eval)
// ─────────────────────────────────────────────
function parseLiteral(src, start, env, helpers = {}, skipped = new Set()) {
  let i = start;
  const fail = (msg) => { throw new Error(`Trend-Parser: ${msg} bei Zeichen ${i}`); };

  function ws() {
    while (i < src.length) {
      const c = src[i];
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t') { i++; continue; }
      if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) fail('Kommentar offen'); i = e + 2; continue; }
      break;
    }
  }
  function ident() {
    const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 64));
    if (!m) fail('Bezeichner erwartet');
    i += m[0].length;
    return m[0];
  }
  function string() {
    const q = src[i++];
    let out = '';
    while (true) {
      if (i >= src.length) fail('Text offen');
      const c = src[i];
      if (c === q) { i++; return out; }
      if (c === '\n') fail('Zeilenumbruch im Text');
      if (c === '\\') {
        const e = src[i + 1];
        const map = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '`': '`', '0': '\0' };
        if (e in map) { out += map[e]; i += 2; continue; }
        if (e === 'u') {
          const m = /^u\{([0-9a-fA-F]+)\}|^u([0-9a-fA-F]{4})/.exec(src.slice(i + 1, i + 12));
          if (!m) fail('Unicode-Escape');
          out += String.fromCodePoint(parseInt(m[1] || m[2], 16));
          i += 1 + m[0].length;
          continue;
        }
        out += e; i += 2; continue;
      }
      out += c; i++;
    }
  }
  function number() {
    const m = /^-?\d+(\.\d+)?/.exec(src.slice(i, i + 32));
    if (!m) fail('Zahl erwartet');
    i += m[0].length;
    return Number(m[0]);
  }
  function array() {
    i++; const arr = [];
    ws();
    while (src[i] !== ']') {
      const v = value();
      if (v !== undefined) arr.push(v);
      ws();
      if (src[i] === ',') { i++; ws(); } else if (src[i] !== ']') fail('"," oder "]" erwartet');
    }
    i++;
    return arr;
  }
  function object() {
    i++; const obj = {};
    ws();
    while (src[i] !== '}') {
      const key = (src[i] === "'" || src[i] === '"') ? string() : ident();
      ws();
      if (src[i] !== ':') fail('":" erwartet');
      i++;
      const v = value();
      if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') obj[key] = v;
      ws();
      if (src[i] === ',') { i++; ws(); } else if (src[i] !== '}') fail('"," oder "}" erwartet');
    }
    i++;
    return obj;
  }
  function value() {
    ws();
    const c = src[i];
    if (c === '[') return array();
    if (c === '{') return object();
    if (c === "'" || c === '"') return string();
    if (c === '-' || (c >= '0' && c <= '9')) return number();
    if (c === '`') fail('Template-Strings werden nicht unterstützt');
    const id = ident();
    if (id === 'true') return true;
    if (id === 'false') return false;
    if (id === 'null') return null;
    ws();
    if (src[i] === '(') {
      // Hilfsfunktion wie viaTF('Label', 'id', '2026'): nur Literal-Argumente
      i++; const args = [];
      ws();
      while (src[i] !== ')') {
        args.push(value());
        ws();
        if (src[i] === ',') { i++; ws(); } else if (src[i] !== ')') fail('"," oder ")" erwartet');
      }
      i++;
      const fn = helpers[id];
      if (typeof fn === 'function') return fn(...args);
      skipped.add(`${id}()`);
      return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(env, id)) return env[id];
    // Unbekannter Bezeichner: Wert weglassen statt die ganze Datei zu verwerfen
    skipped.add(id);
    return undefined;
  }
  return value();
}

function afterEquals(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`Trend-Parser: "${marker}" nicht gefunden`);
  const eq = text.indexOf('=', at + marker.length);
  return eq + 1;
}

// Bekannte Hilfsfunktionen aus trends.ts, nachgebaut ohne Code auszuführen.
function buildHelpers(text) {
  const helpers = {};
  if (/function viaTF\s*\(/.test(text)) {
    const tag = /label:\s*`\$\{label\}\s*\(([^)`]*)\)`/.exec(text);
    const suffix = tag ? tag[1] : 'via The Trend File 2027';
    helpers.viaTF = (label, fileId, date) => ({
      label: `${label} (${suffix})`,
      url: `https://drive.google.com/file/d/${fileId}/view`,
      date: date || '',
    });
  }
  return helpers;
}

export function parseTrendFile(text) {
  const env = {};
  const helpers = buildHelpers(text);
  const skipped = new Set();
  // Hilfskonstanten wie SHORT zuerst lesen
  const constRe = /^const ([A-Z_][A-Z0-9_]*)\s*=\s*\[/gm;
  let m;
  while ((m = constRe.exec(text))) {
    env[m[1]] = parseLiteral(text, m.index + m[0].length - 1, env, helpers, skipped);
  }
  const signals = parseLiteral(text, afterEquals(text, 'export const TREND_SIGNALS'), env, helpers, skipped);
  if (skipped.size) console.warn('[Trend-Radar] übersprungen:', [...skipped].join(', '));
  const standMatch = /Recherche-Stand:\s*(.+?)(?:\.\s|$)/m.exec(text);
  return { signals, stand: standMatch ? standMatch[1].trim() : '' };
}

function isValidSignal(s) {
  return s && typeof s.id === 'string' && typeof s.title === 'string' && typeof s.insight === 'string'
    && typeof s.move === 'string' && typeof s.domain === 'string' && typeof s.expires === 'string'
    && Array.isArray(s.keywords) && Array.isArray(s.sources)
    && s.sources.length > 0 && s.sources.every((q) => q && typeof q.label === 'string');
}

// ─────────────────────────────────────────────
// Laden mit Cache und Snapshot-Fallback
// ─────────────────────────────────────────────
export async function loadSignals() {
  const now = Date.now();
  if (cache.signals && now - cache.at < CACHE_MS) return cache;
  try {
    const res = await fetch(RAW_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { signals, stand } = parseTrendFile(await res.text());
    const valid = Array.isArray(signals) ? signals.filter(isValidSignal) : [];
    if (valid.length < 10) throw new Error(`nur ${valid.length} gültige Signale`);
    cache = { at: now, signals: valid, origin: 'github', stand };
  } catch (err) {
    console.warn('[Trend-Radar] Live-Laden fehlgeschlagen, nutze', cache.signals ? 'Cache' : 'Snapshot', '-', err.message);
    cache = cache.signals
      ? { ...cache, at: now }
      : { at: now, signals: SNAPSHOT.signals, origin: 'snapshot', stand: SNAPSHOT.stand };
  }
  return cache;
}

// ─────────────────────────────────────────────
// Matching (gleiche Logik wie in der LEO Strategy Lab)
// ─────────────────────────────────────────────
export function matchTrends(signals, text, max = 4, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const lower = text.toLowerCase();
  const matches = [];
  for (const s of signals) {
    if (s.expires < today) continue;
    const words = s.en && Array.isArray(s.en.keywords) ? s.keywords.concat(s.en.keywords) : s.keywords;
    const hits = words.filter((k) => {
      if (typeof k !== 'string' || !k) return false;
      if (k.length <= 3) {
        const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^a-zäöüß0-9])${esc}([^a-zäöüß0-9]|$)`).test(lower);
      }
      return lower.includes(k);
    });
    const score = Math.min(hits.length, 3) * 2;
    if (score >= 3) matches.push({ signal: s, score, hits });
  }
  matches.sort((a, b) => b.score - a.score);
  const perDomain = {};
  const out = [];
  for (const m of matches) {
    const d = m.signal.domain;
    if ((perDomain[d] || 0) >= 2) continue;
    perDomain[d] = (perDomain[d] || 0) + 1;
    out.push(m);
    if (out.length === max) break;
  }
  return out;
}

// ─────────────────────────────────────────────
// Prompt-Block für LEO
// ─────────────────────────────────────────────
export function buildTrendBlock(matches, language, stand) {
  const de = language === 'de';
  const head = de
    ? `TREND-RADAR (kuratiert von Marcel, Stand: ${stand || 'aktuell'})`
    : `TREND RADAR (curated by Marcel, as of: ${stand || 'current'}; translate any signal that is still in German)`;

  if (!matches.length) {
    return de
      ? `${head}\nFür dieses Projekt passt kein Signal aus dem Trend-Radar. Schreib unter „Trend-Signale“: „Kein Signal aus dem Radar passt – bewusst zeitlos.“ Erfinde keine Trends, Zahlen oder Studien.`
      : `${head}\nNo signal from the trend radar fits this project. Under "Trend signals" write: "No radar signal fits – deliberately timeless." Do not invent trends, numbers or studies.`;
  }

  const lines = matches.map((m, n) => {
    const s = !de && m.signal.en && m.signal.en.title ? { ...m.signal, ...m.signal.en } : m.signal;
    const src = s.sources.map((q) => `${q.label}${q.date ? ', ' + q.date : ''}`).join('; ');
    return `[${n + 1}] ${s.title} (${s.domain})\n    Beobachtung: ${s.insight}\n    So nutzt du es: ${s.move}\n    Finger weg, wenn: ${s.skip || '–'}\n    Prinzipien: ${(s.principles || []).join(', ')}\n    Quelle: ${src}`;
  }).join('\n');

  const rules = de
    ? `REGELN FÜR TRENDS:
- Diese Signale passen nach Stichworten zum Projekt. Nutze 1 bis 2 davon, aber nur, wenn sie das Projekt wirklich schärfer machen.
- Nenne jedes genutzte Signal beim Namen und setz die Quelle in Klammern dahinter.
- Bau mindestens ein Signal konkret in ELEVATE ein (Mechanik, Format oder Hook), nicht nur als Erwähnung.
- Erfinde keine weiteren Trends, Zahlen oder Studien. Nur diese Liste zählt als aktueller Trend-Kontext.
- Trends sind Kontext, nicht die Idee. Community-Wahrheit (P05) schlägt Trendreport. Wenn ein Signal laut „Finger weg, wenn“ nicht passt, lass es weg und sag kurz warum.`
    : `RULES FOR TRENDS:
- These signals match the project by keywords. Use 1 to 2 of them, but only if they genuinely sharpen the project.
- Name every signal you use and put its source in brackets.
- Build at least one signal concretely into ELEVATE (mechanic, format or hook), not just as a mention.
- Do not invent other trends, numbers or studies. Only this list counts as current trend context.
- Trends are context, not the idea. Community truth (P05) beats trend reports. If a signal hits its "Finger weg" condition, drop it and briefly say why.`;

  return `${head}\n${lines}\n\n${rules}`;
}

// Kompakte Info für den Trend-Kasten im Browser (als Header, Base64-JSON)
export function trendHeader(matches, language = 'de') {
  const data = matches.map((m) => ({
    t: language !== 'de' && m.signal.en && m.signal.en.title ? m.signal.en.title : m.signal.title,
    d: m.signal.domain,
    s: m.signal.sources.slice(0, 2).map((q) => ({ l: q.label, u: q.url }))
  }));
  return Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
}
