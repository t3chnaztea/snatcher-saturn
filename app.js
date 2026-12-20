'use strict';
const $ = id => document.getElementById(id);
const P = PatcherErrors, C = SnatcherChecks;
let worker = null, files = [], urls = [], picking = 0, envWarning = null, blocked = false;
const context = () => ({size: files.reduce((n, f) => n + f.size, 0)});
function problem(error) {
  if (!error) { $('problem').hidden = true; $('problem').replaceChildren(); return; }
  $('progressBox').hidden = true;
  P.render(error, $('problem'), context());
}
function notice(warning) {
  warning = warning || envWarning;
  if (!warning) { $('notice').hidden = true; $('notice').replaceChildren(); return; }
  P.render(warning, $('notice'));
}
function clearResult() {
  $('downloads').hidden = true;
  for (const url of urls) URL.revokeObjectURL(url);
  urls = [];
  for (const id of ['bin','cue']) $(id).removeAttribute('href');
  $('progressBox').hidden = true;
  problem(null);
}
async function choose(list) {
  clearResult();
  files = Array.from(list);
  // Choosing a repaired dump with the same filenames must refresh its File objects.
  $('files').value = '';
  const cue = files.find(file => /\.cue$/i.test(file.name));
  $('selection').textContent = files.length ? [cue?.name, files.length + ' files selected'].filter(Boolean).join(' · ') :
    'US retail T-95035 · One combined BIN or 21 split tracks';
  // Format and file-set checks right away, so a ZIP or a missing BIN shows up before Create.
  const run = ++picking;
  try {
    const error = await C.pick(files);
    if (run === picking && !worker) problem(error);
  } catch (err) { if (run === picking) problem(P.fromException(err, context())); }
}
function report(message, progress, error = false) {
  $('progressBox').hidden = false;
  $('status').textContent = message;
  $('status').classList.toggle('error',error);
  $('progress').hidden = error || progress === 100;
  $('progress').value = progress;
}
function stop() {
  // Also the install() hook, so an uncaught error never leaves the form disabled.
  worker?.terminate();
  worker = null;
  for (const field of document.querySelectorAll('fieldset')) field.disabled = false;
  $('create').disabled = blocked;
  $('cancel').hidden = true;
}
$('files').onchange = event => choose(event.target.files);
for (const id of ['bar','lisa','dates']) $(id).onchange = () => { clearResult(); notice(null); };
P.install($('problem'), stop, context);
envWarning = P.browserCheck(undefined, [['DecompressionStream', 'gzip streams']]);
blocked = Boolean(envWarning && !envWarning.warning);
$('create').disabled = blocked;
notice(null);
$('drop').ondragover = event => { event.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = event => {
  event.preventDefault();
  $('drop').classList.remove('over');
  if (!worker) choose(event.dataTransfer.files);
};
$('cancel').onclick = () => { stop(); report('Cancelled. Your source files are unchanged.',100); };
$('patcher').onsubmit = event => {
  event.preventDefault();
  if (worker) return;
  clearResult();
  notice(null);
  if (!files.length) {
    report('Choose the CUE and BIN files from your US Sega CD disc first.', 0, true);
    $('files').focus();
    return;
  }
  const art = $('bar').checked ? ($('lisa').checked ? 'both' : 'bar') : ($('lisa').checked ? 'lisa' : 'retail');
  const key = art + ($('dates').checked ? '-dates' : '');
  notice(C.restorationWarning(['bar','lisa','dates'].filter(id => $(id).checked)));
  $('create').disabled = true;
  $('cancel').hidden = false;
  for (const field of document.querySelectorAll('fieldset')) field.disabled = true;
  report('Reading disc layout…', 1);
  try {
    worker = new Worker('worker.js');
    worker.onerror = event => { event.preventDefault?.(); stop(); problem(P.fromException(event.error || Error(event.message || 'Worker failed to start'), context())); };
    worker.onmessage = ({data}) => {
      if (data.error) { stop(); problem(data.error); }
      else if (data.result) {
        stop();
        const result = data.result;
        for (const id of ['bin','cue']) {
          const url = URL.createObjectURL(result[id]);
          urls.push(url);
          $(id).href = url;
        }
        $('hashes').textContent = result.binHash + '  snatcher-saturn.bin\n' + result.cueHash + '  snatcher-saturn.cue';
        $('downloads').hidden = false;
        report('Saturn BIN and CUE verified.',100);
      } else report(data.message,data.progress);
    };
    worker.postMessage({files, key});
  } catch (err) { stop(); problem(P.fromException(err, context())); }
};
