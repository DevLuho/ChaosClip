// Export, estimation, aperçu et ajustement au poids max.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FFMPEG, FFPROBE, GIFSICLE, DIRS } = require('./env');
const { run, id, Cancelled } = require('./proc');
const B = require('./build');
const { frameTime } = require('./frames');
const fonts = require('./fonts');
const store = require('./store');
const health = require('./health');
const log = require('./log');

// Prépare un dossier de travail : ffmpeg y est lancé et les filtres y lisent des chemins
// relatifs, ce qui évite l'échappement des chemins Windows (C:\…) dans -filter_complex.
// Dossiers de travail en cours d'utilisation : le nettoyage des temporaires n'y touche pas.
const activeDirs = new Set();
async function prepare(src, n, job, widthOverride) {
  const dir = path.join(DIRS.work, `job-${id()}`);
  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  activeDirs.add(dir);
  try { return await fill(dir, src, n, job, widthOverride); } catch (e) { cleanupDir(dir); throw e; }
}
async function fill(dir, src, n, job, widthOverride) {
  const extra = { fontsDir: 'fonts', dir };

  if (n.texts.length) {
    const fallback = fonts.defaultFont();
    fonts.copyFamilies(n.texts.map((t) => t.font || (fallback && fallback.family)), path.join(dir, 'fonts'));
    extra.writeText = (size) => fs.writeFileSync(path.join(dir, 'text.ass'), B.textAss(n, size, fallback ? fallback.family : 'Arial'));
    extra.writeText(B.outputSize(n, src.info, widthOverride));
    extra.textFile = 'text.ass';
  }

  if (n.subs) {
    if (n.subs.kind === 'external') {
      const ext = src.externalSubs[n.subs.index];
      if (!ext || !fs.existsSync(ext.path)) throw new Error('Fichier de sous-titres introuvable');
      const file = `subs${path.extname(ext.path).toLowerCase() || '.ass'}`;
      fs.copyFileSync(ext.path, path.join(dir, file));
      extra.subsFile = file;
      // Décalage propre au fichier (passage téléchargé) ajouté à celui choisi.
      n.subs.offset += ext.offset || 0;
    } else {
      const sub = src.info.subtitles[n.subs.index];
      if (!sub) throw new Error('Piste de sous-titres introuvable');
      if (sub.image) extra.subsImage = true;
      else {
        const { code, err } = await run(FFMPEG, ['-hide_banner', '-y', '-i', src.input, '-map', `0:s:${n.subs.index}`, 'subs.ass'], { cwd: dir, job });
        if (code !== 0) throw new Error(`Extraction des sous-titres impossible : ${err.slice(-300)}`);
        extra.subsFile = 'subs.ass';
        // Polices intégrées au MKV (fréquent pour l'animé) : sortie en erreur attendue, les polices sont quand même écrites.
        await run(FFMPEG, ['-hide_banner', '-y', '-dump_attachment:t', '', '-i', src.input], { cwd: path.join(dir, 'fonts'), job });
      }
    }
  }

  if (n.logo) {
    const logo = path.join(DIRS.work, 'logos', path.basename(n.logo.file));
    if (!fs.existsSync(logo)) throw new Error('Image du logo introuvable');
    const file = `logo${path.extname(logo)}`;
    fs.copyFileSync(logo, path.join(dir, file));
    extra.logoFile = file;
  }

  if (n.hw && B.VIDEO_FORMATS.includes(n.format)) {
    const hw = await health.hardwareEncoders();
    if (n.format === 'mp4' && hw.length) extra.hwEncoder = hw[0];
  }
  return extra;
}

// Un passage de ffmpeg. onTime reçoit le temps de sortie atteint, en secondes.
async function ffmpegRun(job, src, n, opts, onTime) {
  const args = B.buildArgs(n, { ...opts, src: src.input, info: src.info, hasAudio: src.info.hasAudio });
  const { code, err } = await run(FFMPEG, args, {
    cwd: opts.dir,
    job,
    onLine: (l) => {
      const m = l.match(/^out_time_us=(\d+)/) || l.match(/^sent=([\d.]+)/);
      if (m) onTime(l[0] === 'o' ? m[1] / 1e6 : Number(m[1]));
    },
  });
  if (code !== 0) {
    // Encodeur matériel refusé (pilote, taille) : nouvel essai en logiciel.
    if (opts.hwEncoder) return ffmpegRun(job, src, n, { ...opts, hwEncoder: null }, onTime);
    throw new Error(ffmpegError(err));
  }
}

// Morceaux à encoder en même temps (B.pieces). Leur nombre est le plus petit de trois plafonds :
// - un par cœur physique : l'encodeur WebP en occupe un entier ;
// - la mémoire libre : chaque ffmpeg garde des images décodées et les toiles de l'encodeur (relevé en 8K : 2,2 Go) ;
// - ce que ça rapporte : chaque morceau redécode depuis l'image clé qui le précède. Avec k morceaux l'encodage dure
//   k fois moins et le décodage coûte k surcoûts de plus : le temps total est au plus bas vers √(encodage ÷ surcoût).
//   Sur une 8K réduite à 480p, le surcoût l'emporte et le clip reste d'un seul tenant.
// Vitesses relevées (Ryzen 7 5700X) : encodage WebP 15 mégapixels par seconde, décodage AV1 125 par fil.
// Un morceau vaut au moins 20 mégapixels à encoder, environ une seconde : en dessous, lancer ffmpeg coûte plus qu'il ne rapporte.
// shortcut: surcoût compté pour 2,5 s de vidéo (image clé toutes les 5 s, comme YouTube) ; lire les vraies images clés
// et couper dessus si des vidéos aux images clés très espacées s'exportent mal.
// shortcut: pas sur téléphone (mémoire comptée, jamais essayé) ; à ouvrir si l'export WebP y est trop lent.
function split(src, n, opts) {
  if (process.platform === 'android') return null;
  const { info } = src;
  const size = B.outputSize(n, info, opts.widthOverride);
  const fo = opts.fpsOverride || B.outFps(n);
  const threads = os.availableParallelism();
  const each = info.width * info.height * 1.5 * 16 + size.w * size.h * 4 * 10;
  const encoding = (size.w * size.h * fo * B.outputDuration(n)) / 15e6;
  const overhead = (2.5 * info.width * info.height * info.fps) / (125e6 * threads);
  const max = Math.min(Math.floor(threads / 2), Math.floor((os.freemem() * 0.7) / each), Math.round(Math.sqrt(encoding / overhead)));
  return B.pieces(n, info, fo, max, Math.max(12, Math.ceil(20e6 / (size.w * size.h))));
}

async function encodePieces(job, src, n, opts, parts, onTime) {
  const threads = Math.max(1, Math.floor(os.availableParallelism() / parts.length));
  const done = parts.map(() => 0);
  let failure;
  const files = await Promise.all(parts.map((segments, i) => {
    const piece = { ...n, segments };
    const length = B.outputDuration(piece);
    const out = path.join(opts.dir, `piece-${i}.webp`);
    return ffmpegRun(job, src, piece, { ...opts, out, threads }, (t) => {
      done[i] = Math.min(t, length);
      onTime(done.reduce((a, b) => a + b, 0));
    }).then(() => ({ out, ms: Math.round(length * 1000) }), (e) => {
      // Un morceau en échec arrête les autres ; tous sont attendus avant de rendre la main (le dossier va être vidé).
      failure ||= e;
      for (const p of job ? job.procs : []) p.kill();
    });
  }));
  if (failure) throw failure;
  await joinWebp(files, B.outputSize(n, src.info, opts.widthOverride), n.loop < 0 ? 1 : n.loop, opts.out);
}

// Recolle les WebP animés des morceaux en un seul : un en-tête, puis les images (blocs ANMF) de chacun, dans l'ordre.
// La première image d'un morceau couvre toute la toile sans se mélanger à la précédente : les blocs sont repris tels quels.
// Un morceau dont toutes les images sont identiques sort de l'encodeur en image fixe : elle devient une image de `ms` ms.
async function joinWebp(files, size, loop, out) {
  const { inspectWebpMetadata } = await import('./booru-file-metadata.mjs');
  const chunk = (kind, data) => {
    const head = Buffer.alloc(8);
    head.write(kind, 'ascii');
    head.writeUInt32LE(data.length, 4);
    return [head, data, Buffer.alloc(data.length % 2)];
  };
  let alpha = 0;
  const frames = [];
  for (const { out: file, ms } of files) {
    const data = fs.readFileSync(file);
    const info = await inspectWebpMetadata(async (offset, length) => data.subarray(offset, offset + length), data.length);
    if (!info) throw new Error('Le WebP produit est incomplet.');
    const of = (...kinds) => info.chunks.filter((c) => kinds.includes(c.kind)).map((c) => data.subarray(c.offset, c.offset + c.total));
    const [header] = of('VP8X');
    if ((header && header[8] & 16) || of('ALPH').length) alpha = 16;
    const animated = of('ANMF');
    if (animated.length) frames.push(...animated);
    else {
      const head = Buffer.alloc(16); // position 0,0 ; largeur et hauteur de la toile ; durée ; sans mélange
      head.writeUIntLE(size.w - 1, 6, 3);
      head.writeUIntLE(size.h - 1, 9, 3);
      head.writeUIntLE(ms, 12, 3);
      head[15] = 2;
      frames.push(...chunk('ANMF', Buffer.concat([head, ...of('ALPH', 'VP8 ', 'VP8L')])));
    }
  }
  const canvas = Buffer.alloc(10);
  canvas[0] = 2 | alpha; // animation, transparence
  canvas.writeUIntLE(size.w - 1, 4, 3);
  canvas.writeUIntLE(size.h - 1, 7, 3);
  const anim = Buffer.alloc(6, 0xff); // fond blanc, celui que pose l'encodeur
  anim.writeUInt16LE(loop, 4);
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunk('VP8X', canvas), ...chunk('ANIM', anim), ...frames]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 'ascii');
  riff.writeUInt32LE(body.length, 4);
  fs.writeFileSync(out, Buffer.concat([riff, body]));
}

async function encode(job, src, n, opts, label) {
  if (opts.writeText && opts.widthOverride) opts.writeText(B.outputSize(n, src.info, opts.widthOverride));
  const full = B.outputDuration(n);
  const total = opts.sampleSeconds ? Math.min(opts.sampleSeconds, full) : full;
  if (job) job.message = label;
  const onTime = (t) => {
    if (total && job) job.progress = Math.min(0.99, (opts.progressBase || 0) + (t / total) * (opts.progressSpan || 1));
  };
  const parts = opts.sampleSeconds || opts.frameOnly ? null : split(src, n, opts);
  if (parts) await encodePieces(job, src, n, opts, parts, onTime);
  else await ffmpegRun(job, src, n, opts, onTime);
  if (n.format === 'gif' && GIFSICLE && (n.lossy || opts.lossyOverride)) {
    const lossy = opts.lossyOverride || n.lossy;
    const tmp = `${opts.out}.tmp.gif`;
    const r = await run(GIFSICLE, ['-O3', `--lossy=${lossy}`, opts.out, '-o', tmp], { job });
    if (r.code === 0) fs.renameSync(tmp, opts.out);
  }
  return fs.statSync(opts.out).size;
}

function cleanupDir(dir) {
  activeDirs.delete(dir);
  fs.rm(dir, { recursive: true, force: true }, () => {});
}

// Conserve les rendus courts pour l'export suivant quand les paramètres correspondent.
const exactPreviews = new Map();
function previewKey(src, settings) {
  const files = [src.path];
  if (settings.logo) files.push(path.join(DIRS.work, 'logos', path.basename(settings.logo.file)));
  if (settings.subs?.kind === 'external') files.push(src.externalSubs[settings.subs.index]?.path);
  return JSON.stringify([files.map((file) => {
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    return [file, stat?.size, stat?.mtimeMs];
  }), B.normalize(settings, src.info)]);
}

async function measure(job, src, n, extra) {
  const duration = B.outputDuration(n);
  const exact = duration <= 6 || ['png', 'sheet'].includes(n.format);
  const sampleSeconds = exact ? undefined : 1;
  const fractions = exact ? [0] : [0.1, 0.5, 0.9];
  let bytes = 0;
  let first;
  for (const [i, fraction] of fractions.entries()) {
    const out = path.join(extra.dir, `sample-${i}.${B.EXT[n.format]}`);
    const size = await encode(job, src, n, {
      ...extra, out, sampleSeconds, sampleStart: (duration - (sampleSeconds || 0)) * fraction,
      progressBase: i / fractions.length, progressSpan: 1 / fractions.length,
    }, 'Estimation…');
    first ||= { out, size };
    bytes += size;
  }
  return { bytes: exact ? bytes : Math.round((bytes * duration) / fractions.length), first, exact };
}

async function estimate(job, src, settings) {
  const n = B.normalize(settings, src.info);
  const key = previewKey(src, settings);
  const extra = await prepare(src, n, job);
  try {
    const dur = B.outputDuration(n);
    const { bytes, first, exact } = await measure(job, src, n, extra);
    const keep = path.join(DIRS.work, `preview-${id()}.${B.EXT[n.format]}`);
    fs.renameSync(first.out, keep);
    if (exact) {
      exactPreviews.set(key, keep);
      if (exactPreviews.size > 16) exactPreviews.delete(exactPreviews.keys().next().value);
    }
    return { estimate: !exact, bytes, duration: dur, sample: `/work/${path.basename(keep)}`, sampleBytes: first.size, format: n.format, size: B.outputSize(n, src.info) };
  } finally { cleanupDir(extra.dir); }
}

// Aperçu d'une image : l'image de l'export la plus proche de celle demandée, sortie par la chaîne de l'export
// (cadence, vitesse, textes et fondus à leur moment, palette du GIF entier). Une image rendue à part,
// hors de cette chaîne, pouvait ne pas exister dans le fichier exporté.
async function previewFrame(job, src, settings, frame) {
  const n = B.normalize(settings, src.info);
  const extra = await prepare(src, n, job);
  try {
    const ext = n.format === 'gif' ? 'gif' : 'png';
    const out = path.join(DIRS.work, `frame-${id()}.${ext}`);
    await encode(job, src, n, { ...extra, out, frameOnly: true, frameAt: B.outputTime(n, src.info, frame) }, 'Aperçu…');
    return { url: `/work/${path.basename(out)}` };
  } finally { cleanupDir(extra.dir); }
}

function fileName(src, n, template) {
  const t = String(template || '{titre}-{debut}-{fin}');
  const title = path.parse(src.name).name.replace(/\s*\[[\w-]{6,}\]$/, '');
  const d = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  const values = {
    titre: title, debut: n.segments[0].start, fin: n.segments[n.segments.length - 1].end,
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    heure: `${pad(d.getHours())}h${pad(d.getMinutes())}${pad(d.getSeconds())}`,
    format: n.format, largeur: B.outputSize(n, src.info).w,
  };
  let name = t.replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m));
  name = name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'clip';
  return name;
}

function outputDir() {
  const dir = store.read('settings', {}).outputDir;
  if (dir) {
    try { fs.mkdirSync(dir, { recursive: true }); return dir; } catch { /* dossier invalide : défaut */ }
  }
  return DIRS.exports;
}

function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}.${ext}`);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i}).${ext}`);
  return p;
}

// Ajustement au poids max. Les leviers sont essayés dans l'ordre choisi (n.sacrifice).
async function exportClip(job, src, settings, meta = {}) {
  const n = B.normalize(settings, src.info);
  const ext = B.EXT[n.format];
  const finalPath = meta.outputPath || uniquePath(outputDir(), fileName(src, n, meta.nameTemplate), ext);
  const exportId = meta.exportId || id();
  const out = path.join(path.dirname(finalPath), `.${exportId}-${id()}.part`);
  const extra = await prepare(src, n, job);
  const maxBytes = n.maxSizeMB * 1024 * 1024;
  const isVideo = B.VIDEO_FORMATS.includes(n.format);
  const sizable = maxBytes && !['png', 'sheet', 'mp3'].includes(n.format);
  const opts = { ...extra, out };
  const dur = B.outputDuration(n);
  const attempts = [];
  try {
    meta.onTemporary?.(out);
    let width = B.outputSize(n, src.info).w;
    let fps = B.outFps(n);
    let quality = n.quality;
    let colors = n.colors;
    let lossy = n.lossy;

    if (sizable && isVideo) {
      const audioKbps = n.audio && src.info.hasAudio ? (n.format === 'mp4' ? 128 : 96) : 0;
      opts.bitrateKbps = Math.max(50, Math.floor((maxBytes * 8 * 0.92) / dur / 1000 - audioKbps));
    } else if (sizable && dur > 6) {
      const { bytes: est } = await measure(job, src, n, extra);
      if (est > maxBytes * 0.95) plan(maxBytes * 0.9 / est);
    }

    // Répartit la réduction r (< 1) sur les leviers, dans l'ordre de sacrifice.
    function plan(r) {
      for (const k of n.sacrifice) {
        if (r >= 0.999) break;
        if (k === 'width') {
          const next = Math.min(width, Math.max(160, Math.floor(width * Math.sqrt(r))));
          r /= (next / width) ** 2;
          width = next;
        } else if (k === 'fps') {
          const next = Math.min(fps, Math.max(8, Math.floor(fps * r)));
          r /= next / fps;
          fps = next;
        } else if (k === 'quality') {
          if (n.format === 'gif') {
            // Moins de couleurs puis compression avec pertes (gifsicle).
            if (GIFSICLE && lossy < 120) { lossy = Math.min(120, lossy + 60); r /= 0.7; }
            if (r < 0.999 && colors > 64) { colors = Math.max(64, Math.floor(colors / 2)); r /= 0.85; }
          } else if (quality > 20) {
            const next = Math.max(20, Math.floor(quality - 25 * (1 - r)));
            r /= 1 - (quality - next) / 100;
            quality = next;
          }
        }
      }
      // Dernier recours : on rétrécit encore.
      if (r < 0.999) width = Math.min(width, Math.max(96, Math.floor(width * Math.sqrt(r))));
    }

    let size = 0;
    for (let i = 0; i < 6; i++) {
      Object.assign(opts, {
        widthOverride: width, fpsOverride: fps, qualityOverride: quality, colorsOverride: colors, lossyOverride: lossy,
        progressBase: sizable && !isVideo ? 0.2 : 0, progressSpan: sizable && !isVideo ? 0.8 : 1,
      });
      const cached = i === 0 && !opts.bitrateKbps ? exactPreviews.get(previewKey(src, settings)) : null;
      if (cached && fs.existsSync(cached) && (!sizable || fs.statSync(cached).size <= maxBytes)) {
        fs.copyFileSync(cached, out);
        size = fs.statSync(out).size;
      } else {
        size = await encode(job, src, n, opts, i ? `Ajustement au poids max (essai ${i + 1})…` : 'Export…');
      }
      attempts.push({ width, fps, quality, colors, lossy, bitrateKbps: opts.bitrateKbps, bytes: size });
      if (!sizable || size <= maxBytes) break;
      if (isVideo) opts.bitrateKbps = Math.max(30, Math.floor(opts.bitrateKbps * (maxBytes / size) * 0.9));
      else plan((maxBytes * 0.92) / size);
    }
    if (job.cancelled) throw new Cancelled();
    // FFprobe's bundled WebP decoder cannot inspect animated WebP. For that
    // format, validate the RIFF envelope and let the successful encoder check the payload.
    if (n.format === 'webp') {
      const header = Buffer.alloc(12);
      const fd = fs.openSync(out, 'r');
      try { fs.readSync(fd, header); } finally { fs.closeSync(fd); }
      if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8) !== 'WEBP' || header.readUInt32LE(4) + 8 !== size) {
        throw new Error('Le WebP produit est incomplet.');
      }
    } else {
      const { code, out: streams } = await run(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out], { job });
      if (code || !streams.trim()) throw new Error('Le fichier produit est illisible.');
    }
    const entry = {
      id: exportId, file: path.basename(finalPath), path: finalPath, bytes: size, format: n.format, date: Date.now(),
      mtimeMs: fs.statSync(out).mtimeMs,
      fitsMax: !sizable || size <= maxBytes, attempts, size: B.outputSize(n, src.info, width),
      // Début du clip dans la vidéo source (secondes) : retrouve le chapitre YouTube qu'il couvre.
      start: frameTime(src.info, n.segments[0].start),
      duration: dur, source: { path: src.path, name: src.name, origin: src.origin || null, externalSubs: src.externalSubs }, settings,
    };
    if (job.cancelled) throw new Cancelled();
    if (fs.existsSync(finalPath)) throw new Error('Ce nom de fichier est déjà utilisé.');
    meta.beforePublish?.(entry);
    fs.renameSync(out, finalPath);
    rememberExport(entry);
    return { ...entry, url: `/out/${entry.id}` };
  } catch (e) {
    fs.rm(out, { force: true }, () => {});
    fs.rm(`${out}.tmp.gif`, { force: true }, () => {});
    throw e;
  } finally { cleanupDir(extra.dir); }
}

function rememberExport(entry) {
  const history = store.read('history', []);
  if (!history.some((item) => item.id === entry.id)) store.write('history', [entry, ...history].slice(0, 1000));
}

function reserveOutput(src, settings, nameTemplate) {
  const normalized = B.normalize(settings, src.info);
  return uniquePath(outputDir(), fileName(src, normalized, nameTemplate), B.EXT[normalized.format]);
}

// Cas courants d'échec de ffmpeg dits en une phrase ; la sortie brute part dans le journal.
const FFMPEG_CAUSES = [
  [/No space left on device|Disk quota exceeded/i, 'Disque plein : libère de la place, puis relance l’export.'],
  [/Permission denied|Access is denied|Operation not permitted/i, 'Écriture refusée dans le dossier des exports : vérifie ses droits ou ton antivirus, puis relance.'],
  [/used by another process|Device or resource busy|Resource busy/i, 'Un fichier est ouvert dans une autre appli : ferme-la, puis relance l’export.'],
  [/No such file or directory/i, 'Fichier introuvable : la vidéo source a sans doute été déplacée ou supprimée.'],
  [/Invalid data found when processing input|moov atom not found|could not find codec parameters|Error while decoding/i, 'La vidéo source est illisible ou incomplète : retélécharge-la ou rouvre-la.'],
  [/Cannot allocate memory|Out of memory|Failed to allocate/i, 'Mémoire insuffisante : réduis la taille ou la durée du clip.'],
];
function ffmpegError(err = '') {
  const cause = FFMPEG_CAUSES.find(([re]) => re.test(err));
  if (!cause) return `ffmpeg a échoué : ${err.slice(-800)}`;
  log.warn(`ffmpeg : ${err.slice(-2000)}`);
  return `${cause[1]} (détail : Réglages › Journal / rapport)`;
}

module.exports = { exportClip, estimate, previewFrame, fileName, rememberExport, reserveOutput, activeDirs, ffmpegError };
