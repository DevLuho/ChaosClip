// Serveur MCP (mcp.js) : on lui parle comme Claude Code, en JSON-RPC par stdio, jusqu'à un export fini.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chaosclip-mcp-'));
const src = path.join(tmp, 'source.mp4');
spawnSync(require('ffmpeg-static'), ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2', '-c:v', 'libx264', src]);

// CHAOSCLIP_DATA impose le dossier : le script ne va pas chercher l'appli ouverte sur ce PC.
// YTDLP_PATH vers un fichier présent : le serveur ne télécharge pas yt-dlp.
function client() {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp.js')], {
    env: { ...process.env, CHAOSCLIP_DATA: path.join(tmp, 'data'), YTDLP_PATH: process.execPath },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line); // tout ce qui sort sur stdout doit être du protocole
    waiting.get(message.id)(message);
  });
  let next = 1;
  const rpc = (method, params) => new Promise((resolve) => {
    waiting.set(next, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: next++, method, params })}\n`);
  });
  const tool = async (name, args = {}) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    assert.ok(!result.isError, `${name} : ${result.content[0].text}`);
    return result.content[0].type === 'text' ? JSON.parse(result.content[0].text) : result.content[0];
  };
  return { child, rpc, tool };
}

test('MCP : initialize, tools/list, puis un export suivi jusqu’à la fin', async () => {
  const a = client();
  const b = client();
  try {
    const init = await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.strictEqual(init.result.serverInfo.name, 'chaosclip');
    assert.strictEqual(init.result.protocolVersion, '2025-06-18');
    a.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const { tools } = (await a.rpc('tools/list')).result;
    assert.deepStrictEqual(tools.map((t) => t.name), ['ouvrir', 'source', 'image', 'estimer', 'exporter', 'tache', 'annuler', 'file', 'historique']);
    assert.strictEqual((await a.rpc('inconnue')).error.code, -32601);

    const source = await a.tool('ouvrir', { entree: src });
    assert.strictEqual(source.info.images, 48);
    assert.match(source.chaosclip, /lancé sans fenêtre/);
    const image = await a.tool('image', { id: source.id, image: 12, largeur: 160 });
    assert.strictEqual(image.type, 'image');
    assert.strictEqual(Buffer.from(image.data, 'base64').toString('latin1', 1, 4), 'PNG');

    const reglages = { format: 'gif', startFrame: 0, endFrame: 11, width: 160 };
    const estimation = await a.tool('estimer', { id: source.id, reglages });
    assert.ok(estimation.result.bytes > 0);
    let tache = await a.tool('exporter', { id: source.id, reglages });
    assert.strictEqual(tache.kind, 'export');
    while (['queued', 'running'].includes(tache.status)) tache = await a.tool('tache', { id: tache.id, attendre: 5 });
    assert.strictEqual(tache.status, 'done', tache.error);
    assert.strictEqual(fs.statSync(tache.result.path).size, tache.result.bytes);
    assert.strictEqual((await a.tool('historique')).items[0].path, tache.result.path);
    assert.strictEqual((await a.tool('file')).items[0].id, tache.id);
    assert.strictEqual((await a.tool('annuler', { id: tache.id })).ok, false);

    // Un second script trouve le port écrit par le serveur du premier et s'y branche : il connaît sa source.
    assert.strictEqual((await b.tool('source', { id: source.id })).info.images, 48);
    const absente = (await b.rpc('tools/call', { name: 'source', arguments: { id: 'absente' } })).result;
    assert.ok(absente.isError);
    assert.match(absente.content[0].text, /Source inconnue/);
  } finally {
    b.child.stdin.end();
    a.child.stdin.end();
  }
});
