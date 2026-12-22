// Messages montrés au membre quand yt-dlp ou ffmpeg échoue.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chaosclip-messages-'));
process.env.CHAOSCLIP_DATA = tmp; // avant tout lib/ : lib/env.js range ses dossiers dès son chargement
// Faux yt-dlp, lancé par Node comme l'est la version Android par Python : note chaque appel et refuse le certificat
// de « entreprise » sans ceux du système, celui de « maison » avec eux, et celui de « inconnu » toujours.
process.env.YTDLP_PYTHON = process.execPath;
process.env.YTDLP_PATH = path.join(tmp, 'yt-dlp.js');
fs.writeFileSync(process.env.YTDLP_PATH, `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('test'); process.exit(); }
const system = args.includes('no-certifi');
const url = args.at(-1);
require('fs').appendFileSync(__dirname + '/appels', (system ? 'système ' : 'yt-dlp ') + url + '\\n');
if (url === 'inconnu' || (url === 'entreprise' && !system) || (url === 'maison' && system)) {
  console.error('ERROR: [youtube] abc: Unable to download API page: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed; please report this issue on https://github.com/yt-dlp/yt-dlp/issues');
  process.exit(1);
}
console.log(JSON.stringify({ title: url }));
`);
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { isStale, ytError, analyze } = require('../lib/ytdlp');

test('yt-dlp : une erreur d’extraction déclenche la mise à jour, pas une vidéo privée', () => {
  assert.ok(isStale('ERROR: [youtube] abc: Unable to extract uploader id'));
  assert.ok(isStale('ERROR: unable to download video data: HTTP Error 403: Forbidden'));
  assert.ok(!isStale('ERROR: [youtube] abc: Private video. Sign in if you\'ve been granted access'));
  assert.ok(!isStale(''));
});

test('yt-dlp : un certificat refusé fait essayer ceux du système, gardés tant qu’ils passent', async () => {
  const calls = async (url) => {
    fs.rmSync(path.join(tmp, 'appels'), { force: true });
    const result = await analyze(url).catch((e) => e);
    return [result.title || result.message, fs.readFileSync(path.join(tmp, 'appels'), 'utf8').trim().split('\n')];
  };
  assert.deepStrictEqual(await calls('entreprise'), ['entreprise', ['yt-dlp entreprise', 'système entreprise']]);
  assert.deepStrictEqual(await calls('entreprise'), ['entreprise', ['système entreprise']]);
  assert.deepStrictEqual(await calls('maison'), ['maison', ['système maison', 'yt-dlp maison']]);
  const [message, tried] = await calls('inconnu');
  assert.match(message, /^yt-dlp : Connexion refusée : ton appareil ne reconnaît pas le certificat/);
  assert.deepStrictEqual(tried, ['yt-dlp inconnu', 'système inconnu']); // aucune mise à jour (-U) : yt-dlp n'est pas en cause
});

test('yt-dlp : les cookies sont conseillés pour une limite d’âge, pas pour « API page »', () => {
  assert.match(ytError('ERROR: [youtube] abc: This video is age-restricted'), /cookies/);
  assert.doesNotMatch(ytError('ERROR: [youtube] abc: Unable to download API page: timed out'), /cookies/);
});

test('Export : un échec courant de ffmpeg est dit en une phrase', () => {
  const { ffmpegError } = require('../lib/exporter');
  assert.match(ffmpegError('av_interleaved_write_frame(): No space left on device'), /^Disque plein/);
  assert.match(ffmpegError('x.mp4: Invalid data found when processing input'), /illisible/);
  assert.match(ffmpegError('Unknown encoder foo'), /^ffmpeg a échoué : Unknown encoder foo$/);
});
