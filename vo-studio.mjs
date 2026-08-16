#!/usr/bin/env node
// VO Studio
//
// Local recording booth for voiceover scripts. Runs a small server with a
// browser UI, captures per-line takes through ffmpeg, and cleans each take
// in a background queue (DeepFilterNet if available, then an ffmpeg
// finishing chain). Finalize measures loudness across the whole read,
// applies one uniform gain to -16 LUFS and writes a duration manifest.
//
//   node vo-studio.mjs [--script script.json] [--port 4321] [--no-open]
//
// Files, relative to the working directory:
//   script.json               the lines to read (see script.example.json)
//   takes/<Part>/raw/NN.wav   raw capture, never modified
//   takes/<Part>/NN.wav       cleaned take
//   final/NNN.wav             finalized, loudness-matched clips
//   final/vo-manifest.json    per-clip durations in script order

import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The desktop shell points this at its portable data directory. The browser
// launcher keeps the original current-working-directory behavior.
const WORK = process.env.VO_STUDIO_WORK_DIR || process.cwd();
const APP_VERSION = '2.3.0';
const REQUEST_TOKEN = randomBytes(32).toString('hex');

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const PORT = Number(arg('--port', 4321));
const CFG = path.join(WORK, '.vo-studio.json');
const TMP_DIR = path.join(WORK, '.vo-tmp');
const PROJECTS_DIR = path.join(WORK, 'projects');
const slugProject = (s) => String(s).replace(/[^\w\- ]/g, '').trim() || 'project';
// A part has two names. cleanPart is what you read in the sidebar and keeps the
// punctuation of the original heading; slugPart is the folder it records into.
// Only the slug may touch the filesystem, and it must stay byte-identical to
// what earlier versions produced — runs of spaces included, since stripping
// punctuation out of a heading leaves them behind and existing take folders are
// named that way. Collapsing them here silently orphans every old recording.
const cleanPart = (s) => String(s ?? 'Script').trim() || 'Script';
const slugPart = (s) => String(s ?? 'Script').replace(/[^\w\- ]/g, '').trim() || 'Script';

// each project is a folder under projects/ with its own script + takes + out.
// these are reassigned by loadProject() when the active project changes.
let PROJECT = 'default';
let ROOT, SCRIPT_FILE, TAKES_DIR, OUT_DIR, SEL_FILE;
const setProjectPaths = (name) => {
  PROJECT = name;
  ROOT = path.join(PROJECTS_DIR, name);
  SCRIPT_FILE = path.join(ROOT, 'script.json');
  TAKES_DIR = path.join(ROOT, 'takes');
  OUT_DIR = path.join(ROOT, 'final');
  SEL_FILE = path.join(TAKES_DIR, '.selected.json');
};
const writeJsonAtomic = (file, value) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
};

// Deletion in a recording tool should be recoverable. Move source material to
// a per-project trash batch; derived selected copies can then be rebuilt from
// the remaining take versions. Renaming stays on the same volume and is
// effectively instantaneous even for large WAV folders.
const moveToTrash = (label, sources) => {
  const existing = sources.filter((source) => source && fs.existsSync(source));
  if (!existing.length) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safe = String(label).replace(/[^\w.-]+/g, '-').replace(/^-|-$/g, '') || 'item';
  const batch = path.join(ROOT, '.trash', `${stamp}-${safe}`);
  fs.mkdirSync(batch, {recursive: true});
  for (const source of existing) {
    let dest = path.join(batch, path.basename(source));
    for (let n = 2; fs.existsSync(dest); n++) {
      const ext = path.extname(source);
      dest = path.join(batch, `${path.basename(source, ext)}-${n}${ext}`);
    }
    try {
      fs.renameSync(source, dest);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.cpSync(source, dest, {recursive: true});
      fs.rmSync(source, {recursive: true, force: true});
    }
  }
  return batch;
};
const listProjects = () => {
  if (!fs.existsSync(PROJECTS_DIR)) return [];
  return fs
    .readdirSync(PROJECTS_DIR, {withFileTypes: true})
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
};

// DeepFilterNet binary: --df flag, next to this script, ./tools, or PATH
const findDF = () => {
  const cand = [
    arg('--df', null),
    path.join(HERE, 'deep-filter.exe'),
    path.join(HERE, 'tools', 'deep-filter.exe'),
    path.join(WORK, 'deep-filter.exe'),
    path.join(WORK, 'tools', 'deep-filter.exe'),
  ].filter(Boolean);
  for (const c of cand) if (fs.existsSync(c)) return c;
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['deep-filter'], {encoding: 'utf8'});
  const hit = (which.stdout ?? '').split('\n')[0]?.trim();
  return hit && fs.existsSync(hit) ? hit : null;
};
let DF_EXE = findDF();

// DeepFilterNet is required. If the binary isn't on disk yet, fetch the
// Windows build from the official releases once and keep it next to the app.
const ensureDF = async () => {
  if (DF_EXE) return;
  const dest = path.join(HERE, 'deep-filter.exe');
  console.log('deep-filter not found. Downloading DeepFilterNet (one time, ~26 MB)…');
  const rel = await (
    await fetch('https://api.github.com/repos/Rikorose/DeepFilterNet/releases/latest', {
      headers: {'user-agent': 'vo-studio'},
    })
  ).json();
  const asset = (rel.assets ?? []).find((a) => /^deep-filter-.*windows.*\.exe$/i.test(a.name));
  if (!asset) throw new Error('no Windows deep-filter binary in the latest DeepFilterNet release');
  const res = await fetch(asset.browser_download_url);
  if (!res.ok) throw new Error(`download failed with HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1048576) throw new Error('download came back suspiciously small, not saving it');
  fs.writeFileSync(dest, buf);
  DF_EXE = dest;
  console.log(`downloaded ${asset.name} (${(buf.length / 1048576).toFixed(1)} MB)`);
};

// processing settings, adjustable from the UI and persisted in .vo-studio.json.
// noise maps to deep-filter --atten-lim-db: 100 removes as much as the model
// can, lower values mix the original room back in, 0 skips denoising.
const DEFAULTS = {noise: 100, postfilter: false, deess: 0.32, presence: 2.5, compress: true, lufs: -16, level: 0.9, tone: 0.5};

// Every take is anchored to this gated speech level before the de-esser,
// compressor and silence trim see it. All three key off absolute thresholds,
// so an unanchored chain treats a quiet take and a loud one as different
// material: at -27 dBFS the 3:1 compressor never reaches its -20 dB threshold
// and does nothing at all, at -13 dBFS it rides the whole line, and the
// finalize limiter then clamps the loud takes and leaves the quiet ones alone.
// That is how a level difference at the microphone becomes a *tone* difference
// in the export, which no amount of gain riding afterwards can undo. Anchoring
// first makes every later stage do the same job to every take.
const ANCHOR_DBFS = -20;
const ANCHOR_MAX_DB = 24; // beyond this a take is broken, not quiet — lifting it only raises the floor
const DEAD_DBFS = -55;

// finishing chain applied after denoise, ends with head/tail silence trim
const buildFinish = (s, anchorDb = 0) =>
  [
    Math.abs(anchorDb) > 0.05 ? `volume=${anchorDb.toFixed(3)}dB` : null,
    'highpass=f=70',
    s.deess > 0 ? `deesser=i=${s.deess}` : null,
    'equalizer=f=300:t=q:w=1.5:g=-2',
    s.presence > 0 ? `equalizer=f=4200:t=q:w=1.2:g=${s.presence}` : null,
    'treble=g=1.5:f=9000',
    s.compress ? 'acompressor=threshold=-20dB:ratio=3:attack=5:release=250' : null,
    'silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.15',
    'areverse',
    'silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.25',
    'areverse',
  ]
    .filter(Boolean)
    .join(',');

// ---- the script ----
// lines can come from script.json, or be imported as plain text through the
// UI (headings become parts, paragraphs are split into per-take sentences)
let lines = [];

const buildLines = (flat) => {
  const counters = {};
  return flat.map((l) => {
    const part = cleanPart(l.part);
    counters[part] = (counters[part] ?? 0) + 1;
    // Every line keeps a stable storage address. Display parts and ordering may
    // change across script revisions without moving or disconnecting a take.
    // Older saves only had stable numbers for auto lines, so their current
    // position is the backwards-compatible fallback on first load.
    const parsed = l.auto ? String(l.text).match(/_take(\d+)$/)?.[1] : null;
    const supplied = Number(l.n);
    const num = Number.isInteger(supplied) && supplied > 0 ? supplied : (parsed ? +parsed : counters[part]);
    const takePart = slugPart(l.takePart ?? part);
    const nn = String(num).padStart(2, '0');
    return {
      text: l.text,
      part,
      takePart,
      nn,
      n: num,
      auto: Boolean(l.auto),
      raw: path.join(TAKES_DIR, takePart, 'raw', `${nn}.wav`), // pre-versioning layout, migrated on boot
      clean: path.join(TAKES_DIR, takePart, `${nn}.wav`), // the selected take, used by finalize
      dir: path.join(TAKES_DIR, takePart, nn), // raw_tK.wav / clean_tK.wav versions
    };
  });
};

// Persist the storage address for every line. takePart is omitted when it is
// just the slug of the visible part, which is the common case, to keep
// script.json readable.
const toFlat = (ls) =>
  ls.map((l) => ({
    part: l.part,
    text: l.text,
    n: l.n,
    ...(l.takePart !== slugPart(l.part) ? {takePart: l.takePart} : {}),
    ...(l.auto ? {auto: true} : {}),
  }));

const loadScriptFile = () => {
  if (!fs.existsSync(SCRIPT_FILE)) return;
  const raw = JSON.parse(fs.readFileSync(SCRIPT_FILE, 'utf8'));
  const flat = Array.isArray(raw) ? raw : (raw.parts ?? []).flatMap((p) => p.lines.map((t) => ({part: p.name, text: t})));
  if (flat.length) lines = buildLines(flat);
};

const sentenceSegmenter =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', {granularity: 'sentence'}) : null;
const splitSentences = (line) => {
  if (sentenceSegmenter) return [...sentenceSegmenter.segment(line)].map((s) => s.segment.trim()).filter(Boolean);
  return (line.match(/[^.!?…]+[.!?…]+["')\]]*\s*|[^.!?…]+$/g) ?? [line]).map((s) => s.trim()).filter(Boolean);
};

// Plain text / markdown to lines. In generated production scripts, only
// "PART N" sections are narration: preambles, Shorts, sourcing and production
// notes are deliberately ignored. Other documents retain the original generic
// heading behavior. Sentences are segmented without breaking decimals/model
// names such as GPT-5.6.
const parseScriptText = (text) => {
  const flat = [];
  let part = 'Script';
  const source = text.split(/\r?\n/);
  // "PART 2a" and "PART 3.1" are part headings too. Requiring a word boundary
  // straight after the digits meant a lettered heading was not recognised as a
  // part, fell through to the generic-heading branch, and silently ENDED the
  // parse. A 106 beat script imported its first 26 sentences and reported
  // success. Suffix is optional, so plain "PART 4" is unaffected.
  const hasPartSections = source.some((l) => /^#{1,6}\s+PART\s+\d+[\w.]*\b/i.test(l.trim()));
  let insideParts = !hasPartSections;
  for (const rawLine of source) {
    let line = rawLine.trim();
    if (!line) continue;
    if (hasPartSections && insideParts && /^-{3,}$/.test(line)) break;
    const md = line.match(/^#{1,6}\s+(.+)$/);
    // Must stay in step with hasPartSections above. If this one is stricter,
    // a heading is detected as "parts exist" but not as "this is a part", and
    // the branch below breaks out of the parse and drops the rest of the file.
    const partHeading = line.match(/^#{1,6}\s+(PART\s+\d+[\w.]*\b.*)$/i);
    if (hasPartSections && md) {
      if (partHeading) {
        insideParts = true;
        part = partHeading[1].trim();
        continue;
      }
      if (insideParts) {
        // Stopping here is deliberate: a non-part heading after the parts have
        // started is production notes, not narration. But stopping SILENTLY is
        // not. Record where and how much, so the caller can say so.
        flat.skipped = source.length - source.indexOf(rawLine) - 1;
        flat.stoppedAt = line;
        break;
      }
      continue;
    }
    if (!insideParts) continue;
    const label = line.match(/^(?:part|chapter|section|scene|act)\s*[\dIVX]*\s*[:.\-–]?\s*(.*)$/i);
    const caps = line.length <= 42 && !/[.!?]$/.test(line) && line === line.toUpperCase() && /[A-Z]/.test(line);
    if (md) {
      part = md[1].trim();
      continue;
    }
    if (label && !/[.!?]$/.test(line) && line.length <= 60) {
      let name = (label[1] || line).trim() || line;
      if (name === name.toUpperCase()) name = name.charAt(0) + name.slice(1).toLowerCase();
      part = name;
      continue;
    }
    if (caps) {
      part = line.charAt(0) + line.slice(1).toLowerCase();
      continue;
    }
    line = line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+/, '');
    // Generated VO markdown appends short-build markers in backticks. They are
    // production metadata, never spoken narration.
    line = line.replace(/\s+`(?:\[[^`]*\]|\|)`\s*$/, '').trim();
    for (const t of splitSentences(line)) flat.push({part, text: t});
  }
  return flat;
};

// ---- take versions ----
// every recording of a line is kept: raw_tK.wav straight off the mic,
// clean_tK.wav after processing. The selected take is copied to the
// canonical NN.wav that finalize uses. Nothing is ever overwritten.
let selected = {};
const selKey = (L) => `${L.takePart}/${L.nn}`;
const saveSel = () => {
  fs.mkdirSync(TAKES_DIR, {recursive: true});
  writeJsonAtomic(SEL_FILE, selected);
};
const rawTake = (L, k) => path.join(L.dir, `raw_t${k}.wav`);
const cleanTake = (L, k) => path.join(L.dir, `clean_t${k}.wav`);
const takesOf = (L) => {
  if (!fs.existsSync(L.dir)) return [];
  const ks = new Set();
  for (const f of fs.readdirSync(L.dir)) {
    const m = f.match(/^(?:raw|clean)_t(\d+)\.wav$/);
    if (m) ks.add(+m[1]);
  }
  return [...ks].sort((a, b) => a - b);
};

const hasRecording = (L) =>
  fs.existsSync(L.clean) || fs.existsSync(L.raw) || takesOf(L).length > 0;

const normText = (s) =>
  String(s)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

const backupProjectState = (reason) => {
  if (!fs.existsSync(SCRIPT_FILE)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeReason = String(reason).replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'change';
  const dir = path.join(ROOT, 'history');
  fs.mkdirSync(dir, {recursive: true});
  const scriptBackup = path.join(dir, `${stamp}-${safeReason}-script.json`);
  fs.copyFileSync(SCRIPT_FILE, scriptBackup);
  if (fs.existsSync(SEL_FILE)) {
    fs.copyFileSync(SEL_FILE, path.join(dir, `${stamp}-${safeReason}-selected.json`));
  }
  return scriptBackup;
};

const occupiedSlots = () => {
  const out = new Map();
  const add = (part, n) => {
    if (!Number.isInteger(n) || n < 1) return;
    if (!out.has(part)) out.set(part, new Set());
    out.get(part).add(n);
  };
  for (const L of lines) add(L.takePart, L.n);
  if (fs.existsSync(TAKES_DIR)) {
    for (const d of fs.readdirSync(TAKES_DIR, {withFileTypes: true}).filter((x) => x.isDirectory())) {
      const part = slugPart(d.name);
      const dir = path.join(TAKES_DIR, d.name);
      for (const f of fs.readdirSync(dir, {withFileTypes: true})) {
        if (f.isDirectory() && /^\d+$/.test(f.name)) add(part, Number(f.name));
        const m = f.isFile() ? f.name.match(/^(\d+)\.wav$/i) : null;
        if (m) add(part, Number(m[1]));
      }
    }
  }
  return out;
};

// Merge a revised script onto the current project by normalized text. Storage
// addresses are inherited from matching lines even when parts are renamed or
// reordered. New narration receives a fresh, never-before-used slot. Removed
// lines become harmless orphans: their WAVs remain on disk and the automatic
// history copy can restore the prior script in one step.
const reconcileImport = (incoming) => {
  const old = lines.map((L, i) => ({L, i, recorded: hasRecording(L)}));
  const prepared = incoming.map((x) => ({...x}));
  const exactIncoming = new Set(prepared.map((x) => normText(x.text)));
  const exactOld = new Set(old.map((x) => normText(x.L.text)));
  const forcedOld = new Set();

  // Preserve an existing recorded boundary when the revised document merely
  // split one old line into several sentences (or joined several old lines).
  // This is especially important for legacy projects created by the older
  // decimal-breaking sentence parser.
  for (const item of old.filter((x) => x.recorded && !exactIncoming.has(normText(x.L.text)))) {
    const want = normText(item.L.text);
    let found = false;
    for (let i = 0; i < prepared.length && !found; i++) {
      if (prepared[i].__inherit || exactOld.has(normText(prepared[i].text))) continue;
      let acc = '';
      for (let len = 1; len <= 6 && i + len <= prepared.length; len++) {
        const slice = prepared.slice(i, i + len);
        if (slice.some((x) => x.__inherit || x.part !== slice[0].part)) break;
        acc += normText(slice[len - 1].text);
        if (len > 1 && acc === want) {
          prepared.splice(i, len, {
            ...slice[0],
            text: slice.map((x) => String(x.text).trim()).join(' '),
            __inherit: item,
          });
          forcedOld.add(item.i);
          found = true;
          break;
        }
        if (!want.startsWith(acc)) break;
      }
    }
  }

  for (let i = 0; i < prepared.length; i++) {
    const raw = prepared[i];
    if (raw.__inherit || exactOld.has(normText(raw.text))) continue;
    const want = normText(raw.text);
    let found = false;
    for (let oi = 0; oi < old.length && !found; oi++) {
      let acc = '';
      for (let len = 1; len <= 6 && oi + len <= old.length; len++) {
        const slice = old.slice(oi, oi + len);
        if (
          slice.some(
            (x) =>
              !x.recorded ||
              forcedOld.has(x.i) ||
              exactIncoming.has(normText(x.L.text)) ||
              x.L.part !== slice[0].L.part
          )
        ) break;
        acc += normText(slice[len - 1].L.text);
        if (len > 1 && acc === want) {
          prepared.splice(
            i,
            1,
            ...slice.map((x) => ({part: raw.part, text: x.L.text, auto: x.L.auto, __inherit: x}))
          );
          slice.forEach((x) => forcedOld.add(x.i));
          i += slice.length - 1;
          found = true;
          break;
        }
        if (!want.startsWith(acc)) break;
      }
    }
  }

  const pools = new Map();
  for (const item of old) {
    const key = normText(item.L.text);
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key).push(item);
  }

  const occupied = occupiedSlots();
  const claimed = new Set();
  const nextFree = (part) => {
    const p = slugPart(part);
    if (!occupied.has(p)) occupied.set(p, new Set());
    const used = occupied.get(p);
    let n = 1;
    while (used.has(n)) n++;
    used.add(n);
    return n;
  };

  let preserved = 0;
  let preservedRecorded = 0;
  let created = 0;
  const merged = prepared.map((raw, newIndex) => {
    const part = cleanPart(raw.part);
    const partSlug = slugPart(part);
    if (raw.__inherit) {
      const hit = raw.__inherit;
      claimed.add(hit.i);
      preserved++;
      if (hit.recorded) preservedRecorded++;
      return {
        part,
        text: String(raw.text).trim(),
        n: hit.L.n,
        ...(hit.L.takePart !== partSlug ? {takePart: hit.L.takePart} : {}),
        ...((raw.auto || hit.L.auto) ? {auto: true} : {}),
      };
    }
    const key = normText(raw.text);
    const candidates = (pools.get(key) ?? []).filter((x) => !claimed.has(x.i));
    candidates.sort((a, b) => {
      const aPart = a.L.part === part ? 1 : 0;
      const bPart = b.L.part === part ? 1 : 0;
      return bPart - aPart || Number(b.recorded) - Number(a.recorded) || Math.abs(a.i - newIndex) - Math.abs(b.i - newIndex);
    });
    const hit = candidates[0];
    if (hit) {
      claimed.add(hit.i);
      preserved++;
      if (hit.recorded) preservedRecorded++;
      return {
        part,
        text: String(raw.text).trim(),
        n: hit.L.n,
        ...(hit.L.takePart !== partSlug ? {takePart: hit.L.takePart} : {}),
        ...((raw.auto || hit.L.auto) ? {auto: true} : {}),
      };
    }

    const explicitN = Number(raw.n);
    const explicitPart = slugPart(raw.takePart ?? part);
    const canUseExplicit =
      Number.isInteger(explicitN) && explicitN > 0 && !(occupied.get(explicitPart)?.has(explicitN));
    const n = canUseExplicit ? explicitN : nextFree(part);
    if (canUseExplicit) {
      if (!occupied.has(explicitPart)) occupied.set(explicitPart, new Set());
      occupied.get(explicitPart).add(n);
    }
    created++;
    return {
      part,
      text: String(raw.text).trim(),
      n,
      ...(explicitPart !== partSlug ? {takePart: explicitPart} : {}),
      ...(raw.auto ? {auto: true} : {}),
    };
  });

  const removed = old.filter((x) => !claimed.has(x.i));
  return {
    flat: merged,
    stats: {
      preserved,
      preservedRecorded,
      created,
      removed: removed.length,
      removedRecorded: removed.filter((x) => x.recorded).length,
    },
  };
};
const durCache = new Map();

// single-take recordings from the old layout become take 1
const migrateLegacy = () => {
  for (const L of lines) {
    if (fs.existsSync(L.raw) && !fs.existsSync(rawTake(L, 1))) {
      fs.mkdirSync(L.dir, {recursive: true});
      fs.copyFileSync(L.raw, rawTake(L, 1));
      if (fs.existsSync(L.clean)) fs.copyFileSync(L.clean, cleanTake(L, 1));
      if (selected[selKey(L)] == null) selected[selKey(L)] = 1;
    }
  }
};

// pre-projects layouts kept script/takes/out in the app root — move them into
// projects/default the first time so nothing is lost when projects arrive
const migrateOldLayout = () => {
  if (fs.existsSync(PROJECTS_DIR)) return;
  const hadOld = ['script.json', 'takes', 'out'].some((n) => fs.existsSync(path.join(WORK, n)));
  const dest = path.join(PROJECTS_DIR, 'default');
  fs.mkdirSync(dest, {recursive: true});
  if (hadOld) {
    // the old export dir was "out"; it becomes "final" per project
    for (const [from, to] of [['script.json', 'script.json'], ['takes', 'takes'], ['out', 'final']]) {
      const src = path.join(WORK, from);
      if (fs.existsSync(src)) fs.renameSync(src, path.join(dest, to));
    }
  }
};

// switch the whole app to a project: repoint paths and reload its state
const loadProject = (name) => {
  setProjectPaths(name);
  // a project finalized under the old "out" name gets its folder renamed
  const oldOut = path.join(ROOT, 'out');
  if (fs.existsSync(oldOut) && !fs.existsSync(OUT_DIR)) fs.renameSync(oldOut, OUT_DIR);
  fs.mkdirSync(TAKES_DIR, {recursive: true});
  lines = [];
  loadScriptFile();
  try {
    selected = JSON.parse(fs.readFileSync(SEL_FILE, 'utf8'));
  } catch {
    selected = {};
  }
  status.clear();
  doneInfo.clear();
  latestJob.clear();
  durCache.clear();
  migrateLegacy();
};

// ---- helpers ----
const run = (cmd, args) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd, args, {stdio: ['ignore', 'pipe', 'pipe']});
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) =>
      code === 0 ? resolve(err) : reject(new Error(`${path.basename(cmd)} exit ${code}\n${err.slice(-600)}`))
    );
    p.on('error', reject);
  });

const ffprobeDuration = (file) => {
  const r = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
    {encoding: 'utf8'}
  );
  return Number(r.stdout.trim());
};

// ---- take measurement ----
// Reading the WAV here rather than shelling out to ffmpeg: takes are a few
// seconds of 16-bit mono, and the numbers we need are ones volumedetect and
// loudnorm will not give us — a speech level that stays honest on a two-second
// line, and a tonal shape to compare takes against each other.

const readMono16 = (file) => {
  const b = fs.readFileSync(file);
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE')
    throw new Error(`${path.basename(file)} is not a WAV`);
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= b.length) {
    const id = b.toString('latin1', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ')
      fmt = {tag: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14)};
    else if (id === 'data') {
      data = b.subarray(body, Math.min(b.length, body + size));
      break;
    }
    pos = body + size + (size & 1); // chunks are word aligned
  }
  if (!fmt || !data) throw new Error(`${path.basename(file)} has no fmt/data chunk`);
  // 16-bit for captures and exports, 32-bit float for the staged intermediates
  const float = fmt.tag === 3 && fmt.bits === 32;
  if (!float && fmt.bits !== 16) throw new Error(`${path.basename(file)} is ${fmt.bits}-bit, expected 16 or 32f`);
  const width = float ? 4 : 2;
  const ch = Math.max(1, fmt.channels);
  const n = Math.floor(data.length / width / ch);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < ch; c++) {
      const at = (i * ch + c) * width;
      s += float ? data.readFloatLE(at) : data.readInt16LE(at) / 32768;
    }
    pcm[i] = s / ch;
  }
  return {pcm, rate: fmt.rate};
};

const GATE_DB = 20; // windows this far under the loudest are silence, not speech
const WIN_SEC = 0.02;
const dbOf = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);

// RMS per 20 ms window, plus the gate threshold that separates speech from the
// trimmed edges and the gaps between words.
const windowRms = (pcm, rate) => {
  const win = Math.max(1, Math.round(rate * WIN_SEC));
  const nw = Math.floor(pcm.length / win);
  const rms = new Float64Array(nw);
  let loudest = 0;
  for (let w = 0; w < nw; w++) {
    let acc = 0;
    for (let i = w * win; i < (w + 1) * win; i++) acc += pcm[i] * pcm[i];
    rms[w] = Math.sqrt(acc / win);
    if (rms[w] > loudest) loudest = rms[w];
  }
  return {rms, win, gate: loudest * Math.pow(10, -GATE_DB / 20)};
};

// Gated speech level in dBFS. Deliberately not integrated LUFS: BS.1770 gating
// wants three seconds of material and a good third of these takes are shorter
// than that, so the standard measurement would be least trustworthy on exactly
// the short lines that drift the most.
const measureTake = (file, withTone = false) => {
  const {pcm, rate} = readMono16(file);
  const {rms, gate} = windowRms(pcm, rate);
  if (!rms.length) return {level: -Infinity, peak: -Infinity, floor: -Infinity, sec: 0, bands: null};
  let acc = 0;
  let n = 0;
  for (const r of rms) if (r > gate) { acc += r * r; n++; }
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  const quiet = Array.from(rms).sort((a, b) => a - b);
  return {
    level: n ? dbOf(Math.sqrt(acc / n)) : -Infinity,
    peak: dbOf(peak),
    floor: dbOf(quiet[Math.floor(quiet.length * 0.1)]),
    sec: pcm.length / rate,
    bands: withTone ? toneOf(pcm, rate) : null,
  };
};

// ---- tonal shape ----
// Eight octave-ish bands, held as levels relative to the take's own average, so
// the shape says how a take is coloured without saying how loud it was.
const BANDS = [[100, 200], [200, 400], [400, 800], [800, 1600], [1600, 3200], [3200, 6400], [6400, 10000], [10000, 16000]];
const BAND_HZ = BANDS.map(([lo, hi]) => Math.round(Math.sqrt(lo * hi)));
const BAND_LABEL = ['100', '200', '400', '800', '1k6', '3k2', '6k4', '10k'];
const TONE_N = 2048; // 43 ms at 48 kHz, 23 Hz per bin — resolves the lowest band
// About a second of actual speech. Under that a take has not said enough for
// its band average to describe a voice rather than a word: "Zero." is one
// syllable, and its spectrum is that syllable's, not the microphone's. Such
// takes get their level matched like any other and their tone left alone,
// which is the only honest thing to do with a measurement you cannot make.
const TONE_MIN_FRAMES = 48;

// iterative radix-2 FFT, in place
const fft = (re, im) => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const ar = re[i + k];
        const ai = im[i + k];
        const xr = re[i + k + half];
        const xi = im[i + k + half];
        const br = xr * cr - xi * ci;
        const bi = xr * ci + xi * cr;
        re[i + k] = ar + br;
        im[i + k] = ai + bi;
        re[i + k + half] = ar - br;
        im[i + k + half] = ai - bi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
};

const toneOf = (pcm, rate) => {
  const hop = TONE_N >> 1;
  const w = new Float64Array(TONE_N);
  for (let i = 0; i < TONE_N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / TONE_N);
  const frames = [];
  let loudest = 0;
  for (let s = 0; s + TONE_N <= pcm.length; s += hop) {
    let acc = 0;
    for (let i = 0; i < TONE_N; i++) acc += pcm[s + i] * pcm[s + i];
    const r = Math.sqrt(acc / TONE_N);
    if (r > loudest) loudest = r;
    frames.push({s, r});
  }
  if (!frames.length) return null;
  const gate = loudest * Math.pow(10, -GATE_DB / 20);
  const psd = new Float64Array(TONE_N / 2 + 1);
  const re = new Float64Array(TONE_N);
  const im = new Float64Array(TONE_N);
  let used = 0;
  for (const f of frames) {
    if (f.r <= gate) continue; // gaps between words carry no timbre
    for (let i = 0; i < TONE_N; i++) {
      re[i] = pcm[f.s + i] * w[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= TONE_N / 2; k++) psd[k] += re[k] * re[k] + im[k] * im[k];
    used++;
  }
  if (used < TONE_MIN_FRAMES) return null;
  const bands = BANDS.map(([lo, hi]) => {
    const k0 = Math.max(1, Math.ceil((lo * TONE_N) / rate));
    const k1 = Math.min(TONE_N / 2, Math.floor((Math.min(hi, rate / 2) * TONE_N) / rate));
    if (k1 < k0) return NaN;
    let acc = 0;
    for (let k = k0; k <= k1; k++) acc += psd[k];
    return 10 * Math.log10(Math.max(acc / (k1 - k0 + 1) / used, 1e-20));
  });
  const valid = bands.filter(Number.isFinite);
  if (!valid.length) return null;
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  return bands.map((b) => (Number.isFinite(b) ? b - mean : NaN));
};

// How far this take has to move to sit at the anchor. Clamped, because a lift
// larger than ANCHOR_MAX_DB means the take is broken rather than quiet and all
// the gain would do is raise its noise floor into the mix.
// A take that cannot be measured is still a take. Failing to read it means
// leaving the level alone, never losing the recording.
const anchorGain = (file) => {
  try {
    const m = measureTake(file);
    if (!Number.isFinite(m.level) || m.level <= DEAD_DBFS) return 0;
    return Math.max(-ANCHOR_MAX_DB, Math.min(ANCHOR_MAX_DB, ANCHOR_DBFS - m.level));
  } catch {
    return 0;
  }
};

// ---- consistency across the read ----
// Anchoring fixes a take against a fixed number. This fixes takes against each
// other, which is the part you actually hear: a sentence is never wrong on its
// own, only wrong next to the one before it.

const DRIFT_WINDOW = 7; // takes either side; the baseline is the local house level
const TONE_CLAMP = 4;   // dB per band. Past this a take is not mismatched, it is a different recording
const BELL_SCALE = 0.7; // octave-wide bells at octave spacing overlap, so each asks for less than it wants
const OUTLIER_DB = 4;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const median = (v) => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};
const rollingMedian = (v, w) =>
  v.map((_, i) => median(v.slice(Math.max(0, i - w), i + w + 1)));

// Split each take's level into slow drift and per-take deviation, and correct
// them separately.
//
//   base[i]  rolling median of the level, i.e. how loud this passage sits
//   gain[i]  (target - base[i]) + a*(base[i] - level[i])
//
// At a=0 only the drift is removed: a section recorded on a different day is
// brought into line while every deliberate emphasis inside it survives intact.
// At a=1 every take lands on the target. The default sits near the top because
// the spread that actually turns up in practice is capture gain and microphone
// distance, not performance -- a reader does not intend seven decibels of
// sentence-to-sentence variation.
//
// Tone is matched against the median of the whole read rather than a rolling
// window. One video wants one timbre, and a rolling baseline would obligingly
// follow the very drift we are here to remove.
//
// The tone default is deliberately gentler than the level default, and clamped.
// Part of a take's band shape is the recording and part is simply the sentence:
// a line with four sibilants really does carry more 10 kHz than one with none,
// and pulling that toward the median dulls the line rather than matching the
// microphone. At half strength into a 4 dB clamp the worst that costs is about
// 2 dB on the brightest sentences, which buys a visibly tighter read.
const planConsistency = (takes, s) => {
  const levels = takes.map((t) => t.level);
  const base = rollingMedian(levels, DRIFT_WINDOW);
  const target = median(levels);
  const toneBase = BANDS.map((_, b) => median(takes.map((t) => t.bands?.[b])));
  return takes.map((t, i) => {
    const dev = t.level - base[i];
    const gain = Number.isFinite(t.level) ? target - base[i] + s.level * (base[i] - t.level) : 0;
    const eq = BANDS.map((_, b) => {
      const v = t.bands?.[b];
      if (!Number.isFinite(v) || !Number.isFinite(toneBase[b])) return 0;
      return clamp(-s.tone * (v - toneBase[b]), -TONE_CLAMP, TONE_CLAMP);
    });
    const toneDev = BANDS.map((_, b) => (Number.isFinite(t.bands?.[b]) ? t.bands[b] - toneBase[b] : 0));
    const worst = toneDev.reduce((a, v, b) => (Math.abs(v) > Math.abs(toneDev[a]) ? b : a), 0);
    // Hitting the clamp is the honest signal that this take is not merely
    // coloured differently but recorded differently, and no EQ was going to
    // talk it into the read.
    return {gain, eq, dev, toneDev, worst, clamped: Math.abs(s.tone * toneDev[worst]) > TONE_CLAMP};
  });
};

// What is still out of line once the corrections have been applied. Measured on
// the exported audio, never predicted from the plan.
//
// Level only. Per-take tonal deviation looked like the obvious second test and
// is not one: a take's band levels are dominated by which phonemes it happens
// to contain, so a short line full of /s/ reads as 4 dB bright at 10 kHz no
// matter how it was recorded. Flagging on it picks out sentences by their
// wording, which tells you nothing you can act on -- you cannot re-record your
// way out of the word "assist". Tone is reported for every take, and flagged
// only where the correction hit the clamp.
const residualsOf = (after) => {
  const base = rollingMedian(after.map((t) => t.level), DRIFT_WINDOW);
  const toneBase = BANDS.map((_, b) => median(after.map((t) => t.bands?.[b])));
  return after.map((t, i) => {
    const dev = t.level - base[i];
    const toneDev = BANDS.map((_, b) => (Number.isFinite(t.bands?.[b]) ? t.bands[b] - toneBase[b] : 0));
    const worst = toneDev.reduce((a, v, b) => (Math.abs(v) > Math.abs(toneDev[a]) ? b : a), 0);
    return {dev, toneDev, worst, flagged: Math.abs(dev) > OUTLIER_DB};
  });
};

// Corrective EQ as peaking bells. Not an FIR match: a bell chain adds no
// latency, so a take comes out exactly as long as it went in and the manifest
// timings stay true.
const buildMatchEq = (eq) =>
  eq
    .map((g, b) => (Math.abs(g) < 0.3 ? null : `equalizer=f=${BAND_HZ[b]}:t=o:w=1:g=${(g * BELL_SCALE).toFixed(2)}`))
    .filter(Boolean)
    .join(',');

const listMics = () => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], {
    encoding: 'utf8',
  });
  const mics = [];
  for (const line of (r.stderr ?? '').split('\n')) {
    const m = line.match(/"(.+)"\s+\(audio\)/);
    if (m) mics.push(m[1]);
  }
  return mics;
};

const loadCfg = () => {
  try {
    return JSON.parse(fs.readFileSync(CFG, 'utf8'));
  } catch {
    return {};
  }
};

// ---- state ----
const cfg = loadCfg();
let device = cfg.device ?? null;
let settings = {...DEFAULTS, ...(cfg.settings ?? {})};
// preserve any other keys (activeProject) written elsewhere
const saveCfg = () => {
  const c = loadCfg();
  c.device = device;
  c.settings = settings;
  writeJsonAtomic(CFG, c);
};
let recIdx = null;
let recProc = null;
let recStart = 0;
let finalizing = false;
let finalizeTask = null;
let finalMsg = '';

// A microphone muted on the device keeps streaming: Windows still reports it
// unmuted and at volume, ffmpeg still writes a file of the right length, and
// every sample in it is zero. Nothing upstream of the samples can tell you, so
// the level is the only honest signal and the studio has to show it. A muted
// capture peaks at -90 dBFS (one bit of dither); a live microphone in a silent
// room still peaks near -65. The line between them is wide, so put it well
// clear of both rather than anywhere near a judgement about "quiet".
const NO_SIGNAL_DBFS = -80;
const MIC_CHECK_SEC = 1.2;
let recLevel = null;   // live peak dBFS while recording, null when not
let micStatus = null;  // {peak, ok, device, at} from the last standalone check
let micChecking = false;

// Peak level of whatever the device is producing right now. Runs on boot, on a
// device change, and on demand, so a muted microphone is visible before a take
// is read rather than after.
const micCheck = async () => {
  if (!device || recProc || micChecking) return micStatus;
  micChecking = true;
  const probe = path.join(TMP_DIR, `miccheck-${Date.now()}.wav`);
  try {
    fs.mkdirSync(TMP_DIR, {recursive: true});
    await run('ffmpeg', [
      '-hide_banner', '-y', '-f', 'dshow', '-audio_buffer_size', '50',
      '-i', `audio=${device}`, '-t', String(MIC_CHECK_SEC), '-ar', '48000', '-ac', '1', probe,
    ]);
    const peak = measureTake(probe).peak;
    micStatus = {peak: Number.isFinite(peak) ? peak : -Infinity, ok: Number.isFinite(peak) && peak > NO_SIGNAL_DBFS, device, at: Date.now()};
  } catch (e) {
    // Failing to open the device is its own answer, and a different one from
    // silence: say so rather than reporting a mute that was never established.
    micStatus = {peak: null, ok: null, device, at: Date.now(), error: e.message.split('\n')[0]};
  } finally {
    fs.rmSync(probe, {force: true});
    micChecking = false;
  }
  return micStatus;
};

let jobSeq = 0;
const latestJob = new Map();
const status = new Map();
const doneInfo = new Map();
let queueTail = Promise.resolve();
let pendingJobs = 0;

const queueClean = (L, k) => {
  const key = selKey(L);
  const id = ++jobSeq;
  latestJob.set(key, id);
  status.set(key, 'cleaning');
  pendingJobs++;
  queueTail = queueTail.then(async () => {
    const job = path.join(TMP_DIR, `job-${id}`);
    try {
      fs.mkdirSync(job, {recursive: true});
      const take = path.join(job, 'take.wav');
      await run('ffmpeg', ['-hide_banner', '-y', '-i', rawTake(L, k), '-ar', '48000', '-ac', '1', take]);
      if (settings.noise > 0) {
        const dfArgs = ['-o', job, '-a', String(settings.noise)];
        if (settings.postfilter) dfArgs.push('--pf');
        await run(DF_EXE, [...dfArgs, take]); // overwrites take.wav in place
      }
      const clean = path.join(job, 'clean.wav');
      // measured on the denoised take, so the anchor reflects the voice rather
      // than whatever room noise the model just removed
      const lift = anchorGain(take);
      await run('ffmpeg', ['-hide_banner', '-y', '-i', take, '-af', buildFinish(settings, lift), clean]);
      // A take with no voice in it survives every stage above and arrives here
      // as a header with no samples: the trim at the end of the chain finds
      // nothing above its threshold and removes the lot. Adopting that file
      // would publish a silent take as a finished one — a ✓ on the line, a
      // player with nothing to play, and a duration of NaN that the page then
      // has to render. Refuse it here instead, and say what it means. The raw
      // recording is left where it is, so nothing is lost.
      const cleanSec = ffprobeDuration(clean);
      if (!Number.isFinite(cleanSec) || cleanSec <= 0)
        throw new Error('take is silent — nothing survived the finishing chain; check the microphone is not muted');
      // the take may have been deleted while this job was in the queue
      if (latestJob.get(key) === id && fs.existsSync(rawTake(L, k))) {
        fs.copyFileSync(clean, cleanTake(L, k));
        durCache.set(`${key}:${k}`, ffprobeDuration(cleanTake(L, k)));
        // the freshest take becomes the selected one
        selected[key] = k;
        saveSel();
        fs.copyFileSync(clean, L.clean);
        let peak = '?';
        try {
          peak = measureTake(L.clean).peak.toFixed(1);
        } catch {} // the audio is written and good; only the readout is missing
        doneInfo.set(key, {sec: ffprobeDuration(L.clean), peak, lift});
        status.set(key, 'done');
      }
    } catch (e) {
      if (latestJob.get(key) === id) status.set(key, `error: ${e.message.split('\n')[0]}`);
    } finally {
      pendingJobs--;
      fs.rmSync(job, {recursive: true, force: true});
    }
  });
};

const startRec = (idx) => {
  if (recProc || finalizing) return false;
  const L = lines[idx];
  if (!L) return false;
  const ks = takesOf(L);
  const k = ks.length ? ks[ks.length - 1] + 1 : 1;
  fs.mkdirSync(L.dir, {recursive: true});
  recIdx = idx;
  recStart = Date.now();
  recLevel = null;
  const out = rawTake(L, k);
  // Two outputs off one capture: the take itself, and a meter. The meter costs
  // nothing (it encodes to null) and it is the only way to see a dead
  // microphone while there is still time to do something about it.
  //
  // The levels have to come back on stderr. Sending them to stdout instead
  // looks tidier but ffmpeg block-buffers a stdout pipe, so the whole run
  // arrives in one flush when the process exits — a meter that reports the
  // take only once it is over. ffmpeg's log is flushed as it goes.
  const proc = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-y', '-f', 'dshow', '-audio_buffer_size', '50', '-i', `audio=${device}`,
      '-ar', '48000', '-ac', '1', out,
      '-af', 'astats=metadata=1:reset=1:length=0.2,ametadata=print:key=lavfi.astats.Overall.Peak_level',
      '-f', 'null', '-',
    ],
    {stdio: ['pipe', 'ignore', 'pipe']}
  );
  recProc = proc;
  let err = '';
  let finished = false;
  proc.stderr.on('data', (d) => {
    const s = String(d);
    const hits = s.match(/Peak_level=(-?[\d.]+|-?inf)/gi);
    if (hits) {
      const v = Number(hits[hits.length - 1].split('=')[1]);
      recLevel = Number.isFinite(v) ? v : -Infinity;
    }
    // The meter talks continuously, and a take can run for minutes. Keep a
    // bounded tail of everything that is not meter chatter, so whatever
    // explains a failed capture is still there to read at the end.
    const rest = s
      .split(/\r?\n/)
      .filter((ln) => ln.trim() && !/astats|ametadata|Peak_level|^frame:\s*\d/i.test(ln))
      .join('\n');
    if (rest) err = (err + rest + '\n').slice(-4000);
  });
  const finishCapture = (spawnError = null) => {
    if (finished) return;
    finished = true;
    if (recProc === proc) recProc = null;
    if (recIdx === idx) recIdx = null;
    recLevel = null;
    const duration = fs.existsSync(out) ? ffprobeDuration(out) : 0;
    if (!spawnError && Number.isFinite(duration) && duration > 0.3) {
      // The take that was just read is a better mic check than any probe, so
      // let it stand in for one. A muted microphone therefore stays flagged
      // between takes instead of going quiet again until someone asks.
      try {
        const peak = measureTake(out).peak;
        micStatus = {peak: Number.isFinite(peak) ? peak : -Infinity, ok: Number.isFinite(peak) && peak > NO_SIGNAL_DBFS, device, at: Date.now()};
      } catch {} // an unreadable take is the cleaning job's problem, not the meter's
      queueClean(L, k);
    } else {
      fs.rmSync(out, {force: true});
      const detail = String(spawnError?.message ?? err)
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-2)
        .join(' ')
        .slice(-260);
      status.set(selKey(L), `error: capture failed${detail ? ` — ${detail}` : ''}`);
    }
  };
  proc.on('error', (e) => finishCapture(e));
  proc.on('close', () => finishCapture());
  return true;
};

const stopRec = () => {
  if (!recProc) return false;
  try {
    if (recProc.stdin?.writable) recProc.stdin.write('q');
    else recProc.kill('SIGINT');
    return true;
  } catch (e) {
    const L = recIdx == null ? null : lines[recIdx];
    if (L) status.set(selKey(L), `error: could not stop recorder — ${e.message}`);
    return false;
  }
};

// -1.0 dBFS. A ceiling to catch a stray plosive, not a mix stage: with the
// takes levelled against each other almost nothing should reach it, and if a
// lot of clips do, the report says so.
const LIMIT_CEILING = 0.891;

const spreadOf = (v) => {
  const f = v.filter(Number.isFinite);
  if (!f.length) return {min: NaN, max: NaN, spread: NaN, sd: NaN};
  const mean = f.reduce((a, b) => a + b, 0) / f.length;
  return {
    min: Math.min(...f),
    max: Math.max(...f),
    spread: Math.max(...f) - Math.min(...f),
    sd: Math.sqrt(f.reduce((a, x) => a + (x - mean) ** 2, 0) / f.length),
  };
};

const finalize = async () => {
  finalizing = true;
  finalMsg = 'waiting for background cleaning…';
  await queueTail;

  const takes = [];
  for (let i = 0; i < lines.length; i++) {
    finalMsg = `measuring ${i + 1}/${lines.length}…`;
    try {
      takes.push(measureTake(lines[i].clean, true));
    } catch {
      takes.push({level: -Infinity, peak: -Infinity, floor: -Infinity, sec: 0, bands: null});
    }
  }

  // A silent take cannot be levelled, and lifting it only raises its noise
  // floor into the mix. Say which lines they are and stop, rather than quietly
  // exporting a hole in the voiceover.
  const dead = takes.map((t, i) => i).filter((i) => !Number.isFinite(takes[i].level) || takes[i].level <= DEAD_DBFS);
  if (dead.length)
    throw new Error(
      `${dead.length} take(s) have no signal — re-record: ` +
        dead.slice(0, 4).map((i) => `line ${i + 1} "${lines[i].text.slice(0, 32)}"`).join(', ') +
        (dead.length > 4 ? `, +${dead.length - 4} more` : '')
    );

  const plan = planConsistency(takes, settings);

  // Correct first, then measure, then set the one gain that puts the read on
  // target. The corrections change the loudness of the read by an amount no
  // arithmetic on the old measurement can predict: BS.1770 gating drops
  // anything more than 10 LU under the mean, so on a read whose takes came in
  // 14 dB apart the "before" number describes only the loud half, while the
  // corrected read is uniform and nothing gets gated at all. Float32 in
  // between, so a take that has been lifted cannot clip on its way through.
  fs.mkdirSync(TMP_DIR, {recursive: true});
  const stage = [];
  for (let i = 0; i < lines.length; i++) {
    finalMsg = `matching ${i + 1}/${lines.length}…`;
    const tmp = path.join(TMP_DIR, `s${String(i + 1).padStart(3, '0')}.wav`);
    const af = [`volume=${plan[i].gain.toFixed(3)}dB`, settings.tone > 0 ? buildMatchEq(plan[i].eq) : '']
      .filter(Boolean)
      .join(',');
    await run('ffmpeg', ['-hide_banner', '-y', '-i', lines[i].clean, '-af', af, '-c:a', 'pcm_f32le', tmp]);
    stage.push(tmp);
  }

  finalMsg = 'measuring loudness across the whole read…';
  const listFile = path.join(TMP_DIR, 'concat.txt');
  fs.writeFileSync(listFile, stage.map((f) => `file '${f.replace(/\\/g, '/')}'`).join('\n'));
  const res = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-f', 'concat', '-safe', '0', '-i', listFile, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'],
    {encoding: 'utf8'}
  );
  const m = (res.stderr ?? '').match(/"input_i"\s*:\s*"(-?[\d.]+)"/);
  if (!m) throw new Error('could not measure loudness');
  const globalDb = settings.lufs - Number(m[1]);

  // Build the complete export away from final/. A failed ffmpeg process or a
  // closed app therefore leaves the last good export untouched.
  const buildOut = path.join(ROOT, '.final-building');
  const previousOut = path.join(ROOT, '.final-previous');
  fs.rmSync(buildOut, {recursive: true, force: true});
  fs.mkdirSync(buildOut, {recursive: true});
  const manifest = [];
  for (let i = 0; i < lines.length; i++) {
    finalMsg = `levelling ${i + 1}/${lines.length}…`;
    const id = String(i + 1).padStart(3, '0');
    const out = path.join(buildOut, `${id}.wav`);
    await run('ffmpeg', [
      '-hide_banner', '-y',
      '-i', stage[i],
      '-af', `volume=${globalDb.toFixed(3)}dB,alimiter=limit=${LIMIT_CEILING}:level=disabled`,
      '-c:a', 'pcm_s16le',
      out,
    ]);
    manifest.push({src: `${id}.wav`, part: lines[i].part, text: lines[i].text, sec: Number(ffprobeDuration(out).toFixed(3))});
  }
  fs.writeFileSync(path.join(buildOut, 'vo-manifest.json'), JSON.stringify(manifest, null, 2));

  // How hard the limiter had to work, read off the staged audio before it is
  // thrown away. Counting clips that merely touch the ceiling says nothing --
  // at -16 LUFS most of them will -- whereas the depth says whether it is
  // catching plosives or flattening the read.
  const limitDepth = stage.map((f) => {
    try {
      return Math.max(0, measureTake(f).peak + globalDb - dbOf(LIMIT_CEILING));
    } catch {
      return 0;
    }
  });
  fs.rmSync(TMP_DIR, {recursive: true, force: true});

  // Measure what was actually written rather than trusting the plan, and keep
  // the numbers next to the audio. The flagged lines are the useful part: a
  // take that is still off after correction is one to re-record, not to EQ.
  finalMsg = 'verifying…';
  const after = manifest.map((e) => measureTake(path.join(buildOut, e.src), true));
  const resid = residualsOf(after);
  const before = spreadOf(takes.map((t) => t.level));
  const now = spreadOf(after.map((t) => t.level));
  const touched = limitDepth.filter((d) => d > 0.05).sort((a, b) => a - b);
  const limMedian = touched.length ? touched[touched.length >> 1] : 0;
  const limMax = touched.length ? touched[touched.length - 1] : 0;
  const flagged = resid.map((r, i) => ({r, i})).filter((x) => x.r.flagged || plan[x.i].clamped);
  // how far apart the takes sit tonally, averaged over the bands
  const toneSd = (set) => {
    const per = BANDS.map((_, b) => spreadOf(set.map((t) => t.bands?.[b])).sd).filter(Number.isFinite);
    return per.length ? per.reduce((a, b) => a + b, 0) / per.length : NaN;
  };

  fs.writeFileSync(
    path.join(buildOut, 'consistency.json'),
    JSON.stringify(
      {
        target: settings.lufs,
        levelMatch: settings.level,
        toneMatch: settings.tone,
        levelSpreadBefore: Number(before.spread.toFixed(2)),
        levelSpreadAfter: Number(now.spread.toFixed(2)),
        levelSdBefore: Number(before.sd.toFixed(2)),
        levelSdAfter: Number(now.sd.toFixed(2)),
        toneSdBefore: Number(toneSd(takes).toFixed(2)),
        toneSdAfter: Number(toneSd(after).toFixed(2)),
        limiterTouched: touched.length,
        limiterMedianDb: Number(limMedian.toFixed(2)),
        limiterMaxDb: Number(limMax.toFixed(2)),
        globalGainDb: Number(globalDb.toFixed(2)),
        bands: BAND_LABEL,
        takes: manifest.map((e, i) => ({
          src: e.src,
          text: e.text,
          levelBefore: Number(takes[i].level.toFixed(2)),
          levelAfter: Number(after[i].level.toFixed(2)),
          gain: Number(plan[i].gain.toFixed(2)),
          eq: plan[i].eq.map((g) => Number(g.toFixed(2))),
          // deviation from the read, as exported — this is what "flagged" means
          levelDev: Number(resid[i].dev.toFixed(2)),
          limiterDb: Number(limitDepth[i].toFixed(2)),
          worstBand: after[i].bands ? BAND_LABEL[resid[i].worst] : null,
          worstBandDev: after[i].bands ? Number(resid[i].toneDev[resid[i].worst].toFixed(2)) : null,
          flagged: resid[i].flagged || plan[i].clamped,
          why: resid[i].flagged ? 'level' : plan[i].clamped ? 'tone clamped' : '',
        })),
      },
      null,
      2
    )
  );

  // Publish atomically enough for a local Windows project: the previous final
  // set is moved aside only after the new one has been fully measured and its
  // reports written. If the second rename fails, restore the old set.
  fs.rmSync(previousOut, {recursive: true, force: true});
  const hadPrevious = fs.existsSync(OUT_DIR);
  if (hadPrevious) fs.renameSync(OUT_DIR, previousOut);
  try {
    fs.renameSync(buildOut, OUT_DIR);
  } catch (error) {
    if (hadPrevious && fs.existsSync(previousOut) && !fs.existsSync(OUT_DIR)) fs.renameSync(previousOut, OUT_DIR);
    throw error;
  }
  fs.rmSync(previousOut, {recursive: true, force: true});

  const total = manifest.reduce((s, x) => s + x.sec, 0);
  finalMsg =
    `done. ${manifest.length} clips in final/ (${(total / 60).toFixed(1)} min). ` +
    `Level spread ${before.spread.toFixed(1)} → ${now.spread.toFixed(1)} dB, ` +
    `tone ±${toneSd(takes).toFixed(1)} → ±${toneSd(after).toFixed(1)} dB. ` +
    `Limiter on ${touched.length} clip(s), median ${limMedian.toFixed(1)} dB, max ${limMax.toFixed(1)} dB. ` +
    (flagged.length
      ? `${flagged.length} take(s) still off the read — see consistency.json: ` +
        flagged.slice(0, 3).map(({i}) => `line ${i + 1}`).join(', ') +
        (flagged.length > 3 ? `, +${flagged.length - 3} more` : '')
      : 'nothing flagged.');
  finalizing = false;
};

// ---- liveness ----
// Each open studio holds an EventSource. Closing the tab drops that connection
// immediately and reliably, even from a hidden tab — a polling heartbeat cannot
// tell "closed" from "backgrounded", because browsers throttle timers to about
// once a minute in tabs you are not looking at.
//
// This matters because the page is baked into the process at startup: a server
// left running after the tab closed keeps the port, so the next launch decides
// a studio is already open and reopens the stale one. Closing the window is how
// people quit, so that has to actually quit.
const clients = new Set();
const KEEP_ALIVE = process.argv.includes('--keep-alive');
// Two independent signals have to agree that the window is gone, because
// either one alone gets this wrong. A dropped stream is not proof: proxies,
// tab discarding and sleep all sever it while the page is alive and well, and
// killing the server under a live page looks exactly like the app being
// broken. Silence is not proof either: browsers throttle a hidden tab's timers
// to about once a minute, so a slow poll is normal. An open stream OR a recent
// request means somebody is still there.
const QUIET_MS = 60000;
let lastRequestAt = Date.now();
let idleTimer = null;

const tryShutdown = () => {
  idleTimer = null;
  if (KEEP_ALIVE || clients.size) return;
  const quietFor = Date.now() - lastRequestAt;
  if (quietFor < QUIET_MS) {
    idleTimer = setTimeout(tryShutdown, QUIET_MS - quietFor);
    return;
  }
  // A tab closed mid-take: keep what was captured instead of dropping it, then
  // wait for the cleaning queue to drain before going.
  if (recIdx != null) stopRec();
  if (recIdx != null || finalizing || pendingJobs > 0) {
    idleTimer = setTimeout(tryShutdown, 1000);
    return;
  }
  console.log(`no studio open and quiet for ${Math.round(quietFor / 1000)}s, shutting down.`);
  server.close();
  process.exit(0);
};

const scheduleShutdown = () => {
  if (KEEP_ALIVE || clients.size) return;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(tryShutdown, QUIET_MS);
};

// ---- HTTP ----
const json = (res, obj, code = 200) => {
  res.writeHead(code, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(obj));
};

const server = http.createServer((req, res) => {
  // This app can record, overwrite selections and move audio files. Treat its
  // HTTP surface like a privileged local control plane, even inside Electron.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
  if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) {
    return json(res, {error: 'invalid host'}, 403);
  }
  if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-vo-studio-token'] !== REQUEST_TOKEN) {
    return json(res, {error: 'invalid request token'}, 403);
  }
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > 5 * 1024 * 1024) {
    req.resume();
    return json(res, {error: 'request body is too large'}, 413);
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;
  lastRequestAt = Date.now();

  if (p === '/') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    return res.end(HTML);
  }

  if (p === '/api/health') {
    return json(res, {ok: true, version: APP_VERSION, pid: process.pid, work: WORK, project: PROJECT});
  }

  if (p === '/api/alive') {
    res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
    res.write('retry: 1000\n\n');
    clients.add(res);
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    // keeps the socket warm so an idle proxy or timeout cannot quietly drop it
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
      scheduleShutdown();
    });
    return;
  }

  if (p === '/api/state') {
    return json(res, {
      version: APP_VERSION,
      device,
      mics: device ? undefined : listMics(),
      df: Boolean(DF_EXE),
      settings,
      project: PROJECT,
      projects: listProjects(),
      recording: recIdx,
      recSec: recIdx != null ? (Date.now() - recStart) / 1000 : 0,
      // -Infinity is not JSON; a level that low is "nothing at all" anyway.
      recLevel: Number.isFinite(recLevel) ? recLevel : recLevel === null ? null : -99,
      micStatus: micStatus && {
        ok: micStatus.ok,
        peak: Number.isFinite(micStatus.peak) ? micStatus.peak : micStatus.peak === null ? null : -99,
        device: micStatus.device,
        error: micStatus.error ?? null,
        stale: micStatus.device !== device,
      },
      noSignalDb: NO_SIGNAL_DBFS,
      micChecking,
      pending: pendingJobs,
      finalizing,
      finalMsg,
      lines: lines.map((l, i) => {
        const ks = takesOf(l);
        const key = selKey(l);
        return {
          i,
          part: l.part,
          nn: l.nn,
          text: l.text,
          auto: l.auto,
          has: fs.existsSync(l.clean),
          st: status.get(key) ?? null,
          info: doneInfo.get(key) ?? null,
          sel: selected[key] ?? (ks.length ? ks[ks.length - 1] : null),
          takes: ks.map((k) => {
            const c = fs.existsSync(cleanTake(l, k));
            const dk = `${key}:${k}`;
            if (c && !durCache.has(dk)) durCache.set(dk, ffprobeDuration(cleanTake(l, k)));
            return {k, clean: c, sec: c ? durCache.get(dk) : null};
          }),
        };
      }),
    });
  }

  if (p === '/api/import' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      try {
        const text = JSON.parse(body).text ?? '';
        let flat;
        try {
          const asJson = JSON.parse(text);
          flat = Array.isArray(asJson) ? asJson : (asJson.parts ?? []).flatMap((q) => q.lines.map((t) => ({part: q.name, text: t})));
        } catch {
          flat = parseScriptText(text);
        }
        if (!flat.length) return json(res, {error: 'no narration lines found in that text'}, 400);
        const backup = backupProjectState('before-import');
        const merged = reconcileImport(flat);
        writeJsonAtomic(SCRIPT_FILE, merged.flat);
        lines = buildLines(merged.flat);
        status.clear();
        doneInfo.clear();
        latestJob.clear();
        durCache.clear();
        json(res, {
          ok: true,
          count: merged.flat.length,
          ...merged.stats,
          // Surfaced so a partial import cannot look like a clean one. It used
          // to report ok with no other signal, which reads as "your script is
          // short" rather than "the importer stopped early".
          stoppedAt: flat.stoppedAt ?? null,
          skippedLines: flat.skipped ?? 0,
          backup: backup ? path.relative(ROOT, backup) : null,
        });
      } catch (e) {
        json(res, {error: e.message}, 400);
      }
    });
    return;
  }

  if (p === '/api/settings' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const s = JSON.parse(body).settings ?? {};
      const num = (v, lo, hi, dflt) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : dflt);
      settings = {
        noise: num(s.noise, 0, 100, DEFAULTS.noise),
        postfilter: Boolean(s.postfilter),
        deess: num(s.deess, 0, 0.6, DEFAULTS.deess),
        presence: num(s.presence, 0, 5, DEFAULTS.presence),
        compress: Boolean(s.compress),
        lufs: num(s.lufs, -20, -13, DEFAULTS.lufs),
        level: num(s.level, 0, 1, DEFAULTS.level),
        tone: num(s.tone, 0, 1, DEFAULTS.tone),
      };
      saveCfg();
      json(res, {ok: true, settings});
    });
    return;
  }

  if (p === '/api/reclean' && req.method === 'POST') {
    if (finalizing) return json(res, {error: 'finalizing, try again in a moment'}, 409);
    let queued = 0;
    lines.forEach((l) => {
      const ks = takesOf(l);
      const k = selected[selKey(l)] ?? (ks.length ? ks[ks.length - 1] : null);
      if (k != null && fs.existsSync(rawTake(l, k))) {
        durCache.delete(`${selKey(l)}:${k}`);
        queueClean(l, k);
        queued++;
      }
    });
    return json(res, {ok: true, queued});
  }

  if (p === '/api/rename' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const {idx, text} = JSON.parse(body);
      const L = lines[idx];
      if (!L) return json(res, {error: 'no such entry'}, 400);
      const name = String(text ?? '').trim();
      if (!name) return json(res, {error: 'name cannot be empty'}, 400);
      L.text = name; // label only — the folder stays keyed by L.n
      writeJsonAtomic(SCRIPT_FILE, toFlat(lines));
      json(res, {ok: true});
    });
    return;
  }

  if (p === '/api/deltake' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const {idx, k} = JSON.parse(body);
      const L = lines[idx];
      if (!L) return json(res, {error: 'no such line'}, 400);
      if (recIdx === idx) return json(res, {error: 'stop the recording first'}, 409);
      const key = selKey(L);
      const trash = moveToTrash(`take-${L.takePart}-${L.nn}-${k}`, [rawTake(L, k), cleanTake(L, k)]);
      durCache.delete(`${key}:${k}`);
      const ks = takesOf(L);
      if (selected[key] === k) {
        // hand the selection to the newest remaining take
        const nk = ks.length ? ks[ks.length - 1] : null;
        if (nk != null && fs.existsSync(cleanTake(L, nk))) {
          selected[key] = nk;
          fs.copyFileSync(cleanTake(L, nk), L.clean);
        } else {
          delete selected[key];
          fs.rmSync(L.clean, {force: true});
        }
        saveSel();
        doneInfo.delete(key);
      }
      if (!ks.length) {
        fs.rmSync(L.clean, {force: true});
        fs.rmSync(L.dir, {recursive: true, force: true});
        status.delete(key);
        doneInfo.delete(key);
        // a scene recording with no takes left disappears from the list
        if (L.auto) {
          const flat = toFlat(lines.filter((x) => x !== L));
          writeJsonAtomic(SCRIPT_FILE, flat);
          lines = buildLines(flat);
          return json(res, {ok: true, left: 0, removedLine: true, trash});
        }
      }
      json(res, {ok: true, left: ks.length, trash});
    });
    return;
  }

  if (p === '/api/project' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const {name, create} = JSON.parse(body);
      const clean = slugProject(name);
      const exists = listProjects().includes(clean);
      if (!exists && !create) return json(res, {error: 'no such project'}, 400);
      if (exists && create) return json(res, {error: `a project called "${clean}" already exists`}, 409);
      loadProject(clean);
      const c = loadCfg();
      c.activeProject = clean;
      writeJsonAtomic(CFG, c);
      json(res, {ok: true, project: clean, count: lines.length});
    });
    return;
  }

  if (p === '/api/delline' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const {idx} = JSON.parse(body);
      const L = lines[idx];
      if (!L) return json(res, {error: 'no such entry'}, 400);
      if (recIdx === idx) return json(res, {error: 'stop the recording first'}, 409);
      const key = selKey(L);
      // Keep source audio recoverable even when the script entry is removed.
      const trash = moveToTrash(`line-${L.takePart}-${L.nn}`, [L.dir, L.clean]);
      delete selected[key];
      saveSel();
      status.delete(key);
      doneInfo.delete(key);
      latestJob.delete(key);
      const flat = toFlat(lines.filter((x) => x !== L));
      writeJsonAtomic(SCRIPT_FILE, flat);
      lines = buildLines(flat);
      json(res, {ok: true, count: lines.length, trash});
    });
    return;
  }

  if (p === '/api/select' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const {idx, k} = JSON.parse(body);
      const L = lines[idx];
      if (!L || !fs.existsSync(cleanTake(L, k))) return json(res, {error: 'that take is not ready yet'}, 400);
      selected[selKey(L)] = k;
      saveSel();
      fs.copyFileSync(cleanTake(L, k), L.clean);
      doneInfo.delete(selKey(L));
      json(res, {ok: true});
    });
    return;
  }

  if (p === '/api/addline' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const req_ = body ? JSON.parse(body) : {};
      const part = cleanPart(req_.part ?? (lines.length ? lines[lines.length - 1].part : 'Scene 1'));
      const flat = toFlat(lines);
      const used = occupiedSlots().get(slugPart(part)) ?? new Set();
      let n = 1;
      while (used.has(n)) n++;
      // Narration text makes a real line. Without it this is an unlabelled take
      // slot, which the teleprompter renders as a placeholder rather than words
      // to read out.
      const supplied = String(req_.text ?? '').trim();
      const text = supplied || `New narration line ${n}`;
      // Where the entry lands. Part names are labels, never sort keys, so a new
      // part has to be told where it goes: beforePart/afterPart bracket an
      // existing part's block. Otherwise a line joins the end of its own part's
      // block and a brand new part goes to the end of the script.
      const after = Number(req_.after);
      // A part occupies one contiguous block, which is what lets the sidebar
      // print its heading once. Reusing an existing name means joining that
      // block, so the requested position is dropped rather than splitting it.
      const exists = flat.some((f) => f.part === part);
      const beforePart = !exists && req_.beforePart ? cleanPart(req_.beforePart) : null;
      const afterPart = !exists && req_.afterPart ? cleanPart(req_.afterPart) : null;
      let at = flat.length;
      if (Number.isInteger(after) && after >= 0 && after < flat.length && flat[after].part === part) {
        at = after + 1;
      } else if (beforePart) {
        const first = flat.findIndex((f) => f.part === beforePart);
        if (first >= 0) at = first;
      } else if (afterPart) {
        for (let i = flat.length - 1; i >= 0; i--) {
          if (flat[i].part === afterPart) {
            at = i + 1;
            break;
          }
        }
      } else {
        for (let i = flat.length - 1; i >= 0; i--) {
          if (flat[i].part === part) {
            at = i + 1;
            break;
          }
        }
      }
      flat.splice(at, 0, {part, text, n, ...(supplied ? {} : {auto: true})});
      writeJsonAtomic(SCRIPT_FILE, flat);
      lines = buildLines(flat);
      json(res, {ok: true, count: lines.length, idx: at});
    });
    return;
  }

  // Reorder. "before" is where the entry should land, counted in the current
  // list: 0 puts it at the very top, lines.length at the very end.
  if (p === '/api/moveline' && req.method === 'POST') {
    if (recIdx != null || finalizing) return json(res, {error: 'finish the current recording first'}, 409);
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const {idx, before} = JSON.parse(body);
      if (!lines[idx]) return json(res, {error: 'no such entry'}, 400);
      const flat = toFlat(lines);
      const target = Math.min(Math.max(Number(before) || 0, 0), flat.length);
      const [item] = flat.splice(idx, 1);
      // one slot vanished when the entry was lifted out
      const at = target > idx ? target - 1 : target;
      if (at === idx) return json(res, {ok: true, idx, part: item.part, count: lines.length});
      // A part is one contiguous block, which is what lets the sidebar print its
      // heading once. Dropping into the middle of another part therefore has to
      // mean joining it, or the block would be split in two.
      const prev = flat[at - 1];
      const next = flat[at];
      const part =
        (prev && prev.part === item.part) || (next && next.part === item.part)
          ? item.part
          : prev ? prev.part : next ? next.part : item.part;
      if (part !== item.part) {
        // The visible part is a label; takePart is the storage address. Pin the
        // address the entry already had so its recordings follow it across.
        if (item.takePart == null) item.takePart = slugPart(item.part);
        item.part = part;
      }
      flat.splice(at, 0, item);
      writeJsonAtomic(SCRIPT_FILE, flat);
      lines = buildLines(flat);
      json(res, {ok: true, idx: at, part, count: lines.length});
    });
    return;
  }

  if (p === '/api/device' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      device = JSON.parse(body).device;
      saveCfg();
      micStatus = null;
      json(res, {ok: true});
      // A new microphone is exactly when its level is worth knowing, and the
      // answer takes a second to get. Don't hold the response for it.
      micCheck();
    });
    return;
  }

  if (p === '/api/miccheck' && req.method === 'POST') {
    if (recIdx != null) return json(res, {error: 'already recording — the meter is live'}, 409);
    if (!device) return json(res, {error: 'pick a microphone first'}, 400);
    return micCheck().then((m) => json(res, {ok: true, micStatus: m}));
  }

  const mRec = p.match(/^\/api\/record\/(\d+)$/);
  if (mRec && req.method === 'POST') {
    if (!device) return json(res, {error: 'pick a microphone first'}, 400);
    if (!lines[Number(mRec[1])]) return json(res, {error: 'no such line'}, 400);
    const ok = startRec(Number(mRec[1]));
    return json(res, ok ? {ok: true} : {error: 'recorder is already busy or finalizing'}, ok ? 200 : 409);
  }

  if (p === '/api/stop' && req.method === 'POST') {
    const ok = stopRec();
    return json(res, ok ? {ok: true} : {error: 'the recorder was not running'}, ok ? 200 : 409);
  }

  if (p === '/api/finalize' && req.method === 'POST') {
    if (!lines.length) return json(res, {error: 'no script loaded'}, 400);
    const missing = lines.map((l, i) => (fs.existsSync(l.clean) ? null : i + 1)).filter((x) => x != null);
    if (missing.length) return json(res, {error: `missing lines: ${missing.join(', ')}`}, 400);
    if (finalizing) return json(res, {error: 'already finalizing'}, 409);
    finalizeTask = finalize()
      .catch((e) => {
        finalizing = false;
        finalMsg = `error: ${e.message}`;
      })
      .finally(() => { finalizeTask = null; });
    return json(res, {ok: true});
  }

  const mAudK = p.match(/^\/audio\/(\d+)\/(\d+)$/);
  if (mAudK) {
    const L = lines[Number(mAudK[1])];
    const k = Number(mAudK[2]);
    const f = L && fs.existsSync(cleanTake(L, k)) ? cleanTake(L, k) : L && fs.existsSync(rawTake(L, k)) ? rawTake(L, k) : null;
    if (!f) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, {'Content-Type': 'audio/wav', 'Cache-Control': 'no-store'});
    return fs.createReadStream(f).pipe(res);
  }

  const mAud = p.match(/^\/audio\/(\d+)$/);
  if (mAud) {
    const L = lines[Number(mAud[1])];
    const ks = L ? takesOf(L) : [];
    const f = L && fs.existsSync(L.clean) ? L.clean : ks.length ? rawTake(L, ks[ks.length - 1]) : null;
    if (!f) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, {'Content-Type': 'audio/wav', 'Cache-Control': 'no-store'});
    return fs.createReadStream(f).pipe(res);
  }

  res.writeHead(404);
  res.end('not found');
});

// ---- UI (single page, zero dependencies) ----
const HTML = /* html */ `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="vo-token" content="${REQUEST_TOKEN}" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>VO Studio</title>
<style>
  :root { --night:#0A0B0E; --panel:#101217; --bone:#E8E2D4; --dim:rgba(232,226,212,0.55); --faint:rgba(232,226,212,0.3);
          --line:rgba(232,226,212,0.1); --coral:#FF4F5E; --teal:#00A896; --yellow:#FFD200;
          --ease:cubic-bezier(.2,.8,.2,1); --ease-spring:cubic-bezier(.16,1,.3,1); color-scheme:dark; }
  * { box-sizing:border-box; }
  html, body { width:100%; height:100%; overflow:hidden; }
  body { margin:0; background:var(--night); color:var(--bone);
         font-family:'Segoe UI Variable Text','Segoe UI',system-ui,sans-serif;
         background-image:radial-gradient(rgba(232,226,212,0.05) 1.5px, transparent 1.5px); background-size:44px 44px; }
  ::selection { background:rgba(0,168,150,0.35); color:var(--bone); }
  button { font:inherit; }
  .btn { display:inline-flex; align-items:center; justify-content:center; gap:8px; height:38px; padding:0 16px;
         border-radius:10px; border:1px solid rgba(232,226,212,0.15); background:rgba(232,226,212,0.04);
         color:var(--bone); font-size:13px; font-weight:600; cursor:pointer;
         transition:transform .18s var(--ease), background .18s, border-color .18s, color .18s, box-shadow .18s; }
  .btn:hover { transform:translateY(-1px); background:rgba(232,226,212,0.1); border-color:rgba(232,226,212,0.35);
               box-shadow:0 8px 22px rgba(0,0,0,0.18); }
  .btn:active { transform:translateY(0) scale(.98); }
  button:focus-visible, select:focus-visible, textarea:focus-visible, input:focus-visible, .chip:focus-visible, .ln:focus-visible {
    outline:2px solid rgba(0,168,150,0.9); outline-offset:3px; }
  .btn:disabled, button:disabled { opacity:0.35; cursor:not-allowed; transform:none; box-shadow:none; }
  .btn:disabled:hover { background:rgba(232,226,212,0.04); border-color:rgba(232,226,212,0.15); }
  .btn.icon { width:38px; padding:0; font-size:15px; }
  .btn.gold { border-color:rgba(255,210,0,0.45); color:var(--yellow); letter-spacing:0.08em; }
  .btn.gold:hover { background:rgba(255,210,0,0.1); border-color:var(--yellow); }
  .btn.teal { border-color:rgba(0,168,150,0.5); color:var(--teal); }
  .btn.teal:hover { background:rgba(0,168,150,0.12); border-color:var(--teal); }

  #app { display:flex; height:100vh; opacity:0; transform:scale(.995); transition:opacity .38s var(--ease), transform .38s var(--ease); }
  body.ready #app { opacity:1; transform:none; }
  #side { width:380px; display:flex; flex-direction:column; border-right:1px solid var(--line);
          background:rgba(16,18,23,0.88); box-shadow:18px 0 60px rgba(0,0,0,0.16); z-index:2; }
  #sidehead { padding:22px 20px 16px; border-bottom:1px solid var(--line); }
  #sidehead h1 { font-size:13px; letter-spacing:0.3em; color:var(--dim); font-weight:700; margin:0 0 14px; }
  #projbar { display:flex; gap:8px; margin-bottom:14px; }
  #projsel { flex:1; height:34px; padding:0 10px; border-radius:9px; font-size:12.5px; color:var(--bone); outline:none;
             background:rgba(232,226,212,0.04); border:1px solid rgba(232,226,212,0.15); cursor:pointer; }
  #projbar .btn.icon { height:34px; width:34px; }
  #progress { height:4px; border-radius:2px; background:rgba(232,226,212,0.08); overflow:hidden; }
  #progfill { height:100%; width:0; border-radius:2px; background:linear-gradient(90deg, #007f73, var(--teal), #5fe0cf);
              box-shadow:0 0 14px rgba(0,168,150,0.35); transition:width .55s var(--ease); }
  #progtext { margin-top:8px; font-size:11.5px; color:var(--faint); font-variant-numeric:tabular-nums; }
  #list { flex:1; overflow-y:auto; padding:10px; }
  #list::-webkit-scrollbar { width:8px; }
  #list::-webkit-scrollbar-thumb { background:rgba(232,226,212,0.12); border-radius:4px; }
  /* Part names run long. Clamp to two lines so a heading cannot push the script
     itself off the screen; the full name is on the element's title. */
  .part { font-size:10.5px; letter-spacing:0.18em; line-height:1.5; color:var(--coral); margin:18px 10px 7px;
          text-transform:uppercase; font-weight:700; cursor:default;
          display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
  .ln { display:flex; align-items:center; gap:10px; padding:8px 10px; border-radius:9px; border-left:2px solid transparent;
        cursor:pointer; color:var(--dim); font-size:12.5px; line-height:1.35;
        transition:transform .2s var(--ease), background .2s, border-color .2s, color .2s, opacity .2s; }
  .ln:hover { transform:translateX(2px); background:rgba(232,226,212,0.05); }
  .ln.cur { transform:translateX(3px); background:linear-gradient(90deg, rgba(0,168,150,0.14), rgba(0,168,150,0.055));
            border-left-color:var(--teal); color:var(--bone); box-shadow:0 8px 24px rgba(0,0,0,0.1); }
  .ln .num { font-size:10.5px; color:var(--faint); width:20px; flex:none; text-align:right; font-variant-numeric:tabular-nums; }
  .ln .t { flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ln .tick { flex:none; font-size:11px; color:var(--teal); width:14px; text-align:right; }
  .ln .tick.miss { color:rgba(232,226,212,0.14); }
  .ln .del { flex:none; font-size:15px; color:var(--faint); opacity:0; transition:opacity .12s, color .12s; }
  .ln:hover .del { opacity:1; }
  .ln .del:hover { color:var(--coral); }
  .ln .cnt { flex:none; font-size:10px; color:var(--yellow); border:1px solid rgba(255,210,0,0.35); border-radius:8px;
             padding:0 5px; font-variant-numeric:tabular-nums; }
  .ln .grip { flex:none; width:10px; color:transparent; font-size:12px; line-height:1; cursor:grab; letter-spacing:1px; }
  .ln:hover .grip { color:var(--faint); }
  .ln.dragging { opacity:0.35; }
  /* where the entry would land, drawn on the neighbour it would sit against */
  .ln.dropbefore { box-shadow:inset 0 2px 0 var(--teal); }
  .ln.dropafter { box-shadow:inset 0 -2px 0 var(--teal); }
  .part.dropbefore { box-shadow:inset 0 2px 0 var(--teal); }

  #main { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:60px; position:relative; overflow:hidden; }
  #main::before { content:''; position:absolute; width:min(72vw, 980px); aspect-ratio:1; border-radius:50%; pointer-events:none;
    background:radial-gradient(circle, rgba(0,168,150,0.08), transparent 67%); filter:blur(10px); opacity:.55;
    transform:translateY(-5%) scale(.9); transition:opacity .7s var(--ease), transform .9s var(--ease), background .7s; }
  body.is-recording #main::before { background:radial-gradient(circle, rgba(255,79,94,0.13), transparent 66%);
    opacity:1; transform:translateY(-5%) scale(1.04); }
  #systemstate { position:absolute; top:18px; right:28px; min-width:92px; padding:7px 11px; border-radius:999px;
    border:1px solid rgba(0,168,150,0.35); background:rgba(0,168,150,0.08); color:var(--teal);
    font:700 10.5px/1 Consolas,monospace; letter-spacing:0.12em; text-align:center; text-transform:uppercase;
    transition:color .3s, background .3s, border-color .3s, transform .3s var(--ease), box-shadow .3s; }
  #systemstate::before { content:''; display:inline-block; width:6px; height:6px; margin:0 7px 1px 0; border-radius:50%;
    background:currentColor; box-shadow:0 0 10px currentColor; }
  #systemstate.rec { border-color:rgba(255,79,94,0.55); background:rgba(255,79,94,0.1); color:var(--coral); }
  #systemstate.busy { border-color:rgba(255,210,0,0.45); background:rgba(255,210,0,0.08); color:var(--yellow); }
  #crumb { position:absolute; top:24px; left:40px; right:40px; font-size:12px; letter-spacing:0.18em; color:var(--dim);
           text-transform:uppercase; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  #crumb b { color:var(--bone); }
  #crumb .pos { color:var(--faint); }
  #readstage { position:relative; z-index:1; width:min(920px, 100%); display:flex; flex-direction:column; align-items:center; }
  #readstage.line-next { animation:lineNext .3s var(--ease-spring); }
  #readstage.line-prev { animation:linePrev .3s var(--ease-spring); }
  @keyframes lineNext { from { opacity:.2; transform:translateX(16px); filter:blur(2px); } to { opacity:1; transform:none; filter:none; } }
  @keyframes linePrev { from { opacity:.2; transform:translateX(-16px); filter:blur(2px); } to { opacity:1; transform:none; filter:none; } }
  #text { font-size:31px; line-height:1.6; max-width:880px; text-align:center; font-family:Georgia,'Times New Roman',serif;
          text-wrap:balance; }
  #text.label { font-family:Consolas,monospace; font-size:22px; color:var(--dim); letter-spacing:0.04em; }
  #meta { margin-top:24px; height:24px; font-size:12.5px; color:var(--dim); font-family:Consolas,monospace; }
  #meta .ok { color:var(--teal); } #meta .err { color:var(--coral); }
  #recwrap { margin-top:28px; display:flex; flex-direction:column; align-items:center; gap:10px; }
  #recbtn { width:92px; height:92px; border-radius:50%; border:3px solid rgba(255,79,94,0.45); background:rgba(10,11,14,0.24);
            display:flex; align-items:center; justify-content:center; cursor:pointer; padding:0;
            position:relative; transition:transform .25s var(--ease), border-color .25s, box-shadow .25s, background .25s; }
  #recbtn::before { content:''; position:absolute; inset:-11px; border:1px solid rgba(255,79,94,0); border-radius:50%;
                    transform:scale(.86); transition:transform .35s var(--ease), border-color .35s, opacity .35s; }
  #recbtn:hover { transform:scale(1.035); border-color:var(--coral); box-shadow:0 0 38px rgba(255,79,94,0.23); }
  #recbtn:hover::before { transform:scale(1); border-color:rgba(255,79,94,.2); }
  #recbtn:active { transform:scale(.97); }
  #recbtn .core { width:58px; height:58px; border-radius:50%; background:var(--coral); transition:all .16s ease;
                  box-shadow:0 0 22px rgba(255,79,94,0.35); }
  #recbtn.rec { border-color:var(--coral); background:rgba(255,79,94,.045); animation:pulse 1.6s var(--ease) infinite; }
  #recbtn.rec::before { border-color:rgba(255,79,94,.35); animation:ring 1.6s var(--ease) infinite; }
  #recbtn.rec .core { width:32px; height:32px; border-radius:8px; }
  @keyframes pulse { 50% { box-shadow:0 0 40px rgba(255,79,94,0.55); } }
  @keyframes ring { 0%,100% { opacity:.35; transform:scale(.88); } 50% { opacity:1; transform:scale(1.04); } }
  #rectime { font-size:12px; color:var(--dim); font-family:Consolas,monospace; letter-spacing:0.06em; font-variant-numeric:tabular-nums; }
  /* Input meter. Hidden until there is a level to show, so an idle studio does
     not carry a permanently empty bar. */
  #meter { width:150px; height:4px; border-radius:999px; background:rgba(232,226,212,0.1); overflow:hidden;
           opacity:0; transition:opacity .2s var(--ease); }
  #meter.on { opacity:1; }
  #meterfill { height:100%; width:0; border-radius:999px; background:var(--teal); transition:width .1s linear, background .2s; }
  #meter.dead #meterfill { background:var(--coral); }
  /* The mute warning. It has to survive being ignored, so it holds its space
     and stays until the level says otherwise. */
  #micwarn { margin-top:14px; min-height:19px; font-size:12px; font-family:Consolas,monospace; color:var(--coral);
             display:flex; align-items:center; justify-content:center; gap:10px; }
  #micwarn:empty { margin-top:0; min-height:0; }
  #micwarn .lvl { color:var(--dim); }
  #micwarn button { font:inherit; color:var(--dim); background:none; cursor:pointer;
                    border:1px solid rgba(232,226,212,0.2); border-radius:999px; padding:2px 10px; }
  #micwarn button:hover { color:var(--bone); border-color:rgba(232,226,212,0.45); }
  #micwarn button[disabled] { opacity:.5; cursor:default; }
  #takes { margin-top:20px; display:flex; gap:8px; min-height:30px; flex-wrap:wrap; justify-content:center; max-width:800px; }
  .chip { padding:5px 13px; border-radius:999px; border:1px solid rgba(232,226,212,0.18); font-size:12px;
          color:var(--dim); cursor:pointer; font-variant-numeric:tabular-nums;
          animation:chipIn .24s var(--ease-spring); transition:transform .18s var(--ease), border-color .18s, color .18s, background .18s; }
  .chip:hover { transform:translateY(-1px); border-color:rgba(232,226,212,0.45); color:var(--bone); }
  @keyframes chipIn { from { opacity:0; transform:translateY(5px) scale(.96); } }
  .chip.sel { border-color:var(--teal); color:var(--teal); background:rgba(0,168,150,0.08); }
  .chip .x { margin-left:7px; color:var(--faint); font-size:13px; }
  .chip .x:hover { color:var(--coral); }
  #controls { position:relative; z-index:2; margin-top:20px; display:flex; gap:10px; align-items:center; justify-content:center; flex-wrap:wrap;
              max-width:1040px; padding:10px; border:1px solid rgba(232,226,212,.08); border-radius:16px;
              background:rgba(16,18,23,.6); box-shadow:0 16px 50px rgba(0,0,0,.16); backdrop-filter:blur(18px); }
  audio { height:38px; border-radius:10px; opacity:.9; transition:opacity .2s; }
  audio:hover { opacity:1; }
  #bg { position:absolute; bottom:20px; left:40px; font-size:12px; color:var(--faint); font-family:Consolas,monospace; }
  #hint { position:absolute; bottom:20px; right:40px; font-size:11.5px; color:var(--faint); }
  #hint kbd { background:rgba(232,226,212,0.08); border:1px solid rgba(232,226,212,0.15); border-radius:5px; padding:2px 6px; font-family:inherit; font-size:10.5px; }

  #micpick, #importer, #settings { position:fixed; top:0; right:0; bottom:0; left:0; background:rgba(10,11,14,0.84); backdrop-filter:blur(16px);
    display:flex; align-items:center; justify-content:center; flex-direction:column; gap:16px;
    visibility:hidden; opacity:0; pointer-events:none; transition:opacity .26s var(--ease), visibility .26s; }
  #micpick.open, #importer.open, #settings.open { visibility:visible; opacity:1; pointer-events:auto; }
  #micpick > *, #importer > *, #settings > * { opacity:0; transform:translateY(10px) scale(.985);
    transition:opacity .3s var(--ease), transform .36s var(--ease-spring); }
  #micpick.open > *, #importer.open > *, #settings.open > * { opacity:1; transform:none; }
  /* the importer leaves the sidebar visible so you can switch projects */
  #importer { left:380px; }
  #micpick { z-index:10; } #importer { z-index:9; } #settings { z-index:11; }
  #micpick h2, #importer h2, #settings h2 { letter-spacing:0.28em; color:var(--dim); font-size:14px; margin:0 0 6px; font-weight:700; }
  #settings .panel { width:480px; display:flex; flex-direction:column; gap:16px; }
  #settings .field label { display:flex; justify-content:space-between; font-size:12.5px; color:var(--dim); margin-bottom:7px; }
  #settings .field label span { color:var(--bone); font-variant-numeric:tabular-nums; }
  #settings .field input[type=range] { width:100%; accent-color:var(--teal); margin:0; }
  #settings .field.check label { justify-content:flex-start; gap:10px; align-items:center; margin:0; color:var(--bone); cursor:pointer; }
  #settings .hint { font-size:11.5px; line-height:1.5; color:var(--faint); margin:-6px 0 16px; }
  #settings .field.check input { accent-color:var(--teal); width:15px; height:15px; }
  #settings .row { display:flex; gap:12px; }
  #settings .note { font-size:12.5px; color:var(--faint); max-width:480px; text-align:center; line-height:1.8; }
  #micpick .btn { min-width:420px; }
  #importer textarea { width:720px; height:300px; background:rgba(232,226,212,0.04); border:1px solid rgba(232,226,212,0.18);
    border-radius:14px; color:var(--bone); padding:18px; font-size:13.5px; font-family:Consolas,monospace; outline:none; resize:none;
    transition:border-color .15s; }
  #importer textarea:focus, #importer.drag textarea { border-color:var(--teal); }
  #importer .row { display:flex; gap:12px; }
  #importer .note { font-size:12.5px; color:var(--faint); max-width:660px; text-align:center; line-height:1.8; }

  /* In-page dialogs. Chrome lets you permanently mute a page's native
     prompt/confirm, which used to silently disable every editing action here. */
  #modal { position:fixed; inset:0; background:rgba(10,11,14,0.82); backdrop-filter:blur(12px);
           display:flex; align-items:center; justify-content:center; z-index:20; visibility:hidden; opacity:0; pointer-events:none;
           transition:opacity .22s var(--ease), visibility .22s; }
  #modal.on { visibility:visible; opacity:1; pointer-events:auto; }
  #modal .mpanel { width:560px; max-width:calc(100vw - 60px); max-height:calc(100vh - 80px); overflow-y:auto;
    background:#12141a; border:1px solid rgba(232,226,212,0.14); border-radius:16px; padding:26px 28px;
    display:flex; flex-direction:column; gap:18px; box-shadow:0 24px 70px rgba(0,0,0,0.6);
    opacity:0; transform:translateY(12px) scale(.975); transition:opacity .24s var(--ease), transform .32s var(--ease-spring); }
  #modal.on .mpanel { opacity:1; transform:none; }
  #modal h3 { margin:0; font-size:13px; letter-spacing:0.22em; color:var(--dim); font-weight:700; text-transform:uppercase; }
  #modal .mtext { font-size:14px; line-height:1.65; color:var(--bone); white-space:pre-wrap; margin:0; }
  #modal .mtext em { color:var(--dim); font-style:normal; }
  #modal .field { display:flex; flex-direction:column; gap:7px; }
  #modal .field > span { font-size:11.5px; letter-spacing:0.14em; text-transform:uppercase; color:var(--faint); }
  #modal input[type=text], #modal textarea, #modal select {
    width:100%; background:rgba(232,226,212,0.05); border:1px solid rgba(232,226,212,0.18); border-radius:10px;
    color:var(--bone); padding:11px 13px; font-size:14px; font-family:inherit; outline:none; transition:border-color .15s; }
  #modal textarea { min-height:96px; resize:vertical; line-height:1.55; }
  #modal input[type=text]:focus, #modal textarea:focus, #modal select:focus { border-color:var(--teal); }
  #modal .mrow { display:flex; gap:10px; justify-content:flex-end; }
  #modal .btn.danger { border-color:rgba(255,79,94,0.5); color:var(--coral); }
  #modal .btn.danger:hover { background:rgba(255,79,94,0.12); border-color:var(--coral); }

  #offline { position:fixed; inset:0; background:rgba(10,11,14,0.88); backdrop-filter:blur(10px);
             display:flex; align-items:center; justify-content:center; z-index:40; visibility:hidden; opacity:0; pointer-events:none;
             transition:opacity .25s var(--ease), visibility .25s; }
  #offline.on { visibility:visible; opacity:1; pointer-events:auto; }
  #offline .obox { display:flex; flex-direction:column; gap:10px; max-width:440px; text-align:center;
    background:#12141a; border:1px solid rgba(255,79,94,0.5); border-radius:16px; padding:26px 30px;
    font-size:13.5px; line-height:1.7; color:var(--dim); transform:translateY(10px); transition:transform .3s var(--ease-spring); }
  #offline.on .obox { transform:none; }
  #offline b { color:var(--coral); font-size:13px; letter-spacing:0.2em; text-transform:uppercase; }

  #toasts { position:fixed; bottom:22px; left:50%; transform:translateX(-50%); z-index:30;
            display:flex; flex-direction:column; gap:8px; align-items:center; pointer-events:none; }
  .toast { background:#12141a; border:1px solid rgba(232,226,212,0.16); border-radius:11px; padding:11px 18px;
           font-size:13px; color:var(--bone); box-shadow:0 12px 34px rgba(0,0,0,0.5); max-width:70vw;
           white-space:pre-wrap; animation:rise .24s var(--ease-spring); }
  .toast.out { animation:toastOut .2s var(--ease) forwards; }
  .toast.err { border-color:rgba(255,79,94,0.5); color:var(--coral); }
  .toast.ok { border-color:rgba(0,168,150,0.5); }
  @keyframes rise { from { opacity:0; transform:translateY(8px); } }
  @keyframes toastOut { to { opacity:0; transform:translateY(-6px) scale(.98); } }

  @media (max-width:1180px) {
    #side { width:310px; }
    #main { padding:72px 28px 60px; }
    #text { font-size:27px; }
    #importer { left:310px; }
    #importer textarea { width:min(680px, calc(100vw - 370px)); }
  }
  @media (max-width:820px) {
    #side { width:270px; }
    #main { padding-left:20px; padding-right:20px; }
    #crumb { left:24px; right:130px; }
    #text { font-size:23px; line-height:1.5; }
    #importer { left:270px; }
    #hint { display:none; }
    audio { width:230px; }
  }
  @media (prefers-reduced-motion:reduce) {
    *, *::before, *::after { scroll-behavior:auto !important; animation-duration:.001ms !important;
      animation-iteration-count:1 !important; transition-duration:.001ms !important; }
  }
</style>
</head>
<body>
<div id="micpick"><h2 style="letter-spacing:.2em;color:var(--dim)">SELECT MICROPHONE</h2></div>
<div id="settings">
  <h2>PROCESSING</h2>
  <div class="panel">
    <div class="field"><label>Noise removal <span id="v_noise"></span></label><input type="range" id="s_noise" min="0" max="100" step="1"></div>
    <div class="field check"><label><input type="checkbox" id="s_pf"> post-filter, extra suppression between words</label></div>
    <div class="field"><label>De-esser <span id="v_deess"></span></label><input type="range" id="s_deess" min="0" max="0.6" step="0.02"></div>
    <div class="field"><label>Presence EQ <span id="v_presence"></span></label><input type="range" id="s_presence" min="0" max="5" step="0.5"></div>
    <div class="field check"><label><input type="checkbox" id="s_comp"> compression 3:1</label></div>
    <div class="field"><label>Loudness target <span id="v_lufs"></span></label><input type="range" id="s_lufs" min="-20" max="-13" step="1"></div>
    <div class="field"><label>Level match <span id="v_level"></span></label><input type="range" id="s_level" min="0" max="1" step="0.05"></div>
    <div class="field"><label>Tone match <span id="v_tone"></span></label><input type="range" id="s_tone" min="0" max="1" step="0.05"></div>
    <div class="hint">At 0% only slow drift between sittings is corrected and every deliberate emphasis survives. At 100% every take lands on the same level and the same tonal balance. Applied at Finalize, so changing these needs no re-clean.</div>
  </div>
  <div class="row">
    <button class="btn teal" id="ssave">save</button>
    <button class="btn" id="sreclean">save + re-clean all takes</button>
    <button class="btn" id="sclose">close</button>
  </div>
  <div class="note">Raw takes are never modified, so you can change these and re-clean at any point.
    Noise removal 100 removes as much as the model can; lower values keep some natural room; 0 turns denoising off.</div>
</div>
<div id="importer">
  <h2>LOAD YOUR SCRIPT</h2>
  <div class="note">Paste your voiceover script below, or drop a .txt or .md file anywhere on this window.
    Headings like "# Intro", "Chapter 2" or "OUTRO" become parts; everything else is split into one take per sentence.
    Importing a revision preserves matching recordings and creates a timestamped backup.
    No script handy? Skip and just record; takes are numbered as you go.</div>
  <textarea id="scripttext" placeholder="# Intro&#10;Welcome to the show. Today we go deep under the hood.&#10;&#10;# Chapter 1&#10;Every big system is built from small parts. Let's look at the first one."></textarea>
  <div class="row">
    <input type="file" id="scriptfile" accept=".txt,.md,.markdown,.json" style="display:none" />
    <button class="btn" onclick="document.getElementById('scriptfile').click()">choose a file</button>
    <button class="btn teal" id="importbtn">convert and start</button>
    <button class="btn" id="skipbtn">skip, just record</button>
    <button class="btn" id="importclose" style="display:none">close</button>
  </div>
</div>
<div id="modal">
  <div class="mpanel">
    <h3 id="mtitle"></h3>
    <div id="mbody"></div>
    <div class="mrow">
      <button class="btn" id="mcancel">cancel</button>
      <button class="btn teal" id="mok">ok</button>
    </div>
  </div>
</div>
<div id="offline">
  <div class="obox">
    <b>Lost the studio</b>
    The VO Studio server is not responding, so nothing on this page will do anything.
    Start it again and reload.
  </div>
</div>
<div id="toasts"></div>
<div id="app">
  <div id="side">
    <div id="sidehead">
      <h1>VO STUDIO</h1>
      <div id="projbar">
        <select id="projsel" title="switch project"></select>
        <button class="btn icon" id="projopen" title="open a project from a script.json file">↓</button>
        <button class="btn icon" id="projnew" title="new empty project">+</button>
      </div>
      <input type="file" id="projfile" accept=".json" style="display:none" />
      <div id="progress"><div id="progfill"></div></div>
      <div id="progtext"></div>
    </div>
    <div id="list"></div>
  </div>
  <div id="main">
    <div id="crumb"></div>
    <div id="systemstate" role="status" aria-live="polite">starting</div>
    <div id="readstage">
      <div id="text"></div>
      <div id="meta"></div>
      <div id="recwrap">
        <button id="recbtn" title="record / stop" aria-label="Start recording" aria-pressed="false"><span class="core"></span></button>
        <div id="rectime"></div>
        <div id="meter" aria-hidden="true"><div id="meterfill"></div></div>
      </div>
      <div id="micwarn" role="status" aria-live="polite"></div>
      <div id="takes"></div>
    </div>
    <div id="controls">
      <audio id="player" controls></audio>
      <button class="btn icon" id="prev" title="previous line">←</button>
      <button class="btn icon" id="next" title="next line">→</button>
      <button class="btn" id="addline" title="add a narration line to the current part">+ line</button>
      <button class="btn" id="addscene" title="start a new named scene">+ scene</button>
      <button class="btn" id="importopen">import</button>
      <button class="btn" id="micbtn" title="change microphone">microphone</button>
      <button class="btn" id="settingsbtn">settings</button>
      <button class="btn gold" id="finalize" title="normalize the selected take of every line to one loudness and export the finished clips + manifest to final/">FINALIZE</button>
    </div>
    <div id="bg"></div>
    <div id="hint"><kbd>space</kbd> record / stop &nbsp; <kbd>←</kbd><kbd>→</kbd> navigate &nbsp; <kbd>alt</kbd>+<kbd>↑</kbd><kbd>↓</kbd> reorder</div>
  </div>
</div>
<script>
let S = null, cur = 0, curInit = false, lastFP = '', recBusy = false, finalizeBusy = false;
let lastRenderedLine = -1, lastTakesHtml = '', lastRenderError = '';
const $ = (id) => document.getElementById(id);
const TOKEN = document.querySelector('meta[name="vo-token"]').content;
const api = async (p, opt) => {
  const options = Object.assign({}, opt || {});
  const method = String(options.method || 'GET').toUpperCase();
  options.headers = Object.assign({}, options.headers || {}, {'X-VO-Studio-Token': TOKEN});
  if (!['GET', 'HEAD'].includes(method) && !options.headers['Content-Type']) options.headers['Content-Type'] = 'application/json';
  const response = await fetch(p, options);
  const raw = await response.text();
  let payload;
  try { payload = raw ? JSON.parse(raw) : {}; }
  catch { payload = {error: 'The studio returned an unreadable response.'}; }
  if (!response.ok && !payload.error) payload.error = 'Request failed (' + response.status + ').';
  return payload;
};

let importOpen = false;

// Nothing here runs in a place a person would ever see an exception: handlers
// are fired by clicks and promises are awaited with no catch. An error used to
// mean a button that quietly did nothing, which is indistinguishable from a
// feature that was never built. Surface everything.
window.addEventListener('error', (e) => toast('Error: ' + (e.message || e.error), 'err'));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  toast('Error: ' + ((r && (r.message || r.stack)) || r), 'err');
});

// ---- dialogs ----
// Native prompt/confirm are unusable here: after a few of them Chrome offers
// "prevent this page from creating additional dialogs", and once that is ticked
// every prompt returns null, so adding lines and projects fails in silence.
let modalDone = null;

function modalOpen() { return $('modal').classList.contains('on'); }

function closeModal(value) {
  if (!modalDone) return;
  const done = modalDone;
  modalDone = null;
  $('modal').classList.remove('on');
  // done() reads the field values straight out of the DOM, so the body cannot
  // be emptied until after it has run. Clearing first left it reading from
  // elements that no longer existed, which threw inside a click handler where
  // nothing was watching: the dialog closed, its promise never settled, and
  // every ask() caller simply stopped at its await.
  done(value);
  // Let the old content remain during the short closing transition. If another
  // dialog opens immediately, do not clear the new one underneath it.
  setTimeout(() => { if (!modalOpen()) $('mbody').innerHTML = ''; }, 240);
}

// fields: [{key, label, value, type:'text'|'textarea'|'select', options:[...]}]
// Resolves to an object of values, or null when cancelled.
function ask(title, fields, okLabel, danger) {
  $('mtitle').textContent = title;
  $('mbody').innerHTML = fields.map((f, i) => {
    if (f.type === 'note') return '<p class="mtext">' + esc(f.text) + '</p>';
    const id = 'mf' + i;
    const inner =
      f.type === 'textarea' ? '<textarea id="' + id + '">' + esc(f.value || '') + '</textarea>' :
      // Options always carry an explicit value. Without one the browser hands
      // back the option's *text*, which the HTML spec collapses whitespace in,
      // so any label holding a double space — part names do, since stripping
      // punctuation leaves them behind — comes back as something that matches
      // nothing. Pass {label, value} to separate the two.
      f.type === 'select' ? '<select id="' + id + '">' + (f.options || []).map(o => {
        const label = o && o.label != null ? o.label : o;
        const value = o && o.value != null ? o.value : o;
        return '<option value="' + esc(String(value)) + '"' +
          (String(value) === String(f.value) ? ' selected' : '') + '>' + esc(String(label)) + '</option>';
      }).join('') + '</select>' :
      '<input type="text" id="' + id + '" value="' + esc(f.value || '') + '" />';
    return '<label class="field">' + (f.label ? '<span>' + esc(f.label) + '</span>' : '') + inner + '</label>';
  }).join('');
  $('mok').textContent = okLabel || 'ok';
  $('mok').className = 'btn ' + (danger ? 'danger' : 'teal');
  $('mcancel').style.display = '';
  $('modal').classList.add('on');
  const first = $('mbody').querySelector('input,textarea,select');
  if (first) { first.focus(); if (first.select) first.select(); }
  return new Promise((resolve) => {
    modalDone = (ok) => {
      if (!ok) return resolve(null);
      const out = {};
      fields.forEach((f, i) => { if (f.type !== 'note') out[f.key] = $('mf' + i).value.trim(); });
      resolve(out);
    };
  });
}

function confirmBox(title, message, okLabel, danger) {
  $('mtitle').textContent = title;
  $('mbody').innerHTML = '<p class="mtext">' + esc(message) + '</p>';
  $('mok').textContent = okLabel || 'ok';
  $('mok').className = 'btn ' + (danger ? 'danger' : 'teal');
  $('mcancel').style.display = '';
  $('modal').classList.add('on');
  $('mok').focus();
  return new Promise((resolve) => { modalDone = (ok) => resolve(Boolean(ok)); });
}

function tell(title, message) {
  $('mtitle').textContent = title;
  $('mbody').innerHTML = '<p class="mtext">' + esc(message) + '</p>';
  $('mok').textContent = 'close';
  $('mok').className = 'btn teal';
  $('mcancel').style.display = 'none';
  $('modal').classList.add('on');
  $('mok').focus();
  return new Promise((resolve) => { modalDone = () => resolve(); });
}

function toast(message, kind) {
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    el.addEventListener('animationend', () => el.remove(), {once:true});
  }, kind === 'err' ? 6000 : 3200);
}

function setOverlay(id, show) {
  const el = $(id);
  el.classList.toggle('open', Boolean(show));
  el.setAttribute('aria-hidden', show ? 'false' : 'true');
}

function setImporter(show, dismissible) {
  setOverlay('importer', show);
  $('skipbtn').style.display = dismissible ? 'none' : '';
  $('importclose').style.display = dismissible ? '' : 'none';
}

// Holding this open is how the server knows a studio is still on screen; when
// the last one closes it shuts itself down. The browser reopens it by itself
// after a blip, so a dropped connection is not treated as the window closing.
const alive = new EventSource('/api/alive');

let offline = false;
function setOffline(down) {
  if (down === offline) return;
  offline = down;
  $('offline').classList.toggle('on', down);
}

async function tick() {
  try {
    S = await api('/api/state');
    setOffline(false);
    document.body.classList.add('ready');
  } catch {
    // Say so. Freezing in place while quietly swallowing the error makes a
    // stopped server look like a broken feature.
    setOffline(true);
    return;
  }
  renderProjects();
  if (!S.lines.length) { renderList(); setImporter(true, false); return; }
  if (!importOpen) setImporter(false, true);
  if (!S.device) { if (!$('micpick').classList.contains('open')) showMics(); return; }
  if (!curInit) { const f = S.lines.findIndex(l => !l.has); cur = f === -1 ? 0 : f; curInit = true; }
  if (cur >= S.lines.length) cur = S.lines.length - 1;
  // Drawing runs on every poll and on every button. A throw in the middle of it
  // used to escape as an unhandled rejection: one red toast, and from then on
  // half the interface — chips, player, button states — silently stopped
  // updating, which reads as a dead app rather than a bad draw. Catch it, say
  // it once, and let the next poll try again.
  try { render(); }
  catch (e) {
    const msg = 'Display error: ' + (e && e.message ? e.message : e);
    if (msg !== lastRenderError) { lastRenderError = msg; toast(msg, 'err'); }
  }
}

function renderProjects() {
  const sel = $('projsel');
  const opts = (S.projects || []).map(p => '<option' + (p === S.project ? ' selected' : '') + '>' + esc(p) + '</option>').join('');
  if (sel.dataset.sig !== opts) { sel.innerHTML = opts; sel.dataset.sig = opts; }
}

let lastListHtml = '', lastCurShown = -1;

function renderList() {
  // Rebuilding the list mid-drag would tear out the row under the cursor and
  // cancel the drag; the poll after the drop redraws it.
  if (dragFrom != null) return;
  let html = '', lastPart = '';
  (S.lines || []).forEach((l, i) => {
    if (l.part !== lastPart) {
      html += '<div class="part" id="pt' + i + '" title="' + esc(l.part) + '"' +
        ' ondragover="dragOverGap(event,' + i + ')" ondrop="dropRow(event)">' + esc(l.part) + '</div>';
      lastPart = l.part;
    }
    // Current-line styling is applied below instead of being baked into this
    // string. That keeps simple navigation from rebuilding hundreds of rows.
    html += '<div class="ln" id="ln' + i + '" draggable="true"' +
      ' onclick="goTo(' + i + ')" ondblclick="renameLine(event,' + i + ')"' +
      ' ondragstart="dragStart(event,' + i + ')" ondragover="dragOverRow(event,' + i + ')"' +
      ' ondrop="dropRow(event)" ondragend="dragEnd()"' +
      ' title="drag to reorder · double-click to rename">' +
      '<span class="grip">⠿</span>' +
      '<span class="num">' + (i + 1) + '</span>' +
      '<span class="t">' + esc(l.text) + '</span>' +
      ((l.takes || []).length > 1 ? '<span class="cnt">' + l.takes.length + ' takes</span>' : '') +
      '<span class="del" onclick="delLine(event,' + i + ')" title="delete this entry">×</span>' +
      '<span class="tick' + (l.has ? '' : ' miss') + '">' + (l.st === 'cleaning' ? '…' : '✓') + '</span></div>';
  });
  const box = $('list');
  // This runs on every poll. Rewriting innerHTML unconditionally dropped the
  // scroll position each time, which made a long script impossible to browse,
  // so only touch the DOM when something actually changed and put the scroll
  // back where the reader left it.
  const rebuilt = html !== lastListHtml;
  if (rebuilt) {
    const keep = box.scrollTop;
    box.innerHTML = html;
    lastListHtml = html;
    box.scrollTop = keep;
  }
  const curChanged = cur !== lastCurShown;
  if (rebuilt || curChanged) {
    const old = $('ln' + lastCurShown);
    if (old) old.classList.remove('cur');
    lastCurShown = cur;
    const row = $('ln' + cur);
    if (row) row.classList.add('cur');
    // centred, not 'nearest': the line you are reading belongs in the middle of
    // its neighbours, rather than flush against the top or bottom edge with no
    // sense of what comes next.
    if (row && curChanged) row.scrollIntoView({block: 'center', behavior: rebuilt ? 'auto' : 'smooth'});
  }
}

// ---- reordering ----
// Order is the script, so it has to be editable in place: drag a line onto the
// gap you want it in, or nudge it with alt + arrows. Parts stay contiguous, so
// dropping inside another part's block means joining that part — the entry
// keeps its recordings either way, because takes are addressed by takePart/nn
// rather than by position.
let dragFrom = null, dropAt = null;

function clearDropMark() {
  document.querySelectorAll('.dropbefore,.dropafter').forEach(el => el.classList.remove('dropbefore', 'dropafter'));
}

function setDropAt(n) {
  if (n === dropAt) return;
  dropAt = n;
  clearDropMark();
  const total = (S.lines || []).length;
  const el = n >= total ? $('ln' + (total - 1)) : $('pt' + n) || $('ln' + n);
  if (el) el.classList.add(n >= total ? 'dropafter' : 'dropbefore');
}

window.dragStart = (e, i) => {
  dragFrom = i;
  dropAt = null;
  e.dataTransfer.effectAllowed = 'move';
  // Firefox refuses to start a drag without payload, even one nobody reads.
  try { e.dataTransfer.setData('text/plain', String(i)); } catch (err) {}
  const el = $('ln' + i);
  if (el) el.classList.add('dragging');
};

window.dragOverRow = (e, i) => {
  if (dragFrom == null) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const r = e.currentTarget.getBoundingClientRect();
  setDropAt(e.clientY - r.top > r.height / 2 ? i + 1 : i);
};

// a part heading means "the top of this part"
window.dragOverGap = (e, i) => {
  if (dragFrom == null) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  setDropAt(i);
};

window.dragEnd = () => {
  dragFrom = null;
  dropAt = null;
  clearDropMark();
  document.querySelectorAll('.ln.dragging').forEach(el => el.classList.remove('dragging'));
};

window.dropRow = (e) => {
  e.preventDefault();
  const from = dragFrom, before = dropAt;
  dragEnd();
  if (from != null && before != null) moveLine(from, before);
};

async function moveLine(from, before) {
  if (before === from || before === from + 1) return; // already there
  const wasPart = S.lines[from].part;
  const r = await api('/api/moveline', {method:'POST', body: JSON.stringify({idx: from, before})});
  if (r.error) { toast(r.error, 'err'); tick(); return; }
  cur = r.idx;
  curInit = true;
  lastFP = '';
  lastCurShown = -1; // scroll the moved entry back into view
  await tick();
  if (r.part !== wasPart) toast('Moved into ' + r.part, 'ok');
}

async function doImport(text) {
  if (!text || !text.trim()) return;
  if (S && S.lines.length) {
    const go = await confirmBox('Merge revision',
      'Matching recordings are preserved by their narration text. New or edited lines stay unrecorded, ' +
      'and lines that vanish from the script keep their WAVs. A timestamped backup is written first.',
      'merge');
    if (!go) return;
  }
  const r = await api('/api/import', {method:'POST', body: JSON.stringify({text})});
  if (r.error) { toast(r.error, 'err'); return; }
  // A partial import is the failure mode that costs the most, because it looks
  // like success and only shows up as a script that seems too short. Say it
  // first, say it loudly, and say exactly which line stopped the parse.
  if (r.stoppedAt) {
    await tell('Imported only part of that script',
      'Parsing stopped at this line:\\n\\n' + r.stoppedAt + '\\n\\n' +
      r.skippedLines + ' further lines were not read.\\n\\n' +
      'Everything after a heading that is not a PART heading is treated as ' +
      'production notes and ignored. Rename that heading, or move it above the ' +
      'first PART heading, then import again.');
  }
  await tell('Revision merged',
    r.count + ' lines imported\\n' +
    r.preservedRecorded + ' recorded lines preserved\\n' +
    r.created + ' new or edited lines to record\\n' +
    r.removedRecorded + ' recorded lines no longer in the script (WAVs kept)\\n\\n' +
    (r.backup ? 'Backup: ' + r.backup : 'No previous script needed backing up.'));
  importOpen = false;
  curInit = false;
  tick();
}

async function addLine(part, text, place) {
  const body = {
    ...(part ? {part} : (S && S.lines.length ? {part: S.lines[cur].part} : {})),
    ...(text ? {text} : {}),
    ...(place || {}),
  };
  const r = await api('/api/addline', {method:'POST', body: JSON.stringify(body)});
  if (r.error) { toast(r.error, 'err'); return; }
  S = await api('/api/state');
  cur = r.idx != null ? r.idx : S.lines.length - 1;
  curInit = true;
  lastFP = '';
  render();
  loadAudio();
  toast('Added to ' + (S.lines[cur] ? S.lines[cur].part : 'the script'), 'ok');
}

// Adding a line no longer means "append to whichever part I happen to be on".
// You pick the part and the line lands right after the one you are reading.
async function addLineHere() {
  if (!S) return toast('Still loading the project.', 'err');
  const parts = partsInOrder();
  const here = S.lines.length ? S.lines[cur].part : null;
  const r = await ask('Add narration line', [
    {key: 'text', label: 'narration', type: 'textarea', value: ''},
    ...(parts.length > 1 ? [{key: 'part', label: 'part', type: 'select', options: parts, value: here}] : []),
  ], 'add');
  if (!r || !r.text) return;
  const part = r.part || here;
  addLine(part, r.text, part === here ? {after: cur} : null);
}

// A part name is a label, not a sort key, so a new part cannot find its own
// place — calling one "Scene 0" does not float it above "Scene 1". Parts are
// contiguous blocks, so the places a new one can go are exactly the gaps
// between them: N parts give N+1 gaps. Offer all of them.
const partsInOrder = () => {
  const parts = [];
  (S.lines || []).forEach(l => { if (!parts.includes(l.part)) parts.push(l.part); });
  return parts;
};
const shortPart = (s) => (s.length > 34 ? s.slice(0, 33) + '…' : s);

async function addScene() {
  if (!S) return toast('Still loading the project.', 'err');
  const nums = (S.lines || []).map(l => (l.part.match(/^Scene (\d+)$/) || [])[1]).filter(Boolean).map(Number);
  const next = nums.length ? Math.max.apply(null, nums) + 1 : 1;
  const parts = partsInOrder();
  // Numbered so two long part names that truncate to the same text still give
  // distinct options, since the choice comes back as its label.
  // The gap is carried as its index, never as its label — see the select
  // handling in ask() for why a label cannot be trusted to come back intact.
  const gaps = parts.map((p, i) => ({
    value: i,
    label: (i + 1) + '. ' + (i === 0
      ? 'at the start, before ' + shortPart(p)
      : 'between ' + shortPart(parts[i - 1]) + ' and ' + shortPart(p)),
  }));
  if (parts.length) gaps.push({value: parts.length, label: (parts.length + 1) + '. at the end, after ' + shortPart(parts[parts.length - 1])});
  const r = await ask('New part', [
    {key: 'part', label: 'part name', value: 'Scene ' + next},
    {key: 'text', label: 'first narration line', type: 'textarea', value: ''},
    ...(gaps.length ? [{key: 'where', label: 'position', type: 'select', options: gaps, value: String(gaps.length - 1)}] : []),
  ], 'create');
  if (!r || !r.part) return;
  const gap = Number(r.where);
  const place = !parts.length ? null : gap <= 0 ? {beforePart: parts[0]} : {afterPart: parts[gap - 1]};
  addLine(r.part, r.text, place);
}

function showMics() {
  const box = $('micpick'); setOverlay('micpick', true);
  while (box.children.length > 1) box.removeChild(box.lastChild);
  (S.mics || []).forEach(m => {
    const b = document.createElement('button'); b.className = 'btn'; b.textContent = m;
    b.onclick = async () => { await api('/api/device', {method:'POST', body: JSON.stringify({device: m})}); setOverlay('micpick', false); tick(); };
    box.appendChild(b);
  });
}

// The input level, and what it means. A microphone muted on the device is
// invisible everywhere else — Windows reports it live, the recorder writes a
// file of the right length — so this is the only place the studio can say so.
// Shown live while recording, and carried between takes by the last check.
function renderMic(rec) {
  const floor = typeof S.noSignalDb === 'number' ? S.noSignalDb : -80;
  const lvl = typeof S.recLevel === 'number' ? S.recLevel : null;
  const meter = $('meter');
  meter.classList.toggle('on', rec && lvl !== null);
  if (rec && lvl !== null) {
    // -60 dBFS to 0 across the bar: a read sits near the top, room tone near
    // the bottom, and a muted microphone pins it flat at zero width.
    const frac = Math.max(0, Math.min(1, (lvl + 60) / 60));
    $('meterfill').style.width = (frac * 100).toFixed(1) + '%';
    meter.classList.toggle('dead', lvl <= floor);
  }
  const warn = $('micwarn');
  let html = '';
  if (rec) {
    // Only after the capture has had a moment to start, or every take opens
    // with a false alarm while ffmpeg is still spinning the device up.
    if (lvl !== null && lvl <= floor && S.recSec > 1.2)
      html = 'NO SIGNAL — ' + esc(S.device || 'the microphone') + ' is muted or unplugged. ' +
             '<span class="lvl">nothing is being recorded</span>';
  } else if (S.micStatus && S.micStatus.error) {
    html = 'Could not open the microphone: <span class="lvl">' + esc(S.micStatus.error) + '</span>' +
           ' <button onclick="recheckMic()"' + (S.micChecking ? ' disabled' : '') + '>check again</button>';
  } else if (S.micStatus && S.micStatus.ok === false) {
    html = 'Microphone is silent — check the mute button on ' + esc(S.micStatus.device || 'it') + '. ' +
           '<span class="lvl">peak ' + Number(S.micStatus.peak).toFixed(0) + ' dBFS</span>' +
           ' <button onclick="recheckMic()"' + (S.micChecking ? ' disabled' : '') + '>check again</button>';
  }
  if (warn.dataset.sig !== html) { warn.innerHTML = html; warn.dataset.sig = html; }
}

window.recheckMic = async () => {
  const r = await api('/api/miccheck', {method: 'POST'});
  if (r.error) { toast(r.error, 'err'); return; }
  await tick();
  if (r.micStatus && r.micStatus.ok) toast('Microphone is live (peak ' + r.micStatus.peak.toFixed(0) + ' dBFS).', 'ok');
};

function render() {
  if (!S.lines.length) return;
  const L = S.lines[cur];
  if (cur !== lastRenderedLine) {
    const stage = $('readstage');
    const direction = lastRenderedLine < 0 || cur > lastRenderedLine ? 'line-next' : 'line-prev';
    stage.classList.remove('line-next', 'line-prev');
    // Restart the short entrance animation even when someone navigates quickly.
    void stage.offsetWidth;
    if (lastRenderedLine >= 0) stage.classList.add(direction);
    lastRenderedLine = cur;
  }
  const done = S.lines.filter(l => l.has).length;
  // in-scene position: which entry within the current scene
  const sceneLines = S.lines.filter(l => l.part === L.part);
  const posInScene = sceneLines.indexOf(L) + 1;
  const noun = L.auto ? 'take' : 'line';
  $('crumb').innerHTML = '<b>' + esc(L.part) + '</b> <span class="pos">&nbsp;·&nbsp; ' + noun + ' ' + posInScene + ' of ' + sceneLines.length + '</span>';
  $('crumb').title = L.part;
  $('text').textContent = L.text;
  $('text').className = L.auto ? 'label' : '';
  const rec = S.recording === cur;
  $('recbtn').className = rec ? 'rec' : '';
  $('recbtn').setAttribute('aria-pressed', rec ? 'true' : 'false');
  $('recbtn').setAttribute('aria-label', rec ? 'Stop recording' : 'Start recording');
  $('rectime').textContent = rec ? S.recSec.toFixed(1) + ' s' : (L.has ? 'recorded, press to retake' : 'press to record');
  renderMic(rec);
  $('progfill').style.width = (done / S.lines.length * 100) + '%';
  const anyAuto = S.lines.some(l => l.auto);
  $('progtext').textContent = done + ' of ' + S.lines.length + (anyAuto ? ' recorded' : ' lines recorded');
  let meta = '';
  if (L.st === 'cleaning') meta = 'cleaning…';
  else if (L.st && L.st.startsWith('error')) meta = '<span class="err">' + L.st + '</span>';
  else if (L.has) {
    // the lift is how far the anchor had to move this take; a big one means you
    // drifted off the microphone, which is worth knowing while you can retake it
    var lift = L.info && typeof L.info.lift === 'number' && Math.abs(L.info.lift) >= 1
      ? ' · lift ' + (L.info.lift > 0 ? '+' : '') + L.info.lift.toFixed(1) + ' dB' : '';
    // A measurement that could not be made comes across as null, never as a
    // number. Reading it as one throws here, and the throw takes the rest of
    // render() with it — the take chips, the player reload and the button
    // states all sit at whatever they said last, so the studio looks frozen
    // rather than wrong. Print what is known and leave out what is not.
    var secTxt = L.info && typeof L.info.sec === 'number' ? ' · ' + L.info.sec.toFixed(2) + ' s' : '';
    var peakTxt = L.info && L.info.peak != null && L.info.peak !== '-Infinity' ? ' · peak ' + L.info.peak + ' dB' : '';
    meta = '<span class="ok">✓ clean' + (L.info ? secTxt + peakTxt + lift : '') + '</span>';
  }
  else meta = 'no take yet';
  $('meta').innerHTML = meta;
  // one chip per take, newest last; the selected one is what finalize uses
  // A take with no cleaned file is either still in the queue or it failed. The
  // line's status says which; without it a failed take sits there claiming to
  // be cleaning for the rest of the session.
  const failed = Boolean(L.st && L.st.indexOf('error') === 0);
  const takesHtml = (L.takes || []).map(t =>
    '<span class="chip' + (t.k === L.sel ? ' sel' : '') + '" onclick="selTake(' + t.k + ')" title="click to listen and select">take ' + t.k +
    (t.sec != null ? ' · ' + t.sec.toFixed(1) + ' s' : t.clean ? '' : failed ? ' · failed' : ' · cleaning…') +
    '<span class="x" onclick="delTake(event,' + t.k + ')" title="delete this take">×</span></span>').join('');
  if (takesHtml !== lastTakesHtml) { $('takes').innerHTML = takesHtml; lastTakesHtml = takesHtml; }
  // reload the player when a new take lands or the selection changes
  const fp = cur + '|' + (L.sel ?? '') + '|' + (L.takes || []).map(t => t.k + (t.clean ? 'c' : '')).join(',');
  if (fp !== lastFP) { lastFP = fp; loadAudio(); }
  $('bg').textContent = [S.pending ? S.pending + ' take(s) cleaning in background' : '', S.finalMsg || ''].filter(Boolean).join('   |   ');

  const recording = S.recording != null;
  const locked = recording || S.finalizing || finalizeBusy;
  document.body.classList.toggle('is-recording', recording);
  document.body.classList.toggle('is-busy', Boolean(!recording && (S.finalizing || finalizeBusy || S.pending)));
  const state = $('systemstate');
  if (recording) { state.textContent = 'recording ' + S.recSec.toFixed(1) + 's'; state.className = 'rec'; }
  else if (S.finalizing || finalizeBusy) { state.textContent = 'finalizing'; state.className = 'busy'; }
  else if (S.pending) { state.textContent = 'cleaning ' + S.pending; state.className = 'busy'; }
  else { state.textContent = 'ready'; state.className = ''; }

  $('recbtn').disabled = Boolean(S.finalizing || finalizeBusy || recBusy || !S.device);
  $('prev').disabled = locked || cur <= 0;
  $('next').disabled = locked || cur >= S.lines.length - 1;
  ['addline','addscene','importopen','micbtn','settingsbtn','projopen','projnew'].forEach(id => { $(id).disabled = locked; });
  $('projsel').disabled = locked;
  $('finalize').disabled = locked || recBusy || S.pending > 0 || done !== S.lines.length;
  $('finalize').title = done !== S.lines.length
    ? 'Record every line before finalizing.'
    : S.pending > 0 ? 'Wait for background cleaning to finish.'
    : 'Normalize and publish the selected take of every line.';
  renderList();
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

window.goTo = (i) => {
  if (S && (S.recording != null || S.finalizing)) return;
  cur = i; render(); loadAudio();
};

window.renameLine = async (e, i) => {
  e.stopPropagation();
  const cur0 = S.lines[i];
  const r = await ask('Edit narration', [
    {key: 'text', label: 'text', type: 'textarea', value: cur0.text},
  ], 'save');
  if (!r || !r.text || r.text === cur0.text) return;
  const res = await api('/api/rename', {method:'POST', body: JSON.stringify({idx: i, text: r.text})});
  if (res.error) { toast(res.error, 'err'); return; }
  tick();
};

window.delLine = async (e, i) => {
  e.stopPropagation();
  const L = S.lines[i];
  const rec = (L.takes || []).length;
  const go = await confirmBox('Delete entry',
    '"' + L.text + '"' + (rec ? '\\n\\nIts ' + rec + ' recording(s) move with it.' : '') + '\\n\\nThe audio will be kept in this project\\'s .trash folder.',
    'delete', true);
  if (!go) return;
  const r = await api('/api/delline', {method:'POST', body: JSON.stringify({idx: i})});
  if (r.error) { toast(r.error, 'err'); return; }
  if (r.trash) toast('Entry moved to project trash.', 'ok');
  if (cur >= r.count) cur = Math.max(0, r.count - 1);
  lastFP = '';
  tick();
};

window.selTake = async (k) => {
  const L = S.lines[cur];
  if (L.sel === k) { $('player').src = '/audio/' + cur + '/' + k + '?t=' + Date.now(); $('player').play(); return; }
  const r = await api('/api/select', {method:'POST', body: JSON.stringify({idx: cur, k})});
  if (r.error) { toast(r.error, 'err'); return; }
  await tick();
  $('player').play();
};

window.delTake = async (e, k) => {
  e.stopPropagation();
  const go = await confirmBox('Delete take', 'Take ' + k + ' and its raw recording will move to this project\\'s .trash folder.', 'delete', true);
  if (!go) return;
  const r = await api('/api/deltake', {method:'POST', body: JSON.stringify({idx: cur, k})});
  if (r.error) { toast(r.error, 'err'); return; }
  if (r.trash) toast('Take moved to project trash.', 'ok');
  if (r.removedLine) cur = Math.max(0, cur - 1);
  lastFP = '';
  tick();
};

function loadAudio() {
  const L = S && S.lines[cur];
  $('player').src = L && (L.has || (L.takes && L.takes.length)) ? '/audio/' + cur + '?t=' + Date.now() : '';
}

async function toggleRec() {
  if (!S || recBusy || S.finalizing || finalizeBusy) return;
  recBusy = true;
  render();
  try {
    if (S.recording != null) {
      // scripted lines move on after their first take; scene recordings stay
      // put so the fresh take can be auditioned
      const L = S.lines[cur];
      const advance = !L.auto && (L.takes || []).length <= 1;
      const stopped = await api('/api/stop', {method:'POST'});
      if (stopped.error) { toast(stopped.error, 'err'); return; }
      await new Promise(resolve => setTimeout(resolve, 500));
      await tick();
      if (advance && cur < S.lines.length - 1 && S.recording == null) { cur++; render(); loadAudio(); }
    } else {
      // Prevent playback from leaking into a new microphone take.
      $('player').pause();
      const started = await api('/api/record/' + cur, {method:'POST'});
      if (started.error) { toast(started.error, 'err'); return; }
      await tick();
    }
  } catch (error) {
    toast('Recording action failed: ' + error.message, 'err');
  } finally {
    recBusy = false;
    await tick();
  }
}

function updSettingsLabels() {
  $('v_noise').textContent = $('s_noise').value + ' dB';
  $('v_deess').textContent = $('s_deess').value;
  $('v_presence').textContent = '+' + $('s_presence').value + ' dB';
  $('v_lufs').textContent = $('s_lufs').value + ' LUFS';
  $('v_level').textContent = Math.round($('s_level').value * 100) + '%';
  $('v_tone').textContent = Math.round($('s_tone').value * 100) + '%';
}
['s_noise','s_deess','s_presence','s_lufs','s_level','s_tone'].forEach(id => { $(id).oninput = updSettingsLabels; });

function openSettings() {
  if (!S || !S.settings) return;
  const st = S.settings;
  $('s_noise').value = st.noise; $('s_pf').checked = st.postfilter; $('s_deess').value = st.deess;
  $('s_presence').value = st.presence; $('s_comp').checked = st.compress; $('s_lufs').value = st.lufs;
  $('s_level').value = st.level; $('s_tone').value = st.tone;
  updSettingsLabels();
  setOverlay('settings', true);
}

async function saveSettings(reclean) {
  const settings = {
    noise: +$('s_noise').value, postfilter: $('s_pf').checked, deess: +$('s_deess').value,
    presence: +$('s_presence').value, compress: $('s_comp').checked, lufs: +$('s_lufs').value,
    level: +$('s_level').value, tone: +$('s_tone').value,
  };
  const r = await api('/api/settings', {method:'POST', body: JSON.stringify({settings})});
  if (r.error) { toast(r.error, 'err'); return; }
  if (reclean) {
    const q = await api('/api/reclean', {method:'POST'});
    if (q.error) toast(q.error, 'err');
  }
  setOverlay('settings', false);
  tick();
}

$('settingsbtn').onclick = openSettings;
$('micbtn').onclick = async () => {
  const r = await api('/api/device', {method:'POST', body: JSON.stringify({device: null})});
  if (r.error) { alert(r.error); return; }
  S = await api('/api/state');
  showMics();
};
$('ssave').onclick = () => saveSettings(false);
$('sreclean').onclick = () => saveSettings(true);
$('sclose').onclick = () => { setOverlay('settings', false); };
$('importbtn').onclick = () => doImport($('scripttext').value);
$('skipbtn').onclick = () => addScene();
$('addline').onclick = addLineHere;
$('addscene').onclick = addScene;
$('importopen').onclick = () => { importOpen = true; setImporter(true, true); };
$('importclose').onclick = () => { importOpen = false; setImporter(false, true); };
$('scriptfile').onchange = (e) => { const f = e.target.files[0]; if (f) f.text().then(doImport); };
document.addEventListener('dragover', (e) => { e.preventDefault(); $('importer').classList.add('drag'); });
document.addEventListener('dragleave', () => $('importer').classList.remove('drag'));
document.addEventListener('drop', (e) => {
  e.preventDefault();
  $('importer').classList.remove('drag');
  const f = e.dataTransfer.files[0];
  if (!f) return;
  if (!/\.(?:txt|md|markdown|json)$/i.test(f.name)) { toast('Choose a .txt, .md, .markdown or .json script file.', 'err'); return; }
  f.text().then(doImport);
});
async function switchProject(name, create) {
  const r = await api('/api/project', {method:'POST', body: JSON.stringify({name, create: !!create})});
  if (r.error) { toast(r.error, 'err'); tick(); return; }
  cur = 0; curInit = false; lastFP = ''; lastCurShown = -1; lastRenderedLine = -1; lastTakesHtml = ''; importOpen = false;
  await tick();
  return r;
}
$('projsel').onchange = (e) => switchProject(e.target.value, false);
$('projnew').onclick = async () => {
  const r = await ask('New project', [{key: 'name', label: 'project name', value: ''}], 'create');
  if (r && r.name) switchProject(r.name, true);
};

// Continue a project from its script.json: the file carries each line's
// permanent address (n / takePart), so dropping the matching takes folder
// alongside it reconnects every recording.
$('projopen').onclick = () => $('projfile').click();
$('projfile').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const text = await f.text();
  let entries;
  try {
    const parsed = JSON.parse(text);
    entries = Array.isArray(parsed) ? parsed : (parsed.parts ?? []);
  } catch {
    toast('That file is not valid JSON.', 'err');
    return;
  }
  if (!entries.length) { toast('No lines found in that file.', 'err'); return; }
  const suggested = f.name.replace(/\.json$/i, '').replace(/[._-]?script$/i, '') || 'project';
  const known = S ? (S.projects || []) : [];
  const r = await ask('Open project from file', [
    {key: '_n', type: 'note', text: f.name + ' — ' + entries.length + ' entries.\\n\\n' +
      'Load it into an existing project to merge by narration text, or into a new one to start from this script.'},
    {key: 'name', label: 'project', type: 'select', options: ['— new project —'].concat(known), value: '— new project —'},
    {key: 'fresh', label: 'name for the new project', value: suggested},
  ], 'load');
  if (!r) return;
  const makeNew = r.name === '— new project —';
  const target = makeNew ? r.fresh : r.name;
  if (!target) { toast('Give the project a name.', 'err'); return; }
  const sw = await switchProject(target, makeNew);
  if (!sw) return;
  doImport(text);
};
// the empty space under the last line is the end of the script
$('list').addEventListener('dragover', (e) => {
  if (dragFrom == null || e.target !== $('list')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  setDropAt(S.lines.length);
});
$('list').addEventListener('drop', (e) => dropRow(e));

$('recbtn').onclick = toggleRec;
$('prev').onclick = () => { cur = Math.max(0, cur - 1); render(); loadAudio(); };
$('next').onclick = () => { cur = Math.min(S.lines.length - 1, cur + 1); render(); loadAudio(); };
$('finalize').onclick = async () => {
  if (finalizeBusy || S.finalizing || S.pending) return;
  const done = S.lines.filter(l => l.has).length;
  const go = await confirmBox('Finalize',
    'The selected take of every line is normalized to one loudness (' + S.settings.lufs +
    ' LUFS measured across the whole read) and written to final/ as numbered clips plus a duration manifest.\\n\\n' +
    done + ' of ' + S.lines.length + ' lines are recorded.',
    'finalize');
  if (!go) return;
  finalizeBusy = true;
  render();
  try {
    const r = await api('/api/finalize', {method:'POST'});
    if (r.error) toast(r.error, 'err');
    await tick();
  } catch (error) {
    toast('Could not start finalization: ' + error.message, 'err');
  } finally {
    finalizeBusy = false;
    if (S) render();
  }
};
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT' || !S || !S.lines.length) return;
  if (modalOpen() || $('settings').classList.contains('open')) return;
  if (e.repeat) { if (e.code === 'Space') e.preventDefault(); return; }
  // alt + up/down walks the current entry through the script one step at a time
  if (e.altKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) {
    e.preventDefault();
    if (S.recording != null || S.finalizing) return;
    const up = e.code === 'ArrowUp';
    if (up ? cur > 0 : cur < S.lines.length - 1) moveLine(cur, up ? cur - 1 : cur + 2);
    return;
  }
  if (e.code === 'Space') { e.preventDefault(); toggleRec(); }
  if (e.code === 'ArrowRight') $('next').click();
  if (e.code === 'ArrowLeft') $('prev').click();
});

$('mok').onclick = () => closeModal(true);
$('mcancel').onclick = () => closeModal(false);
$('modal').onclick = (e) => { if (e.target === $('modal')) closeModal(false); };
// Enter confirms, Escape cancels. A textarea keeps Enter for line breaks and
// takes Ctrl+Enter instead, since narration is often more than one line.
$('modal').addEventListener('keydown', (e) => {
  if (!modalOpen()) return;
  if (e.key === 'Escape') { e.preventDefault(); closeModal(false); }
  if (e.key === 'Enter') {
    const inTextarea = e.target.tagName === 'TEXTAREA';
    if (!inTextarea || e.ctrlKey || e.metaKey) { e.preventDefault(); closeModal(true); }
  }
});

tick();
setInterval(tick, 800);
</script>
</body>
</html>`;

// The page script lives inside a template literal, so a single-escaped \n in a
// quoted string becomes a real line break and kills the entire script at parse
// time — the app then serves a page where nothing at all responds. Compiling it
// here (without running it) turns that into a startup error instead.
const checkPageScript = () => {
  const src = HTML.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  try {
    new Function(src);
  } catch (e) {
    console.error(`the page script does not parse: ${e.message}`);
    console.error('a literal "\\n" inside the HTML template literal is the usual cause; it needs to be "\\\\n".');
    return false;
  }
  return true;
};

// ---- boot ----
fs.rmSync(TMP_DIR, {recursive: true, force: true});
// One work directory must have one server. The old behavior silently walked to
// 4322, 4323, ... and allowed several stale processes to overwrite the same
// script.json. A busy port now means "use the already-open studio".
const boot = (port) => {
  const url = `http://127.0.0.1:${port}`;
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`VO Studio is already running at ${url}. A second instance was not started.`);
      if (!process.argv.includes('--no-open')) {
        spawn(process.platform === 'win32' ? 'cmd' : 'open', process.platform === 'win32' ? ['/c', 'start', '', url] : [url], {stdio: 'ignore', detached: true});
      }
      process.exitCode = 0;
      return;
    }
    console.error(e.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`VO Studio ${APP_VERSION} → ${url}`);
    if (lines.length) console.log(`script: ${SCRIPT_FILE} (${lines.length} lines)`);
    else console.log('no script.json yet, paste or drop your script in the browser window');
    console.log(`denoise: DeepFilterNet (${DF_EXE})`);
    if (!process.argv.includes('--no-open')) {
      spawn(process.platform === 'win32' ? 'cmd' : 'open', process.platform === 'win32' ? ['/c', 'start', '', url] : [url], {stdio: 'ignore', detached: true});
    }
    // Answer "is the microphone actually live" before the first take rather
    // than after it. Only the instance that actually took the port does this —
    // a refused second copy must not reach for the device. Nothing waits on it.
    micCheck().then((m) => {
      if (!m) return;
      if (m.error) console.log(`microphone check: could not open ${device} — ${m.error}`);
      else if (m.ok === false) console.log(`microphone check: NO SIGNAL (peak ${m.peak.toFixed(1)} dBFS) — ${device} is muted or unplugged`);
      else console.log(`microphone check: ok (peak ${m.peak.toFixed(1)} dBFS)`);
    });
  });
};
const main = async () => {
  try {
    await ensureDF();
  } catch (e) {
    console.error(`DeepFilterNet is required and the automatic download failed: ${e.message}`);
    console.error('Get deep-filter for Windows from https://github.com/Rikorose/DeepFilterNet/releases');
    console.error('and put it next to vo-studio.mjs, then run the app again.');
    process.exit(1);
  }
  if (!checkPageScript()) process.exit(1);
  if (process.argv.includes('--setup')) {
    console.log('setup complete, DeepFilterNet is in place');
    return;
  }
  // choose the active project: --project wins, else the last used, else default
  migrateOldLayout();
  const forced = arg('--project', null);
  const active = forced ? slugProject(forced) : loadCfg().activeProject ?? (listProjects()[0] || 'default');
  loadProject(active);
  console.log(`project: ${active}`);
  boot(PORT);
};

// Used by the desktop shell. Browser mode still uses the EventSource liveness
// logic above. The short delay lets ffmpeg's recorder close event enqueue its
// final cleaning job before queueTail is observed.
export const shutdownStudio = async () => {
  if (recIdx != null) stopRec();
  await new Promise((resolve) => setTimeout(resolve, 400));
  await queueTail;
  if (finalizeTask) await finalizeTask;
  for (const client of clients) client.end();
  clients.clear();
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
};

main();
