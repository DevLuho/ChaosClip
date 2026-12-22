# AGENTS.md

ChaosClip : découpe et export vidéo à l'image près, appli locale pour Windows (Electron) et Android. Code, interface, commits et documentation en français. Commandes, publication d'une version et serveur MCP : [`README.md`, Développement](README.md#développement).

**Dépôt public** : jamais de secret, de nom de membre, de chemin personnel ni de détail privé dans le code, les tests, les commits ou la documentation.

## Commandes

```bash
npm ci                       # d'abord : tout en dépend, mcp.js et l'APK compris
npm start                    # serveur seul, http://localhost:4870 (PORT, NO_OPEN=1, CHAOSCLIP_DATA=<dossier>)
npm test                     # tous les tests
node --test test/x.test.js   # un seul fichier
```

Ni lint ni étape de build pour l'interface (`public/`, modules ES chargés tels quels).

## Règles

- **Précision à l'image** : la cadence annoncée est une moyenne, et certaines vidéos ont des images à intervalles irréguliers (`info.frameTimes`). Un numéro d'image devient un temps par `lib/frames.js` (serveur) ou `ctx.frameTime` / `ctx.frameAt` (`public/js/ctx.js`), jamais par `image / fps`.
- **ffmpeg lit `source.input`, pas `source.path`** : pour un .ts, un .mpg ou un WebP animé, `input` est une copie de travail où ffmpeg sait se placer (`lib/media.js`).
- **`lib/build.js` reste pur** : réglages vers arguments ffmpeg, sans accès disque.
- **Le même serveur tourne sur Android**, dans Node 18.20.4 compilé sans ICU (`new TextDecoder('utf-8', { fatal: true })` y plante), avec express et ses dépendances pour seuls paquets npm. Un autre paquet utilisé par le serveur s'ajoute à la tâche `nodeProject` de `android/app/build.gradle`. `GIFSICLE` y est nul.
- **Nouveau fichier ou dossier à la racine utilisé par l'appli** : l'ajouter à `build.files` dans `package.json` (Windows) et à `nodeProject` (Android). Ne pas créer de `files` sous `build.win` : cette liste remplacerait l'autre au lieu de la compléter.
- **Sécurité** (`server.js`) : écoute sur 127.0.0.1 seulement, nom d'hôte vérifié, en-tête `X-ChaosClip: 1` exigé sur toute écriture, cookie secret sur Android. Le jeton Chaos Tools et les adresses de webhook passent par `lib/secrets.js` et ne sont jamais renvoyés à la page.
- **Textes** : l'interface existe en français et en anglais. La phrase française exacte est la clé de `public/js/i18n-en.js` : changer l'une oblige à changer l'autre, et aucun test ne signale un oubli. Dans le code, passer par `t('…')`. Le message d'une `Error` du serveur s'affiche tel quel : l'écrire pour l'utilisateur, le détail technique va au journal.
- **Raccourcis** : un raccourci changé dans `public/js/keys.js` se reporte dans le tableau du README.
- **Fichiers temporaires** : au démarrage, `lib/cleanup.js` supprime de `work/` les dossiers `job-*` et tout ce qui a plus de 7 jours, sauf `logos` et `series.protectedFiles()`. Le vidage demandé par l'utilisateur épargne en plus les fichiers des vidéos ouvertes (`openFiles()`, `server.js`) et les exports en cours. Un nouveau fichier à garder doit être ajouté à ces listes.
- **ChaosBooru** : `booru-page.js` et `booru-lot.js` chargent en direct, par `/site` (`lib/site.js`), l'éditeur et l'import en lot de Chaos Tools. Un défaut de ces formulaires se corrige le plus souvent là-bas.

## Commits et versions

- Commit et push **directement sur `main`**, au nom du propriétaire du dépôt : l'identité Git des commits précédents (`git log -1`), jamais celle d'un outil.
- **Aucune signature d'outil ou d'IA** : ni `Co-Authored-By`, ni `Claude-Session`, ni nom de modèle.
- Seulement si `main` est impossible : une branche `TYPE/NomDeLaTache` (`FEAT`, `FIX`, `BUG`, `TEC` ou `DOC`, jamais `claude/…`) et une Pull Request complète, ouverte tout de suite.
- Titre : `Domaine : ce qui change pour l'utilisateur`, par exemple `Séries : « Tout valider » valide d'un clic chaque extrait prêt`. **Tous les titres depuis la version précédente deviennent les notes de version** (`.github/workflows/release.yml`), lues par les utilisateurs dans la fenêtre « Nouveautés » : pas de jargon, rien de privé. Le détail technique va dans le corps du message.
- Le commit de version s'intitule `Version X.Y.Z` : l'appli masque ces titres-là, un simple « Version » s'afficherait.
- Mineur et correctif restent sous 100 : `versionCode` d'Android en dépend.
- **Un push sur `main` atteint déjà des utilisateurs** : les copies clonées proposent chaque nouveau commit (`lib/updater.js`).
- **Ne jamais lancer `npm run apk` pour un essai** : il remplace l'APK de la release publique et, sans `android/keystore.properties`, le signe avec une clé de test qu'Android refusera en mise à jour. Pour un essai : `gradlew assembleDebug` dans `android/`.

## Tests

- Poser `CHAOSCLIP_DATA` vers un dossier temporaire **avant** de charger `server.js` ou `lib/` : sans lui, `lib/env.js` range tout dans le dépôt dès son chargement. Démarrer ensuite par `start(0, { open: false })`. `YTDLP_PATH` pointé vers un fichier présent (`process.execPath`) évite de télécharger yt-dlp.
- La CI passe avec deux ffmpeg différents : celui livré dans l'appli sous Windows (`build/ffmpeg.js`), `ffmpeg-static` sous Linux, qui plante sur tout .ts.
- Les outils MCP `chaosclip` se branchent sur un ChaosClip déjà ouvert, donc parfois sur **l'appli installée et non sur le code du dépôt**. Pour un fichier local, la réponse de `ouvrir` dit lequel (`chaosclip`) ; le README dit comment forcer le code du dépôt.
