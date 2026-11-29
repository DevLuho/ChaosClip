// Serveur MCP local : Claude Code pilote ChaosClip (ouvrir une vidéo, regarder une image, estimer, exporter, suivre).
// Lancé par « node mcp.js » (voir .mcp.json). Le protocole, du JSON-RPC en stdio à une ligne par message, est écrit
// à la main : une trentaine de lignes en bas du fichier, pas de quoi ajouter une dépendance. Aucun port n'est ouvert
// ici : chaque outil appelle l'API de ChaosClip sur 127.0.0.1 (server.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

// stdout est réservé au protocole : le journal du serveur lancé ici part sur stderr.
console.log = console.error;

// Dossiers de données où un ChaosClip en marche a écrit son port (data/serveur.json) : le dépôt (npm start), l'appli
// Electron, puis le dossier à part où ce script lance son propre serveur. CHAOSCLIP_DATA impose un seul dossier.
const appData = process.env.APPDATA || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
  : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
const DOSSIERS = process.env.CHAOSCLIP_DATA ? [process.env.CHAOSCLIP_DATA]
  : [__dirname, path.join(appData, 'chaosclip'), path.join(appData, 'chaosclip-mcp')];
// Appli installée d'avant ce fichier : son port habituel (electron/main.js).
const PORT_APPLI = process.env.CHAOSCLIP_DATA ? [] : [4871];

let chaosclip = null; // adresse du ChaosClip joint (promesse)
let origine = ''; // lequel, dit par « ouvrir » : l'appli installée et le dépôt n'ont pas forcément le même code
let lance = null; // serveur lancé ici, faute d'en trouver un

async function connecter() {
  const ports = DOSSIERS.map((dir) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'data', 'serveur.json'), 'utf8')).port; } catch { return 0; }
  });
  for (const port of new Set([...ports, ...PORT_APPLI].filter(Boolean))) {
    const url = `http://127.0.0.1:${port}`;
    // Fichier resté d'un ChaosClip fermé, port repris par un autre programme : seule une vraie réponse compte.
    const file = await fetch(`${url}/api/queue`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null);
    if (Array.isArray(file?.items)) { origine = `ChaosClip déjà ouvert (${url})`; return url; }
  }
  process.env.CHAOSCLIP_DATA = DOSSIERS.at(-1);
  lance ||= await require('./server').start(0, { open: false });
  const url = `http://127.0.0.1:${lance.server.address().port}`;
  origine = `serveur lancé sans fenêtre par mcp.js (${url}), code du dépôt, données dans ${DOSSIERS.at(-1)}`;
  return url;
}

async function api(method, route, body, encore = true) {
  const base = await (chaosclip ||= connecter().catch((e) => { chaosclip = null; throw e; }));
  const r = await fetch(base + route, {
    method, headers: { 'Content-Type': 'application/json', 'X-ChaosClip': '1' }, body: body && JSON.stringify(body),
  }).catch(() => null);
  if (!r) {
    // ChaosClip fermé depuis : on en cherche un autre, une fois. Les sources ouvertes sont à rouvrir.
    chaosclip = null;
    if (encore) return api(method, route, body, false);
    throw new Error('ChaosClip ne répond pas.');
  }
  if (r.ok) return r;
  const erreur = (await r.json().catch(() => null))?.error;
  throw new Error(erreur || `${method} ${route} : réponse ${r.status} (route absente de cette version de ChaosClip ?)`);
}
const lire = async (...args) => (await api(...args)).json();
const enc = encodeURIComponent;

// Les temps de chaque image (info.frameTimes, un nombre par image) noieraient la réponse : seul leur nombre est gardé.
const resume = ({ info: { frameTimes, ...info }, ...source }) => ({
  ...source, info: { ...info, images: frameTimes?.length ?? Math.round(info.duration * info.fps) },
});

// État d'une tâche, attendu jusqu'à `attendre` secondes tant qu'elle tourne.
async function suivre(id, attendre) {
  const fin = Date.now() + Math.min(120, Math.max(0, Number(attendre) || 0)) * 1000;
  for (;;) {
    const tache = await lire('GET', `/api/job/${enc(id)}`);
    if (tache.result?.info) tache.result = resume(tache.result);
    if (!['running', 'queued'].includes(tache.status) || Date.now() >= fin) return tache;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const SOURCE = { type: 'string', description: 'Identifiant de la source, donné par « ouvrir ».' };
const TACHE = { type: 'string', description: 'Identifiant de la tâche.' };
const ATTENDRE = { type: 'number', description: 'Secondes d’attente au plus (120 max) tant que la tâche tourne.' };
const REGLAGES = {
  type: 'object',
  description: 'Réglages d’export, tous facultatifs (normalize dans lib/build.js). format : gif (par défaut), webp, apng, avif, '
    + 'mp4, webm, mp3, png, sheet. Passage : startFrame et endFrame, numéros d’images bornes comprises (sans endFrame, une seule '
    + 'image), ou segments [{ start, end, speed, hold }]. width (0 = taille d’origine), fps (0 = cadence d’origine), '
    + 'crop { x, y, w, h }, speed, loop, pingpong, reverse, maxSizeMB (poids max), quality (webp, avif : qualité ; mp4, webm : crf), '
    + 'colors et dither (gif), audio (mp4, webm), texts [{ content, x, y, size }], filters { brightness, contrast, saturation… }.',
};

// Une tâche vient avec son état : status (queued, running, done, error, cancelled), progress de 0 à 1, result à la fin.
const OUTILS = {
  ouvrir: {
    description: 'Ouvre une vidéo dans ChaosClip : chemin d’un fichier local, ou lien (téléchargé : la réponse est alors une tâche, '
      + 'dont le résultat est la source). Donne l’identifiant de la source, sa taille, sa cadence et son nombre d’images.',
    props: { entree: { type: 'string', description: 'Chemin du fichier, ou lien http(s).' }, attendre: ATTENDRE },
    requis: ['entree'],
    run: async ({ entree, attendre = 60 }) => {
      const r = await lire('POST', '/api/source', { input: String(entree) });
      return r.job ? suivre(r.job, attendre) : { ...resume(r.source), chaosclip: origine };
    },
  },
  source: {
    description: 'Infos d’une source déjà ouverte.',
    props: { id: SOURCE },
    requis: ['id'],
    run: async ({ id }) => resume((await lire('GET', `/api/source/${enc(id)}`)).source),
  },
  image: {
    description: 'Image exacte de la source à un numéro d’image (0 = la première), pour la regarder.',
    props: {
      id: SOURCE,
      image: { type: 'integer', description: 'Numéro de l’image.' },
      largeur: { type: 'integer', description: 'Largeur maximale en pixels (960 par défaut, 0 = taille d’origine).' },
    },
    requis: ['id', 'image'],
    run: async ({ id, image, largeur = 960 }) => {
      const r = await api('GET', `/api/frame/${enc(id)}?f=${Math.round(Number(image)) || 0}&w=${Math.round(Number(largeur)) || 0}`);
      return [{ type: 'image', data: Buffer.from(await r.arrayBuffer()).toString('base64'), mimeType: 'image/png' }];
    },
  },
  estimer: {
    description: 'Estime le poids et la durée d’un export sans l’écrire.',
    props: { id: SOURCE, reglages: REGLAGES, attendre: ATTENDRE },
    requis: ['id'],
    run: async ({ id, reglages = {}, attendre = 60 }) => suivre((await lire('POST', `/api/estimate/${enc(id)}`, { settings: reglages })).job, attendre),
  },
  exporter: {
    description: 'Lance un export et rend sa tâche sans attendre : la suivre avec « tache ». Son résultat donne le chemin du fichier.',
    props: { id: SOURCE, reglages: REGLAGES, nom: { type: 'string', description: 'Nom du fichier, sans extension.' }, attendre: ATTENDRE },
    requis: ['id'],
    run: async ({ id, reglages = {}, nom, attendre = 0 }) => suivre((await lire('POST', `/api/export/${enc(id)}`, { settings: reglages, name: nom })).job, attendre),
  },
  tache: {
    description: 'État d’une tâche (export, estimation, téléchargement) : avancement, puis résultat ou erreur.',
    props: { id: TACHE, attendre: ATTENDRE },
    requis: ['id'],
    run: ({ id, attendre = 30 }) => suivre(id, attendre),
  },
  annuler: {
    description: 'Annule une tâche en attente ou en cours.',
    props: { id: TACHE },
    requis: ['id'],
    run: ({ id }) => lire('POST', `/api/job/${enc(id)}/cancel`, {}),
  },
  file: {
    description: 'File d’attente : exports et téléchargements en attente, en cours ou finis depuis moins d’une heure.',
    run: () => lire('GET', '/api/queue'),
  },
  historique: {
    description: 'Derniers exports, du plus récent au plus ancien : fichier, poids, taille, durée, réglages.',
    props: { nombre: { type: 'integer', description: 'Combien en rendre (10 par défaut).' } },
    run: async ({ nombre }) => ({
      items: (await lire('GET', '/api/history')).items.slice(0, Math.max(1, Math.round(Number(nombre)) || 10))
        .map(({ id, file, path: chemin, format, bytes, size, duration, date, exists, source, settings }) => ({
          id, file, path: chemin, format, bytes, size, duration, date: new Date(date).toISOString(), exists, source: source?.path, settings,
        })),
    }),
  },
};

// ---------- protocole ----------

async function traiter({ method, params = {} }) {
  if (method === 'initialize') {
    // Seuls les outils servent, les mêmes dans toutes les versions du protocole : celle du client est reprise.
    return { protocolVersion: params.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'chaosclip', version: require('./package.json').version } };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    return { tools: Object.entries(OUTILS).map(([name, o]) => ({ name, description: o.description, inputSchema: { type: 'object', properties: o.props || {}, required: o.requis || [] } })) };
  }
  if (method === 'tools/call') {
    const outil = OUTILS[params.name];
    if (!outil) throw Object.assign(new Error(`Outil inconnu : ${params.name}`), { code: -32602 });
    try {
      const r = await outil.run(params.arguments || {});
      return { content: Array.isArray(r) ? r : [{ type: 'text', text: JSON.stringify(r, null, 1) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
  }
  throw Object.assign(new Error(`Méthode inconnue : ${method}`), { code: -32601 });
}

const repondre = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
async function recevoir(ligne) {
  let message;
  try { message = JSON.parse(ligne); } catch { return repondre({ id: null, error: { code: -32700, message: 'JSON invalide' } }); }
  if (message.id === undefined || !message.method) return; // notification ou réponse : rien à rendre
  try { repondre({ id: message.id, result: await traiter(message) }); } catch (e) { repondre({ id: message.id, error: { code: e.code || -32603, message: e.message } }); }
}

const attendus = [];
require('readline').createInterface({ input: process.stdin })
  .on('line', (ligne) => { if (ligne.trim()) attendus.push(recevoir(ligne)); })
  .on('close', async () => {
    await Promise.all(attendus);
    // Claude Code est parti : le serveur lancé ici s'arrête avec ce script, les ffmpeg de ses tâches aussi.
    if (lance) { const { jobs, cancelJob } = require('./lib/proc'); for (const id of jobs.keys()) cancelJob(id); }
    process.exit(0);
  });
