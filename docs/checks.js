/* checks.js: Snatcher Saturn input checks on top of the shared patcher-errors.js catalog.
 * Loads after patcher-errors.js (and disc.js in the worker). Runs on the page, in the worker and in Node tests.
 */
(function (root) {
  'use strict';
  const P = root.PatcherErrors || (typeof require === 'function' ? require('./patcher-errors.js') : null);
  const RAW = 2352;
  const HEAD = 64 * 1024;
  const SERIAL = 'T-95035';
  const RELEASE = 'Snatcher for Sega CD (USA)';
  const REPO = 't3chnaztea/snatcher-saturn';
  // The catalog appends '#<code>' itself, so this stays anchor-free. The README rows carry those anchors.
  const HELP = 'https://github.com/' + REPO;
  const SYNC = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];
  const OPTIONS = { bar: 'Outer Heaven costumes', lisa: 'Lisa\u2019s apartment artwork', dates: 'Database dates' };

  const api = {
    VERSION: '2026.12.20',
    // Track 01 as listed on Redump (disc 20559). Only the SHA-1 is checked; MD5 and CRC32 are quoted for comparison.
    TRACK1_SHA1: '1f4164205ed736a0d9a03eb7972868e9aa737d35',
    TRACK1_MD5: '8a4f5185fa0754e073e331bebd91bbb4',
    TRACK1_CRC32: '13ad0387',
    TRACKS: 21,
    OPTIONS,
  };

  // Base config: enough for format errors before release.json loads.
  function base() {
    return { project: 'snatcher-saturn', version: api.VERSION, repo: REPO, troubleshootingUrl: HELP, release: RELEASE,
      redump: { url: 'http://redump.org/disc/20559/', title: 'Snatcher (USA)' }, accepted: [], patched: [], known: [], headerIds: [SERIAL], extensions: ['cue', 'bin'] };
  }
  P.configure(base());

  function variantLabel(key) {
    const [art, dates] = [key.replace(/-dates$/, ''), /-dates$/.test(key)];
    const parts = { retail: [], bar: [OPTIONS.bar], lisa: [OPTIONS.lisa], both: [OPTIONS.bar, OPTIONS.lisa] }[art] || [art];
    if (dates) parts.push(OPTIONS.dates);
    return parts.length ? parts.join(', ') : 'US retail';
  }

  // Full config once release.json is in: the pinned data track, plus every Saturn output this patcher makes.
  function setup(release) {
    const patched = [];
    const seen = new Set();
    const add = (label, sha256) => { if (sha256 && !seen.has(sha256)) { seen.add(sha256); patched.push({ label, sha256 }); } };
    for (const [key, v] of Object.entries(release.variants || {})) {
      const name = variantLabel(key);
      add('Saturn CUE sheet', v.cueHash);
      add('Saturn BIN (' + name + ')', v.fullHash);
      add('Saturn BIN (' + name + ')', v.silentGapHash);
      add('Saturn data track (' + name + ')', v.dataHash);
    }
    P.configure(Object.assign(base(), {
      accepted: [{ label: 'Track 01 (data)', bytes: release.sourceSectors * RAW, sha1: api.TRACK1_SHA1, md5: api.TRACK1_MD5, crc32: api.TRACK1_CRC32 }],
      patched,
    }));
    return P.config;
  }

  // Run fn with a temporary catalog config, then restore it.
  function withConfig(patch, fn) {
    const saved = P.config;
    P.configure(Object.assign({}, saved, patch));
    try { return fn(); } finally { P.configure(saved); }
  }

  // Errors this repo adds to the catalog. Same shape as catalog errors, so render() and fromException() treat them alike.
  function repoError(code, title, detail, next, extra) {
    return Object.assign({ code, title, detail, next, help: HELP + '#' + code.toLowerCase().replace(/_/g, '-') }, extra || {});
  }

  const hasSync = (b) => SYNC.every((v, i) => b[i] === v);
  const ascii = (b, off, len) => { let s = ''; for (let i = 0; i < len && off + i < b.length; i++) s += String.fromCharCode(b[off + i]); return s; };

  // Header ID: Sega CD serial from the boot header (0x180), or the catalog's Saturn product + area.
  function headerId(head) {
    const b = head || new Uint8Array(0);
    const at = hasSync(b) ? 16 : 0;
    if (ascii(b, at, 14) === 'SEGADISCSYSTEM') {
      const m = /T-?\s*\d{4,5}/.exec(ascii(b, at + 0x180, 14));
      return m ? m[0].replace(/\s/g, '') : '';
    }
    if (ascii(b, at, 15) === 'SEGA SEGASATURN') return P.headerId(b);
    return '';
  }

  async function readHead(file, start = 0) {
    return new Uint8Array(await file.slice(start, start + HEAD).arrayBuffer());
  }

  const isCue = (f) => /\.cue$/i.test(f.name);
  const list = (items, max = 4) => items.length <= max ? items.join(', ') : items.slice(0, max).join(', ') + ' and ' + (items.length - max) + ' more';
  const pad = (n) => String(n).padStart(2, '0');

  // Light CUE scan: FILE names, their track numbers and modes. readCue() still does the strict parse.
  function scanCue(text) {
    const files = [];
    let cur = null;
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim();
      let m;
      if ((m = /^FILE\s+"([^"]+)"\s+(\S+)/i.exec(line)) || (m = /^FILE\s+(\S+)\s+(\S+)/i.exec(line))) {
        cur = { name: m[1].split(/[\\/]/).pop(), type: m[2].toUpperCase(), tracks: [] };
        files.push(cur);
      } else if ((m = /^TRACK\s+(\d+)\s+(\S+)/i.exec(line)) && cur) {
        cur.tracks.push({ number: Number(m[1]), mode: m[2].toUpperCase() });
      }
    }
    return files;
  }

  const isoError = (name) => repoError('ISO_DATA_TRACK', 'That data track is an ISO, not a raw BIN.',
    (name ? name + ' has' : 'It has') + ' 2048-byte sectors. The patcher needs the raw 2352-byte data track from a BIN/CUE dump, plus all 20 audio tracks.',
    'Re-dump the disc as BIN/CUE (raw mode). ISO plus audio files (ISO/WAV, ISO/MP3) won\'t work.');

  // Checks on pick: formats, which files are there, and how the CUE lines up with them. No hashing.
  // Returns an error object or null.
  async function pick(files) {
    files = Array.from(files || []);
    if (!files.length) return null;
    const heads = new Map();
    for (const f of files) {
      const head = await readHead(f);
      heads.set(f, head);
      // headerId '' skips the catalog's header check here; worker() does it after the already-patched check.
      const e = P.check({ name: f.name, head, headerId: '' });
      if (e) return e;
      const s = P.sniff(head, f.name);
      if (!isCue(f) && (s.id === 'iso9660' || s.ext === 'iso' || (s.id === 'segacd' && !hasSync(head)))) return isoError(f.name);
    }
    const cues = files.filter(isCue);
    const bins = files.filter((f) => !isCue(f));
    if (!cues.length) {
      return repoError('MISSING_CUE', 'No CUE sheet selected.',
        `You picked ${bins.length} file${bins.length === 1 ? '' : 's'} but no .cue. The CUE tells the patcher where each of the 21 tracks starts.`,
        'Pick the .cue from your dump together with its BIN files. Select them all at once, or drop them all together.');
    }
    if (cues.length > 1) {
      return repoError('MULTIPLE_CUES', `You picked ${cues.length} CUE sheets.`, 'Found: ' + list(cues.map((f) => f.name)) + '.', 'Pick one CUE and only the BIN files it lists.');
    }
    if (!bins.length) return P.check({ name: cues[0].name, head: heads.get(cues[0]), headerId: '', sheetAlone: true });

    const listed = scanCue(await cues[0].text());
    if (!listed.length) {
      return repoError('BAD_CUE', 'That CUE sheet lists no files.', 'It has no FILE lines, so it isn\'t a BIN/CUE sheet for this disc.', 'Use the CUE that came with your dump, unedited.');
    }
    const iso = listed.find((f) => f.tracks.some((t) => /\/2048$/.test(t.mode)) || /^(MP3|WAVE|AIFF|OGG|FLAC)$/.test(f.type));
    if (iso) return isoError(iso.name);
    const picked = new Set(bins.map((f) => f.name.toLowerCase()));
    const named = new Set(listed.map((f) => f.name.toLowerCase()));
    const missing = listed.filter((f) => !picked.has(f.name.toLowerCase()));
    if (missing.length) {
      const what = missing.map((f) => f.name + (f.tracks.length ? ' (Track ' + f.tracks.map((t) => pad(t.number)).join(', ') + ')' : ''));
      return repoError('MISSING_TRACKS', `${missing.length} BIN file${missing.length === 1 ? ' is' : 's are'} missing.`,
        'The CUE lists ' + list(what) + `, but you didn't pick ${missing.length === 1 ? 'it' : 'them'}.`,
        'Pick the CUE and every BIN it lists in one go. If a file is renamed, put its old name back.', { missing: missing.map((f) => f.name) });
    }
    const extra = bins.filter((f) => !named.has(f.name.toLowerCase()));
    if (extra.length) {
      return repoError('EXTRA_FILES', `${extra.length} file${extra.length === 1 ? ' isn\'t' : 's aren\'t'} in the CUE.`,
        'The CUE doesn\'t list ' + list(extra.map((f) => f.name)) + '.', 'Pick only the CUE and the BIN files it lists.', { extra: extra.map((f) => f.name) });
    }
    const count = listed.reduce((n, f) => n + f.tracks.length, 0);
    if (count !== api.TRACKS) {
      return repoError('TRACK_COUNT', `The CUE lists ${count} track${count === 1 ? '' : 's'}. The US disc has 21.`,
        'The US disc is one data track and 20 audio tracks. A different count means a different release or an incomplete dump.', 'Use your own clean dump of ' + RELEASE + '.');
    }
    return null;
  }

  // readCue() failures, as troubleshooting errors.
  function fromCue(e) {
    if (!e || !e.message || (e.code && e.title)) return e;
    const code = e.cueCode || 'BAD_CUE';
    if (code === 'BIN_NOT_RAW') return repoError(code, `${e.fileName} isn't a raw BIN.`, 'Its size isn\'t a whole number of 2352-byte sectors, so it\'s cut short, an ISO or a different format.', 'Re-dump the disc as BIN/CUE (raw mode).');
    if (code === 'MISSING_TRACKS') return repoError(code, '1 BIN file is missing.', 'The CUE lists ' + e.fileName + ', but you didn\'t pick it.', 'Pick the CUE and every BIN it lists in one go.');
    if (code === 'EXTRA_FILES') return repoError(code, 'Some files aren\'t in the CUE.', e.message, 'Pick only the CUE and the BIN files it lists.');
    if (code === 'TRACK_COUNT') return repoError(code, 'The CUE doesn\'t match the US disc.', 'The US disc is one data track and 20 audio tracks, in one combined BIN or 21 split BINs.', 'Use your own clean dump of ' + RELEASE + '.');
    return repoError('BAD_CUE', 'The CUE sheet doesn\'t match the US disc layout.', e.message, 'Use the CUE that came with your dump, unedited.');
  }

  // Data track: format, already patched, header, size. Before the slow SHA-1.
  // hashTrack(byteLength) returns the SHA-256 of the first byteLength bytes of the data track.
  async function dataTrack(track, release, hashTrack) {
    const head = await readHead(track.file, track.start * RAW);
    const bytes = (track.end - track.start) * RAW;
    if (!hasSync(head)) return isoError(track.file.name);
    const hid = headerId(head);
    const saturn = P.sniff(head, track.file.name).id === 'saturn';
    const sizes = Object.values(release.variants || {}).map((v) => v.sectors * RAW);
    if (saturn || sizes.includes(bytes)) {
      const e = P.check({ name: track.file.name, size: bytes, head, headerId: hid, label: 'Track 01', sha256: await hashTrack(bytes) });
      if (e && e.code === 'ALREADY_PATCHED') return e;
    }
    return P.check({ name: track.file.name, size: bytes, head, headerId: hid, label: 'Track 01' });
  }

  // SHA-1 of Track 01 against the pin. Null when it matches.
  function dataChecksum(track, head, sha1) {
    return P.check({ name: track.file.name, size: (track.end - track.start) * RAW, head, headerId: headerId(head), label: 'Track 01', sha1 });
  }

  function audioLength(number, gotSectors, wantSectors, what = 'audio') {
    return repoError('TRACK_SIZE', `Track ${pad(number)} is the wrong length.`,
      `Its ${what} is ${gotSectors.toLocaleString('en-US')} sectors (${(gotSectors * RAW).toLocaleString('en-US')} bytes). The US disc's Track ${pad(number)} ${what} is ${wantSectors.toLocaleString('en-US')} sectors (${(wantSectors * RAW).toLocaleString('en-US')} bytes).`,
      'That track is cut short, padded or from a different release. Use your own clean dump. If you edited the CUE, put the original back.');
  }

  // Per-track SHA-256 mismatch, naming the track. label like 'Track 05 (audio)'.
  // redump: false when the pin is the older rip's, not Redump's, so the text says "your own clean dump".
  function trackChecksum(label, sectors, sha256Want, sha256Got, redump = true) {
    return withConfig({ accepted: [{ label, bytes: sectors * RAW, sha256: sha256Want }], patched: [], headerIds: [], redump: redump ? P.config.redump : null },
      () => P.check({ name: label, size: sectors * RAW, label, sha256: sha256Got }));
  }

  function downloadError(url, reason) {
    return repoError('DOWNLOAD_FAILED', 'The patch download didn\'t finish.', `Couldn't load ${url} (${reason}). Your disc files are fine.`, 'Check your connection and try again. A VPN or ad blocker can also block it.');
  }

  function workerUnsupported(missing) {
    return repoError('BROWSER_UNSUPPORTED', 'This browser can\'t run the patcher.', 'Missing: ' + missing.join(', ') + '.', 'Use desktop Chrome or Firefox.');
  }

  // Patch-time warning for the Uncut restorations. Nothing in this port has run on a real Saturn yet, so the
  // advice line says what the default has instead of the catalog's "use the defaults" line.
  function restorationWarning(ticked) {
    return P.betaWarning(ticked.map((k) => OPTIONS[k] || k), 'build checks',
      'US retail (all three off) is the build with the full Beetle Saturn playthrough. Nothing in this port has run on a real Saturn yet.');
  }

  // ---------- audio: the pins, or the Redump alignment converted back to them ----------
  // The pins come from an older rip. Redump's audio stream is that rip's stream 200 bytes (50 samples) on:
  // redump[i] = pinned[i + 200], with 200 zero bytes at Redump's end. Every stored pregap and audio track is one
  // stream, in the order the patcher reads them, from split BINs or one BIN. When Track 02 misses its pins, convert:
  // 200 zero bytes + stream[0 : len - 200]. Every playable track then matches the existing pins and Track 02's pregap
  // is silent, which is the disc the worker already builds (and checks against silentGapHash) for dumps without
  // stored pregaps. A wrong guess fails the pins, so it can never produce an unverified disc.
  const SHIFT = 200;

  // tracks: readCue() output; ref: release.audio; redumpRef: release.audioRedump (optional, names the alignment
  // in errors); hash(Uint8Array) -> hex SHA-256; onTrack(number, converting) reports progress.
  // Returns {parts, silentFirstGap, alignment}: parts is the output audio in order (File slices and zero arrays).
  async function verifyAudio(tracks, ref, hash, onTrack, redumpRef) {
    const segs = [];
    const layout = [];
    let length = 0;
    for (const t of tracks.slice(1)) {
      const r = ref[t.number];
      const gap = t.play - t.start;
      if (t.end - t.play !== r.sectors) throw audioLength(t.number, t.end - t.play, r.sectors);
      if ((gap && gap !== r.pregap) || (t.pregap !== undefined && t.pregap !== r.pregap)) throw audioLength(t.number, gap || t.pregap, r.pregap, 'pregap');
      const entry = { number: t.number, pregap: null, audio: null, gapSectors: r.pregap };
      const add = (kind, from, to, pins) => {
        const seg = { kind, number: t.number, file: t.file, from, to, start: length, len: to - from, pins };
        length += seg.len;
        segs.push(seg);
        return seg;
      };
      const alt = redumpRef && redumpRef[t.number];
      if (gap) entry.pregap = add('pregap', t.start * RAW, t.play * RAW, { pinned: r.pregap_sha256, redump: alt && alt.pregap_sha256, sectors: r.pregap });
      entry.audio = add('audio', t.play * RAW, t.end * RAW, { pinned: r.sha256, redump: alt && alt.sha256, sectors: r.sectors });
      layout.push(entry);
    }

    // Pieces of the stream in [a, b), moved back by `back` bytes with zeros in front: {file, from, to} or zeros.
    function view(back, a, b) {
      const out = [];
      if (a < back) out.push(new Uint8Array(Math.min(b, back) - a));
      const lo0 = Math.max(a, back) - back, hi0 = b - back;
      for (const s of segs) {
        const lo = Math.max(lo0, s.start), hi = Math.min(hi0, s.start + s.len);
        if (lo < hi) out.push({ file: s.file, from: s.from + lo - s.start, to: s.from + hi - s.start });
      }
      return out;
    }
    async function read(pieces) {
      const chunks = [];
      for (const p of pieces) chunks.push(p instanceof Uint8Array ? p : new Uint8Array(await p.file.slice(p.from, p.to).arrayBuffer()));
      if (chunks.length === 1) return chunks[0];
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) { out.set(c, at); at += c.length; }
      return out;
    }
    // First segment that misses want(seg) under this view, or null when all pass.
    async function miss(back, want) {
      for (const s of segs) {
        if (onTrack) onTrack(s.number, back > 0);
        const got = await hash(await read(view(back, s.start, s.start + s.len)));
        if (got !== want(s)) return { seg: s, got, want: want(s) };
      }
      return null;
    }
    const fail = (m, redump) => {
      const label = 'Track ' + pad(m.seg.number) + (m.seg.kind === 'audio' ? ' (audio)' : ' pregap');
      return trackChecksum(label, m.seg.pins.sectors, m.want, m.got, redump);
    };

    let alignment = 'pinned';
    const first = await miss(0, (s) => s.pins.pinned);
    if (first) {
      // Track 02 decides the alignment. A miss after it means Track 02 matched the pins: no mixing.
      if (first.seg.number !== 2) throw fail(first, false);
      const two = segs.find((s) => s.number === 2 && s.kind === 'pregap');
      const silent = two ? await hash(new Uint8Array(two.len)) : null;
      const converted = await miss(SHIFT, (s) => (s === two ? silent : s.pins.pinned));
      if (converted) {
        // Tell the user what they have: a Redump-aligned rip with a bad track, or the older rip with a bad Track 02.
        // Name the first track that misses its Redump pin, as picked: that's the number redump.org lists.
        if (!redumpRef) throw fail(first, false);
        throw fail((await miss(0, (s) => s.pins.redump)) || converted, true);
      }
      alignment = 'redump';
    }

    const back = alignment === 'redump' ? SHIFT : 0;
    const blob = (p) => (p instanceof Uint8Array ? p : p.file.slice(p.from, p.to));
    const parts = [];
    let silentFirstGap = alignment === 'redump';
    for (const e of layout) {
      if (e.pregap) parts.push(...view(back, e.pregap.start, e.pregap.start + e.pregap.len).map(blob));
      else {
        parts.push(new Uint8Array(e.gapSectors * RAW));
        if (e.number === 2) silentFirstGap = true;
      }
      parts.push(...view(back, e.audio.start, e.audio.start + e.audio.len).map(blob));
    }
    return { parts, silentFirstGap, alignment };
  }

  Object.assign(api, { verifyAudio, SHIFT, setup, base, headerId, pick, scanCue, fromCue, dataTrack, dataChecksum, audioLength, trackChecksum, downloadError, workerUnsupported, restorationWarning, repoError, variantLabel, RELEASE, HELP });
  root.SnatcherChecks = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
