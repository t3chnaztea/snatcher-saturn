importScripts('patcher-errors.js', 'checks.js', 'disc.js', 'vendor/BinFile.js', 'vendor/RomPatcher.format.vcdiff.js', 'vendor/sha256.umd.min.js');

const C = SnatcherChecks;
const status = (message, progress) => postMessage({message, progress});
let context = {};
async function hash(data, algorithm = 'SHA-256') {
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, data));
  return Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
}
async function loadAsset(url, info, progress = 1) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    let timer, permanent = false;
    function resetDeadline() {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), 15000);
    }
    try {
      resetDeadline();
      const response = await fetch(url, {
        signal: controller.signal,
        cache: attempt > 1 ? 'reload' : info ? 'default' : 'no-cache'
      });
      if (!response.ok) {
        permanent = response.status < 500 && ![408, 429].includes(response.status);
        throw Error('HTTP ' + response.status);
      }
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0, lastPercent = -1;
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        resetDeadline();
        chunks.push(value);
        size += value.length;
        if (info) {
          if (size > info.bytes) throw Error('Unexpected patch size');
          const percent = Math.floor(size * 100 / info.bytes);
          if (percent !== lastPercent) {
            status('Downloading patch… ' + percent + '%', progress + percent / 10);
            lastPercent = percent;
          }
        }
      }
      clearTimeout(timer);
      const blob = new Blob(chunks);
      if (!info) return JSON.parse(await blob.text());
      const bytes = await blob.arrayBuffer();
      if (size !== info.bytes || await hash(bytes) !== info.sha256) throw Error('Patch checksum mismatch');
      return bytes;
    } catch (error) {
      if (permanent || attempt === 3) {
        const reason = controller.signal.aborted ? 'download stalled' : error.message;
        throw C.downloadError(url, reason);
      }
      status('Retrying download (' + (attempt + 1) + ' of 3)…', progress);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    await new Promise(resolve => setTimeout(resolve, 500 * attempt));
  }
}

async function applyPatch(source, name, release) {
  const progress = name === 'retail' ? 35 : 52;
  const packed = await loadAsset('patches/' + name + '.vcd.gz', release.patches[name], progress);
  status('Applying verified patch…', progress + 10);
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const patch = new BinFile(await new Response(stream).arrayBuffer());
  return VCDIFF.fromFile(patch).apply(new BinFile(source), false)._u8array;
}

async function patchDisc(files, key) {
  const missing = [!self.crypto?.subtle && 'Web Crypto (needs https)', !self.DecompressionStream && 'DecompressionStream'].filter(Boolean);
  if (missing.length) throw C.workerUnsupported(missing);
  context = {size: files.reduce((n, f) => n + f.size, 0)};
  const release = await loadAsset('release.json');
  C.setup(release);
  const variant = release.variants[key];
  if (!variant) throw Error('Unknown restoration choices.');
  const picked = await C.pick(files);
  if (picked) throw picked;
  const cues = files.filter(f => /\.cue$/i.test(f.name));
  const cueText = await cues[0].text();
  const cueSha = await hash(new TextEncoder().encode(cueText));
  const outputCue = PatcherErrors.check({name: cues[0].name, size: cues[0].size, head: new Uint8Array(1), sha256: cueSha});
  if (outputCue?.code === 'ALREADY_PATCHED') throw outputCue;
  let tracks;
  try { tracks = readCue(cueText, files.filter(f => f !== cues[0])); } catch (err) { throw C.fromCue(err); }
  status('Checking the data track…', 2);
  const track = await C.dataTrack(tracks[0], release, async bytes => hash(await tracks[0].file.slice(0, bytes).arrayBuffer()));
  if (track) throw track;
  if (tracks[0].end !== release.sourceSectors) throw Error('This disc has the wrong data track size. Use the original US Sega CD release.');
  status('Verifying US retail data track…', 4);
  let raw = new Uint8Array(await tracks[0].file.slice(0, release.sourceSectors * RAW_SECTOR).arrayBuffer());
  const sha1 = await hash(raw, 'SHA-1');
  context.sha1 = sha1;
  const mismatch = C.dataChecksum(tracks[0], raw.subarray(0, 65536), sha1);
  if (mismatch || sha1 !== C.TRACK1_SHA1) throw mismatch || Error('Track 01 does not match the original US Sega CD disc.');
  const audio = [], cue = ['FILE "snatcher-saturn.bin" BINARY','  TRACK 01 MODE1/2352','    INDEX 01 00:00:00'];
  let pos = variant.sectors, silentFirstGap = false;
  for (const t of tracks.slice(1)) {
    status('Verifying audio track ' + t.number + ' of 21…', 6 + t.number);
    const ref = release.audio[t.number], gap = t.play - t.start;
    const label = 'Track ' + String(t.number).padStart(2, '0');
    if (t.end - t.play !== ref.sectors) throw C.audioLength(t.number, t.end - t.play, ref.sectors);
    if ((gap && gap !== ref.pregap) || (t.pregap !== undefined && t.pregap !== ref.pregap)) throw C.audioLength(t.number, gap || t.pregap, ref.pregap, 'pregap');
    const playable = t.file.slice(t.play * RAW_SECTOR, t.end * RAW_SECTOR);
    const audioSha = await hash(await playable.arrayBuffer());
    if (audioSha !== ref.sha256) throw C.trackChecksum(label + ' (audio)', ref.sectors, ref.sha256, audioSha);
    let pregap;
    if (gap) {
      pregap = t.file.slice(t.start * RAW_SECTOR, t.play * RAW_SECTOR);
      const gapSha = await hash(await pregap.arrayBuffer());
      if (gapSha !== ref.pregap_sha256) throw C.trackChecksum(label + ' pregap', ref.pregap, ref.pregap_sha256, gapSha);
    } else {
      pregap = new Blob([new Uint8Array(ref.pregap * RAW_SECTOR)]);
      if (t.number === 2) silentFirstGap = true;
    }
    audio.push(pregap, playable);
    cue.push('  TRACK ' + String(t.number).padStart(2,'0') + ' AUDIO',
             '    INDEX 00 ' + timecode(pos), '    INDEX 01 ' + timecode(pos + ref.pregap));
    pos += ref.sectors + ref.pregap;
  }
  status('Applying the Saturn port…', 35);
  let dict = makeDictionary(raw, release); raw = null;
  let iso = await applyPatch(dict, 'retail', release); dict = null;
  if (key !== 'retail') {
    status('Applying your restorations…', 52);
    iso = await applyPatch(iso, key, release);
  }
  if (await hash(iso) !== variant.isoHash) throw Error('Patched ISO verification failed.');
  status('Encoding Saturn data sectors…', 64);
  let encoded = encodeTrack(iso, fraction => status('Encoding Saturn data sectors… ' + Math.floor(fraction * 100) + '%', 64 + 12 * fraction)); iso = null;
  if (await hash(encoded) !== variant.dataHash) throw Error('Saturn data track verification failed.');
  const bin = new Blob([encoded, ...audio], {type:'application/octet-stream'}); encoded = null;
  const outText = cue.join('\n') + '\n';
  if (await hash(new TextEncoder().encode(outText)) !== variant.cueHash) throw Error('Output CUE verification failed.');
  const hasher = await hashwasm.createSHA256(); hasher.init();
  const chunk = 8 * 1024 * 1024;
  for (let at = 0; at < bin.size; at += chunk) {
    status('Checking the finished Saturn BIN…', 77 + Math.floor(22 * at / bin.size));
    hasher.update(new Uint8Array(await bin.slice(at, at + chunk).arrayBuffer()));
  }
  const binHash = hasher.digest();
  if (binHash !== (silentFirstGap ? variant.silentGapHash : variant.fullHash)) throw Error('Finished BIN verification failed.');
  return {bin, cue: new Blob([outText], {type:'text/plain'}), binHash, cueHash:variant.cueHash};
}

self.onmessage = async ({data}) => {
  try { postMessage({result: await patchDisc(data.files, data.key)}); }
  catch (err) {
    // Catalog and repo errors pass through. Anything else becomes OUT_OF_MEMORY, FILE_UNREADABLE or UNEXPECTED
    // with a diagnostic line (no file names, no stack trace).
    const e = PatcherErrors.fromException(err, context);
    postMessage({error: JSON.parse(JSON.stringify(e))});
  }
};
