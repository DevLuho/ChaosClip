// Analyse des fichiers et registre des sources ouvertes.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createHash } = require('node:crypto');
const { FFMPEG, FFPROBE, DIRS } = require('./env');
const log = require('./log');
const { run, id, Cancelled } = require('./proc');
const { frameTime, frameAt, seekTime } = require('./frames');

const sources = new Map();
const IMAGE_SUBS = ['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub'];
// Les seuls formats que Chromium lit dans <video> ; pour tout autre (GIF, WebP animé, image fixe, ProRes, MPEG-2…), une
// copie d'aperçu. Pas l'inverse : une liste de formats illisibles en oublie toujours (MJPEG, WMV, WebP animé que
// ffmpeg nomme tantôt webp, tantôt webp_anim…).
// Lisible ne veut pas dire lu : selon le conteneur (AVI, TS, FLV) ou la carte graphique (HEVC), la lecture échoue quand
// même, et le lecteur lance alors la copie de lui-même (player.js).
const PLAYABLE = ['h264', 'hevc', 'av1', 'vp8', 'vp9'];

async function probe(file) {
  const { code, err, out } = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  if (code !== 0) throw new Error(`Fichier illisible : ${err.slice(-300)}`);
  const data = JSON.parse(out);
  const v = data.streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!v) throw new Error('Aucune piste vidéo dans ce fichier');
  const rate = (r) => { const [a, b] = String(r || '0/1').split('/').map(Number); return b ? a / b : 0; };
  let fps = rate(v.avg_frame_rate);
  const nominal = rate(v.r_frame_rate);
  if (!(fps > 0 && fps < 240)) fps = rate(v.r_frame_rate) || 24;
  // Rotation des vidéos de téléphone : on échange largeur et hauteur affichées.
  const rot = Math.abs(Number((v.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation || v.tags?.rotate || 0)) % 180;
  const audio = data.streams.filter((s) => s.codec_type === 'audio');
  const subs = data.streams.filter((s) => s.codec_type === 'subtitle');
  let duration = Number(data.format.duration) || Number(v.duration) || 0;
  const noDuration = !duration;
  if (noDuration) {
    // WebP animé, APNG… : le fichier n'annonce pas sa durée. C'est la fin de sa dernière image, lue dans les paquets.
    const packets = await run(FFPROBE, ['-v', 'error', '-select_streams', String(v.index), '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file]);
    for (const line of packets.out.split(/\r?\n/)) {
      const [pts, length] = line.split(',').map(Number);
      if (pts + length > duration) duration = pts + length;
    }
    duration = Math.max(0, duration - (Number(data.format.start_time) || 0));
  }
  return {
    width: rot ? v.height : v.width,
    height: rot ? v.width : v.height,
    fps,
    duration,
    noDuration,
    videoIndex: v.index,
    timestampOrigin: Number(data.format.start_time) || 0,
    checkCadence: nominal > 0 && Math.abs(fps - nominal) / fps > 0.01,
    vcodec: v.codec_name,
    format: data.format.format_name,
    pixFmt: v.pix_fmt,
    title: data.format.tags?.title || null,
    hasAudio: audio.length > 0,
    audioTracks: audio.map((s, i) => ({ index: i, label: [s.tags?.language, s.tags?.title, s.codec_name].filter(Boolean).join(' · ') })),
    subtitles: subs.map((s, i) => ({
      index: i,
      label: [s.tags?.title || s.tags?.language, s.codec_name].filter(Boolean).join(' · '),
      image: IMAGE_SUBS.includes(s.codec_name),
    })),
  };
}

// input : le fichier que ffmpeg lit. C'est path, sauf quand ffmpeg ne sait pas s'y placer (workingCopy).
async function addSource(file, extra = {}) {
  let info = await probe(file);
  const key = fileKey(file);
  let input = file;
  // Essayé seulement sur un fichier de plusieurs images qui n'annonce pas sa durée : ceux où le saut échoue en sont.
  if (info.noDuration && info.width && info.duration * info.fps > 1.5 && !(await seekable(file, info))) {
    input = await workingCopy(file, key, ['-map', '0:v:0', '-map', '0:a:0?', ...LOSSLESS]);
  } else if (/^mpeg(ts)?$/.test(info.format)) {
    input = await remux(file, key);
  }
  if (input !== file) info = { ...(await probe(input)), vcodec: info.vcodec };
  // Copie de travail : toujours indexée. Un WebP animé qui tient une image longtemps reste sur la grille de sa cadence,
  // et compterait une image par case (40 pour 30).
  if (info.duration > 0.1 && (input !== file || info.checkCadence || !(await onGrid(input, info)))) await indexFrames(input, info);
  // « c » : frise et images gardées du temps où ce fichier était lu sans copie de travail ne sont pas reprises.
  const src = {
    id: id(), key: input === file ? key : `${key}c`, path: file, input, name: path.basename(file), info, playPath: file,
    externalSubs: [], ...extra,
  };
  sources.set(src.id, src);
  // Copie d'aperçu déjà faite pour ce fichier (réouverture, autre onglet, projet) : reprise sans reconversion.
  const cached = proxyFile(src);
  if (fs.existsSync(cached)) {
    src.playPath = cached;
    const now = new Date();
    try { fs.utimesSync(cached, now, now); } catch { /* le nettoyage au démarrage compte depuis le dernier usage */ }
  }
  // Image fixe ou clip court que le lecteur ne lit pas : la copie d'aperçu est prête en moins d'une seconde, on la fait
  // tout de suite (l'export part du fichier d'origine). Plus long, l'ouverture attendrait sans progression : c'est le
  // lecteur qui la lance, et qui la relance si elle échoue ici. Sans largeur : ffmpeg ne décode pas ce fichier.
  if (needsProxy(src) && info.width && info.duration <= 30) await makeProxy({ procs: new Set() }, src).catch(() => {});
  return src;
}

// Empreinte du fichier (chemin, taille, date), comme l'index des images : copie d'aperçu, miniatures et plans
// d'une vidéo rouverte (autre onglet, projet, lancement suivant) sont repris au lieu d'être refaits.
function fileKey(file) {
  const { size, mtimeMs } = fs.statSync(file);
  return createHash('sha256').update(JSON.stringify([file, size, mtimeMs])).digest('hex').slice(0, 32);
}
// « -2 » : les copies d'avant (images B, temps arrondis) ne sont pas reprises ; le nettoyage les retire au bout de 7 jours.
const proxyFile = (src) => path.join(DIRS.work, `proxy-${src.key}-2.mp4`);

// ffmpeg sait-il se placer dans ce fichier ? Pas dans un WebP animé ni un RoQ : tout saut y renvoie zéro image, donc
// ni frise, ni image exacte, ni export.
async function seekable(file, info) {
  const { err } = await run(FFMPEG, ['-hide_banner', '-ss', (info.duration / 2).toFixed(3), '-i', file, '-map', `0:${info.videoIndex}`, '-frames:v', '1', '-f', 'null', '-']);
  return /frame=\s*[1-9]/.test(err);
}
// Copie de travail d'un tel fichier, faite une fois : sans perte (FFV1, transparence gardée), chaque image entière et à
// son temps d'origine. Tout ce qui lit la source par ffmpeg lit cette copie.
// bgra : sans lui FFV1 passe en 4:2:0 et les couleurs bavent. -enc_time_base demux : sans lui les temps sont arrondis
// à la cadence annoncée, et l'image n n'est plus au temps n du fichier.
const LOSSLESS = ['-c:v', 'ffv1', '-pix_fmt', 'bgra', '-g', '1', '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux', '-c:a', 'flac'];
async function workingCopy(file, key, args) {
  const final = path.join(DIRS.work, `source-${key}.mkv`);
  if (fs.existsSync(final)) {
    const now = new Date();
    try { fs.utimesSync(final, now, now); } catch { /* le nettoyage au démarrage compte depuis le dernier usage */ }
    return final;
  }
  const out = final.replace(/\.mkv$/, `-${id()}.part.mkv`);
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-fflags', '+genpts', '-i', file, ...args, out]);
  if (code !== 0) {
    fs.rm(out, { force: true }, () => {});
    throw new Error(`Fichier illisible : ${err.slice(-300)}`);
  }
  if (fs.existsSync(final)) fs.rm(out, { force: true }, () => {});
  else fs.renameSync(out, final);
  return final;
}
// .ts, .m2ts, .mpg, .vob : ffmpeg s'y place sur un paquet quelconque, puis attend l'image clé suivante. L'image demandée
// était donc celle d'une seconde plus loin, et rien après la dernière image clé. Le même contenu rangé en MKV, sans
// réencodage, a un index : la copie de travail est ce MKV (-fflags +genpts : sans lui, un .mpg dont des paquets n'ont
// pas de temps est refusé). Sous-titres que le MKV refuse (télétexte) : copie sans eux. Sinon (disque plein…), le
// fichier tel quel, comme avant.
// shortcut: la copie pèse autant que le fichier et se fait à l'ouverture, sans progression (quelques secondes par
// gigaoctet) ; si ça gêne sur de gros enregistrements, se placer sur l'image clé d'avant au lieu de copier.
async function remux(file, key) {
  for (const subs of [['-map', '0:s?'], []]) {
    try { return await workingCopy(file, key, ['-map', '0:v:0', '-map', '0:a?', ...subs, '-c', 'copy']); } catch { /* essai suivant */ }
  }
  return file;
}

// Horodatages des images, lus dans les paquets : aucun décodage (2 s pour 18 min de 1080p, contre 3 min en décodant).
async function packetTimes(file, info, intervals) {
  const { code, out } = await run(FFPROBE, ['-v', 'error', '-select_streams', String(info.videoIndex),
    ...(intervals ? ['-read_intervals', intervals] : []), '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', file]);
  if (code) return null;
  return out.split(/\r?\n/).filter(Boolean).map((line) => {
    const [pts, dts] = line.split(',').map(Number);
    return (Number.isFinite(pts) ? pts : dts) - info.timestampOrigin;
  });
}

// La cadence annoncée est une moyenne : si les images réelles s'écartent de la grille « image n à n / fps »
// (WebM de YouTube annoncé à 29,9718 i/s pour du 29,97), le lecteur et ffmpeg ne tombent plus sur la même image.
// Petit fichier : tous les paquets sont lus (moins d'une seconde). Gros fichier : douze échantillons répartis.
// shortcut: un échantillon part de l'image clé qui précède ; une dérive dans un gros fichier à image clé unique
// passerait inaperçue, lire alors tous les paquets quelle que soit la taille.
async function onGrid(file, info) {
  const at = fs.statSync(file).size < 200e6 ? null
    : Array.from({ length: 12 }, (_, i) => `${(info.duration * ((i * 0.618034) % 1)).toFixed(3)}%+#12`).join(',');
  const times = await packetTimes(file, info, at);
  return !!times && times.every((time) => Math.abs(time * info.fps - Math.round(time * info.fps)) < 0.2);
}

const indexing = new Map();
async function indexFrames(file, info) {
  const { size, mtimeMs } = fs.statSync(file);
  const name = createHash('sha256').update(JSON.stringify([file, size, mtimeMs, info.videoIndex])).digest('hex');
  const cached = path.join(DIRS.work, 'frames-' + name + '.json');
  if (!indexing.has(name)) {
    const read = async () => {
      try { return JSON.parse(fs.readFileSync(cached, 'utf8')); } catch { /* index à reconstruire */ }
      const timestamps = (await packetTimes(file, info))?.sort((a, b) => a - b);
      if (!timestamps || timestamps.length < 2 || timestamps.some((time, i) => !Number.isFinite(time) || (i && time <= timestamps[i - 1]))) return null;
      try { fs.writeFileSync(cached, JSON.stringify(timestamps)); } catch { /* le cache est facultatif */ }
      return timestamps;
    };
    indexing.set(name, read().finally(() => indexing.delete(name)));
  }
  const timestamps = await indexing.get(name);
  if (timestamps) info.frameTimes = timestamps;
}

const publicSource = (s) => ({
  id: s.id, name: s.name, path: s.path, info: s.info, proxied: s.playPath !== s.path,
  needsProxy: needsProxy(s), light: isLight(s), externalSubs: s.externalSubs.map((x, i) => ({ index: i, label: x.label })),
  origin: s.origin || null,
});

const needsProxy = (s) => s.playPath === s.path && !PLAYABLE.includes(s.info.vcodec);

// Au-delà du 4K à 30 i/s, le lecteur met trop longtemps à atteindre une image : il redécode tout depuis l'image clé
// qui précède (mesuré sur une RTX 4060 : 0,7 s par image en 4K à 60 i/s, 2,5 à 8 s en 8K). Ces vidéos sont montrées
// par un aperçu allégé fabriqué à la volée (lightStream). Pas sur téléphone : il transcode moins vite qu'il ne lit.
const isLight = (s) => s.playPath === s.path && PLAYABLE.includes(s.info.vcodec) && process.platform !== 'android'
  && s.info.width * s.info.height * s.info.fps > 3840 * 2160 * 31;

async function makeProxy(job, src, { hw } = {}) {
  const final = proxyFile(src);
  // Écrite à part puis renommée : une conversion interrompue ne laisse jamais une copie incomplète à reprendre.
  const out = final.replace(/\.mp4$/, `-${id()}.part.mp4`);
  const total = src.info.duration;
  job.message = 'Création d’une copie lisible par le navigateur…';
  const enc = hw ? ['-c:v', hw, '-b:v', '6M'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'];
  // Hauteur ramenée à un nombre pair (499 → 500) : l'encodeur refuse une hauteur impaire, et l'aperçu restait noir.
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-nostats', '-progress', 'pipe:1', '-i', src.input,
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=-2:2*ceil(min(720\\,ih)/2),format=yuv420p',
    // Comme l'aperçu allégé : temps des images repris tels quels (-enc_time_base demux) et pas d'images B. Sinon, sur
    // une cadence irrégulière (GIF, WebP animé), le lecteur montre l'image d'à côté, ou reste figé après une pause.
    ...enc, '-bf', '0', '-g', '12', '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out], {
    job,
    onLine: (l) => { const m = l.match(/^out_time_us=(\d+)/); if (m && total) job.progress = Math.min(1, m[1] / 1e6 / total); },
  });
  if (code !== 0) {
    fs.rm(out, { force: true }, () => {});
    if (hw) return makeProxy(job, src); // l'encodeur matériel a échoué : repli logiciel
    throw new Error(`Conversion impossible : ${err.slice(-300)}`);
  }
  // Un autre onglet a pu finir la même copie entre-temps (et la lire : Windows refuse de la remplacer).
  if (fs.existsSync(final)) fs.rm(out, { force: true }, () => {});
  else fs.renameSync(out, final);
  src.playPath = final;
  return publicSource(src);
}

// ---------- aperçu allégé, fabriqué à la volée ----------

const lightStreams = new Map(); // source → ffmpeg en cours (un seul : le lecteur ne regarde qu'un endroit à la fois)

// Flux MP4 fragmenté, que le lecteur reçoit morceau par morceau : la vidéo réduite à 1080p à partir de l'image `frame`,
// ou de `back` secondes plus tôt pour pouvoir reculer de quelques images sans attendre. Une image clé toutes les
// 12 images : le lecteur s'y place aussitôt. Les images gardent leurs temps d'origine, décalés d'une seconde : sans ce
// décalage, ffmpeg recale tout le flux pour que l'amorce du son ne commence pas avant zéro.
// hw : encodeur matériel disponible. Carte NVIDIA : décodage et réduction se font aussi sur la carte (sur du 8K AV1,
// 120 i/s contre 35 au processeur) ; si elle ne décode pas ce format, le flux repart au processeur.
// shortcut: chaîne tout sur la carte graphique pour NVIDIA seulement, la seule essayée ; ajouter celles d'Intel (qsv)
// et d'AMD (amf) quand on pourra les essayer.
async function lightStream(src, frame, back, res, hw, cpu = src.lightGpu === false) {
  const { info } = src;
  const at = frameTime(info, frame);
  const first = frameAt(info, Math.max(0, at - back));
  let ss = seekTime(info, first);
  let from = frameTime(info, first);
  if (back) {
    // Une image clé entre ce départ et l'image voulue : on part d'elle, à son temps exact, sinon ffmpeg décoderait
    // pour rien depuis la précédente.
    const [key] = (await packetTimes(src.input, info, `${(at + 5e-4 + info.timestampOrigin).toFixed(6)}%+#1`)) || [];
    if (key >= ss && key <= at + 1e-3) ss = from = key;
  }
  const h = Math.min(1080, info.height) & ~1;
  const w = Math.round((h * info.width) / info.height / 2) * 2;
  const gpu = hw === 'h264_nvenc' && !cpu;
  const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-copyts',
    ...(gpu ? ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', ...(info.vcodec === 'av1' ? ['-c:v', 'av1'] : [])] : []),
    '-ss', ss.toFixed(6), '-i', src.input, '-map', `0:${info.videoIndex}`, '-map', '0:a:0?',
    '-vf', gpu ? `scale_cuda=${w}:${h}:format=nv12` : `scale=${w}:${h}:flags=fast_bilinear,format=yuv420p`,
    ...(hw ? ['-c:v', hw, '-b:v', '8M'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-crf', '23', '-maxrate', '10M', '-bufsize', '10M']),
    // Temps des images repris tels quels (-enc_time_base demux) : par défaut ffmpeg les arrondit à la cadence annoncée,
    // et une vidéo à cadence irrégulière ne montrerait plus la bonne image.
    '-bf', '0', '-g', '12', '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux', '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-output_ts_offset', (1 - info.timestampOrigin).toFixed(6), '-avoid_negative_ts', 'make_non_negative',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont', 'pipe:1'], { windowsHide: true });
  lightStreams.get(src.id)?.kill();
  lightStreams.set(src.id, p);
  res.on('close', () => p.kill()); // le lecteur est parti voir ailleurs
  let err = '';
  p.stderr.on('data', (c) => { err = (err + c).slice(-600); });
  const head = await new Promise((resolve) => {
    p.stdout.once('data', resolve);
    p.once('error', () => resolve(null));
    p.once('close', () => resolve(null));
  });
  if (!head) {
    if (lightStreams.get(src.id) !== p || res.destroyed) return res.end(); // remplacé ou abandonné avant sa première image
    lightStreams.delete(src.id);
    if (!gpu) throw new Error(`Aperçu allégé impossible : ${err.trim().split('\n').pop()}`);
    return lightStream(src, frame, back, res, hw, true);
  }
  // La carte est écartée pour cette vidéo si elle échoue d'entrée là où le processeur réussit : elle ne décode pas ce
  // format. Un échec après un succès tient à l'endroit demandé (plus aucune image après lui), pas à elle.
  if (gpu) src.lightGpu = true;
  else if (cpu && src.lightGpu === undefined) {
    src.lightGpu = false;
    log.warn(`Aperçu allégé de ${src.name} : la carte graphique ne décode pas ce format, suite au processeur`);
  }
  p.once('close', (code) => {
    if (lightStreams.get(src.id) === p) lightStreams.delete(src.id);
    // Réponse terminée : la vidéo est finie, le lecteur s'y fie. ffmpeg en échec : réponse coupée, pas terminée.
    if (code) res.destroy(); else res.end();
  });
  res.set({ 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'X-From': String(from) });
  res.write(head);
  p.stdout.pipe(res, { end: false });
}


// ---------- frise de miniatures ----------

const thumbDir = () => {
  const dir = path.join(DIRS.work, 'thumbs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const thumbFile = (name) => path.join(thumbDir(), name);

// Vue large : une vignette à t secondes. ffmpeg saute droit à l'image clé qui précède et ne décode qu'elle,
// au lieu de lire la vidéo d'un bout à l'autre : rapide même sur une longue vidéo 4K, assez précis pour une vue d'ensemble.
async function thumb(src, t, h) {
  const out = thumbFile(`${src.key}-${t.toFixed(3)}-${h}.jpg`);
  if (fs.existsSync(out)) return out;
  // -copyts : sans lui, l'image clé (située avant t) est jetée et ffmpeg lit jusqu'à la suivante, s'il y en a une.
  // Un seul fil de décodage : la frise en demande quatre à la fois, chacune n'a qu'une image à décoder (10 % plus vite).
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-threads', '1', '-skip_frame', 'nokey', '-noaccurate_seek', '-copyts',
    '-ss', t.toFixed(3), '-i', src.input, '-vf', `scale=-2:${h}`, '-frames:v', '1', '-q:v', '5', out]);
  if (code !== 0 || !fs.existsSync(out)) throw new Error(`Miniature impossible : ${err.slice(-200)}`);
  return out;
}

// Frise zoomée : sauter à chaque vignette redécoderait n fois le même passage, une passe ffmpeg écrit donc d'un trait
// celles qui manquent à la rangée. Chacune est rangée sous son propre nom (case d'une grille fixe, ou numéro d'image) :
// en faisant défiler, seules les nouvelles cases sont décodées. Une seule passe par source : celle d'une vue quittée
// (zoom, défilement) est arrêtée, sinon chaque cran de molette en ajoutait une et la dernière vue attendait les autres.
const passes = new Map(); // source → passe en cours
const latestRow = new Map(); // source → dernière rangée demandée
// then : une passe à lancer quand celle-ci a fini sans être remplacée ([noms, arguments]).
function startPass(src, names, args, then) {
  const previous = passes.get(src.id);
  if (previous) { previous.job.cancelled = true; for (const p of previous.job.procs) p.kill(); }
  const missing = names.flatMap((name, k) => (fs.existsSync(name) ? [] : [k]));
  const first = missing[0];
  const pass = { job: { procs: new Set(), cancelled: false }, names: names.slice(first, missing.at(-1) + 1), ended: false };
  passes.set(src.id, pass);
  const tmp = thumbFile(`passe-${id()}`);
  // ffmpeg n'ouvre un fichier qu'une fois le précédent fini : le fichier k est complet dès que k + 1 existe. Les
  // vignettes s'affichent ainsi pendant le décodage au lieu d'attendre la fin de la passe.
  let moved = 0;
  const move = (all) => {
    while (moved < pass.names.length && fs.existsSync(`${tmp}-${moved}.jpg`) && (all || fs.existsSync(`${tmp}-${moved + 1}.jpg`))) {
      try { fs.renameSync(`${tmp}-${moved}.jpg`, pass.names[moved]); } catch { fs.rm(`${tmp}-${moved}.jpg`, { force: true }, () => {}); }
      moved++;
    }
  };
  const timer = setInterval(() => move(false), 50);
  run(FFMPEG, ['-hide_banner', '-y', ...args(first, pass.names.length), '-q:v', '5', '-start_number', '0', `${tmp}-%d.jpg`], { job: pass.job })
    .then(() => move(true), () => {
      // Arrêtée : la dernière vignette a pu être coupée en pleine écriture, elle ne doit pas servir plus tard.
      move(false);
      fs.rm(`${tmp}-${moved}.jpg`, { force: true }, () => {});
    })
    .finally(() => {
      clearInterval(timer);
      pass.ended = true;
      if (passes.get(src.id) !== pass) return;
      passes.delete(src.id);
      if (!pass.job.cancelled && then?.[0].some((name) => !fs.existsSync(name))) startPass(src, ...then);
    });
  return pass;
}
async function row(src, names, i, args, then) {
  const rowKey = `${names[0]}:${names.at(-1)}`;
  latestRow.set(src.id, rowKey);
  for (let own = false; ;) {
    if (fs.existsSync(names[i])) return names[i];
    let pass = passes.get(src.id);
    if (!pass?.names.includes(names[i])) {
      if (latestRow.get(src.id) !== rowKey) throw new Cancelled(); // vue quittée : rien n'est relancé pour elle
      if (own) throw new Error('Miniature impossible');
      pass = startPass(src, names, args, then);
      own = true;
    }
    while (!pass.ended && !fs.existsSync(names[i])) await new Promise((r) => setTimeout(r, 50));
  }
}
// Rangée à peu près à l'image : la case j de la grille montre l'image la plus proche de (j + ½) × cell secondes.
// Images non référencées et filtre de lissage sautés : invisible à cette taille, décodage plus rapide.
function thumbRow(src, from, cell, n, h, i) {
  const j0 = Math.round(from / cell);
  const dir = thumbDir();
  const names = Array.from({ length: n }, (_, k) => path.join(dir, `${src.key}-c${cell.toFixed(4)}-${j0 + k}-${h}.jpg`));
  return row(src, names, i, (first, count) => ['-skip_frame', 'noref', '-skip_loop_filter', 'all',
    '-ss', ((j0 + first + 0.5) * cell).toFixed(3), '-t', (count * cell).toFixed(3), '-i', src.input,
    '-vf', `fps=${(1 / cell).toFixed(6)},scale=-2:${h}`, '-frames:v', String(count)]);
}
// Frise au plus près : la vignette i est exactement l'image frame + i × every, rangée sous son numéro (elle resert à
// tout pas qui tombe dessus). Les images sont comptées, pas datées (juste aussi en cadence variable).
// Environ une seconde de part et d'autre de la vue est préparée : en faisant défiler au zoom maximal, les cases
// suivantes sont déjà là. La passe de la vue continue sur la seconde d'après (le décodage depuis l'image clé domine :
// 27 images coûtent un tiers de plus que 9) ; la seconde d'avant suit dans sa propre passe, une fois la vue servie.
function thumbFrames(src, frame, every, n, h, i) {
  const dir = thumbDir();
  const side = Math.min(n, Math.ceil(src.info.fps / every));
  const total = src.info.frameTimes?.length ?? Math.round(src.info.duration * src.info.fps);
  const before = Math.min(side, Math.floor(frame / every));
  const after = Math.max(0, Math.min(side, Math.floor((total - 1 - frame) / every) - (n - 1)));
  const names = (from, count) => Array.from({ length: count }, (_, k) => path.join(dir, `${src.key}-F${from + k * every}-${h}.jpg`));
  const args = (from) => (first, count) => ['-ss', seekTime(src.info, from + first * every).toFixed(6), '-i', src.input,
    '-vf', `select='not(mod(n,${every}))',scale=-2:${h}`, '-fps_mode', 'passthrough', '-frames:v', String(count)];
  const start = frame - before * every;
  return row(src, names(frame, n + after), i, args(frame), before ? [names(start, before), args(start)] : null);
}

// ---------- changements de plan ----------

async function detectScenes(job, src, threshold = 0.3) {
  // Gardés sur disque : une vidéo rouverte retrouve ses plans sans nouvelle passe.
  const saved = path.join(DIRS.work, `scenes-${src.key}-${threshold}.json`);
  try { return JSON.parse(fs.readFileSync(saved, 'utf8')); } catch { /* pas encore cherchés */ }
  const total = src.info.duration;
  job.message = 'Recherche des changements de plan…';
  const frames = [];
  // Filtre de lissage sauté et réduction rapide : un tiers de temps en moins, mêmes plans trouvés à 256 px.
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-nostats', '-skip_loop_filter', 'all', '-i', src.input, '-an', '-sn',
    '-vf', `scale=256:-2:flags=fast_bilinear,select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'], {
    job,
    onLine: (l) => {
      const m = l.match(/pts_time:([\d.]+)/);
      if (m) {
        frames.push(src.info.frameTimes ? frameAt(src.info, Number(m[1]) + 1e-4) : Math.round(Number(m[1]) * src.info.fps));
        if (total) job.progress = Math.min(0.99, Number(m[1]) / total);
      }
    },
  });
  if (code !== 0) throw new Error(`Détection impossible : ${err.slice(-200)}`);
  try { fs.writeFileSync(saved, JSON.stringify(frames)); } catch { /* le cache est facultatif */ }
  return frames;
}

// ---------- bandes noires ----------

async function cropDetect(src, frame) {
  const t = Math.max(0, frameTime(src.info, frame) - 1);
  const { err } = await run(FFMPEG, ['-hide_banner', '-ss', t.toFixed(3), '-i', src.input, '-t', '4', '-an', '-sn',
    '-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-']);
  const all = [...err.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
  if (!all.length) return null;
  const [, w, h, x, y] = all[all.length - 1].map(Number);
  if (w >= src.info.width && h >= src.info.height) return null;
  return { x, y, w, h };
}

// ---------- image précise ----------

async function frameImage(src, frame, maxW = 0) {
  const out = path.join(DIRS.work, `still-${src.key}-${frame}-${maxW}.png`);
  if (fs.existsSync(out)) return out;
  const ss = seekTime(src.info, frame);
  const vf = maxW ? ['-vf', `scale='min(${maxW},iw)':-2`] : [];
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-ss', ss.toFixed(6), '-i', src.input, ...vf, '-frames:v', '1', out]);
  if (code !== 0) throw new Error(`Image impossible : ${err.slice(-200)}`);
  return out;
}

// ---------- sources fabriquées : images, enregistrement d'écran ----------

// Images (dans l'ordre donné) → vidéo sans perte visible, puis source normale.
async function fromImages(job, files, fps, name) {
  const dir = path.dirname(files[0]);
  const list = path.join(dir, 'list.txt');
  const d = 1 / fps;
  // Le démuxeur concat ne prend la durée qu'entre deux fichiers : on répète le dernier.
  const lines = files.flatMap((f) => [`file '${f.replace(/'/g, "'\\''")}'`, `duration ${d.toFixed(6)}`]);
  lines.push(`file '${files[files.length - 1].replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(list, lines.join('\n'));
  const out = path.join(DIRS.work, `images-${id()}.mp4`);
  job.message = 'Assemblage des images…';
  // Toutes les images prennent la taille de la première (bandes si besoin).
  const first = await probe(files[0]).catch(() => null);
  const w = first ? first.width : 1280; const h = first ? first.height : 720;
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', list,
    '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
    '-c:v', 'libx264', '-crf', '12', '-preset', 'veryfast', '-g', '1', out], { job });
  if (code !== 0) throw new Error(`Assemblage impossible : ${err.slice(-300)}`);
  return addSource(out, { name: name || `Images (${files.length})`, origin: { kind: 'images' } });
}

// Enregistrement du navigateur (WebM à cadence variable) → MP4 à cadence fixe, navigable à l'image.
async function fromRecording(job, file, fps = 30) {
  const out = path.join(DIRS.work, `capture-${id()}.mp4`);
  job.message = 'Préparation de la capture…';
  const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-i', file, '-vf', `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
    '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-g', '15', '-c:a', 'aac', out], { job });
  if (code !== 0) throw new Error(`Capture illisible : ${err.slice(-300)}`);
  fs.rm(file, { force: true }, () => {});
  const d = new Date();
  return addSource(out, { name: `Capture ${d.toLocaleDateString('fr-FR')} ${d.toLocaleTimeString('fr-FR')}`, origin: { kind: 'capture' } });
}

module.exports = {
  sources, probe, addSource, publicSource, makeProxy, needsProxy, lightStream, thumb, thumbRow, thumbFrames, detectScenes, cropDetect, frameImage,
  fromImages, fromRecording,
};
