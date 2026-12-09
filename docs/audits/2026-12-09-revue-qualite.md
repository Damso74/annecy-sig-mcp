# Revue qualité — 9 décembre 2026

Mission exécutée sur YogaPro7, branche `codex/qualite-20261209`, base
`6e896deb33ddf6d913d54544ca80f65a36f04afe` (également `origin/main` local au départ).
Revue du code exécutable et tests unitaires simulés ; aucune vérification du SIG réel.
Node `22.12.0`, npm `11.3.0`, Vitest `5.1.2`. Le moteur déclaré accepte Node >=22 ;
la montée à Node 24 du dépôt n'est donc pas qualifiée par cette exécution sur Node 22.

## Structure et outillage

- `src/server.ts` enregistre les outils MCP et leur politique de transport ;
  `src/tools/` porte les requêtes, le routeur citoyen et les rapports.
- `src/arcgis/` construit les URL, effectue les GET, borne les réponses et gère
  cache/repli GeoJSON. `src/registry.ts` et les overrides générés définissent le périmètre.
- `src/inventory/` sépare résolution, métadonnées, échantillonnage et diagnostics ;
  `src/contracts/` valide les sorties structurées.
- `src/runtime/` porte HTTP, authentification, quotas, délais et logs.
  Les trois adaptateurs `api/` importent les artefacts compilés `dist/`.
- Scripts disponibles : `typecheck`, `typecheck:api`, `test`, `test:coverage`,
  `schemas:check`, puis build, smoke, audit npm et synchronisation de registre.
  Aucun script `lint` ni configuration de linter n'est présent.
- Les tsconfig officiels excluent les tests. Un contrôle TypeScript complémentaire
  des nouveaux tests et du support ajouté a donc été effectué sans émission.

## Constats priorisés

### P1 — qualité des tests : appels implicites dans une suite « offline » (corrigé)

`tests/v1.2.citizenQuery.test.ts` exécutait quatre questions routables sans double
ArcGIS. Le garde-fou de mission a bloqué **quatre tentatives fetch**, alors que les
16 tests du fichier passaient : `citizen_query` absorbait les erreurs et le
test ne vérifiait que le texte de réponse. Aucun de ces appels n'a atteint le réseau.

La suite injecte maintenant des métadonnées et une collection vide synthétiques.
`tests/helpers/offlineFetchGuard.ts`, chargé par Vitest, refuse les fetch non simulés
et fait échouer la suite même si l'erreur est absorbée. `envDir: false` désactive le
chargement automatique des fichiers d'environnement par Vite.
L'opt-in historique `RUN_NETWORK_TESTS=true` reste explicite ; l'intégration Redis
facultative n'autorise nativement que ses adresses de boucle locale. Ces opt-ins
étaient désactivés pendant toute la mission.

### P2 — Q-PROJECTION : projection publique fondée sur les propriétés brutes

`src/tools/queryLayer.ts:55-78` construit notamment `phone` depuis `p.telephone`,
avant l'application de la liste de champs à cette projection. Les lignes 255-257
transmettent les propriétés brutes au normaliseur. `equipements/9` est publique
mais ses champs autorisés sont seulement `objectid`, `adresse`, `commune`
(`src/registry.fields.generated.ts:68-70`).

Une réponse simulée ajoutant un téléphone hors périmètre le fait donc ressortir
dans `query_layer`, et le même normaliseur sert `search_nearby`. Les requêtes
sortantes demandent correctement les champs autorisés : ce défaut suppose qu'un
amont renvoie des propriétés supplémentaires. **Aucune fuite réelle constatée.**
`citizen_query` reconstruit sa liste citoyenne sans recopier ce téléphone.
Attente de suppression conservée en `it.skip` dans `qualityTools.test.ts`.

### P2 — Q-R01 : concurrence sur la classification travaux

`src/tools/generateOpenDataBrief.ts:93-112` sauvegarde puis modifie
`OPEN_DATA_TRAVAUX_TIER` autour d'un `await`. Deux appels démarrant successivement
avec `red` puis `orange`, et terminant dans le même ordre, laissent `red` dans
l'environnement alors qu'aucune valeur n'existait initialement. La classification
des appels suivants peut être affectée. Reproduction par promesses contrôlées,
conservée en `it.skip` dans `qualityReports.test.ts`. Une correction devra passer
la politique par paramètres plutôt que par état global ; aucune correction ici.

### P2 — Q-03 : troncature GeoJSON silencieuse

`src/arcgis/client.ts:55-63` ne reporte pas `exceededTransferLimit` pour une
`FeatureCollection`, contrairement au chemin Esri JSON ligne 71. L'avertissement
de `query_layer` ligne 249 et les diagnostics d'inventaire peuvent donc manquer
sur une réponse GeoJSON tronquée. Fixture dédiée et attente `rawExceeded: true`
ignorée dans `qualityArcgisBoundaries.test.ts`.

### P2 — Q-INV-01 : géométries GeoJSON vides considérées comme présentes

`src/utils/geometry.ts:58-65` ne vérifie les coordonnées vides que pour `Point`.
Un `Polygon` à coordonnées vides fait renvoyer `present` à
`src/inventory/inventorySampling.ts:12-13`. L'inventaire et ses rapports peuvent
surestimer la géométrie disponible ; les scores géométriques en dépendent.
Reproduction ignorée dans `qualityInventory.test.ts`, attente `missing`.

### P2 — Q-COUNT : domaine du comptage insuffisamment validé

`src/arcgis/client.ts:146-163`, contrôle ligne 160 : seul `typeof === "number"`
est vérifié. Un comptage négatif ou fractionnaire est accepté. Quatre attentes
ignorées dans `qualityTools.test.ts` couvrent aussi NaN/Infinity pour les clients
injectés ; ces deux dernières valeurs ne peuvent pas provenir d'un JSON valide.

### P2 — Q-02 : bornage incohérent pour un maximum configuré négatif

`src/config.ts:134-135` borne le défaut avec le maximum brut, puis normalise ce
maximum séparément. `DEFAULT_RESULT_LIMIT=100`, `MAX_RESULT_LIMIT=-2` produit
un défaut de -2 pour un maximum de 1. Attente du couple 1/1 ignorée dans
`qualityArcgisBoundaries.test.ts` ; aucune configuration réelle consultée.

### P2 défensif — Q-01 : préfixe d'URL sans frontière de chemin

`src/arcgis/urls.ts:24` utilise `startsWith(base)`. Une URL sur le bon hôte dont
le chemin commence par `services-hors-perimetre/` satisfait ce contrôle.
Les outils construisent actuellement leurs chemins depuis le registre :
**aucun contournement des outils MCP démontré**. Le garde-fou URL reste trop large
pris isolément. Attente de refus ignorée dans `qualityArcgisBoundaries.test.ts`.

## Garde-fous constatés et limites

- Lecture seule : client ArcGIS en GET, HTTPS et hôte contrôlés, redirections
  manuelles sans suivi ; aucune route d'édition utilisée par les outils examinés.
- Allowlist : validation service/couche et champs avant les requêtes. En HTTP,
  les filtres publics sont typés et compilés avec échappement des littéraux ;
  le WHERE libre est réservé au transport local.
- Public/interne : politique HTTP imposée dans l'enregistrement des outils,
  refus explicite du mode interne et des écritures de rapports distantes.
  L'interne reste accessible au transport stdio local par conception.
- Erreurs/délais : codes ArcGIS réduits sans recopier les messages fournisseur,
  corps bornés, cache borné, annulation parent, timeout ArcGIS et budget HTTP
  global. Repli GeoJSON ciblé sur les refus de format. Les budgets locaux stdio
  restent ceux des appels individuels ; disponibilité et latence réelles non mesurées.
- Données personnelles : filtrage des clés et métadonnées, refus citoyen des
  demandes nominatives, vue travaux publique réduite, logs structurés sans question
  ni coordonnées. Ces protections par noms de champs ne certifient pas l'absence
  de données personnelles dans une valeur texte autorisée. Aucune donnée métier
  réelle n'a été lue ni échantillonnée ; le défaut défensif Q-PROJECTION reste ouvert.

## Tests ajoutés

| Suite | Modules ciblés | Réussites | Ignorés pour défauts |
| --- | --- | ---: | ---: |
| `qualityTools` | citizenQuery, queryLayer, countLayer, describeLayer, listLayers | 18 | 5 |
| `qualityInventory` | inventoryDiagnostics, inventoryFields, inventoryResolution, inventorySampling, buildLayerInventoryRow | 26 | 1 |
| `qualityReports` | generateInventoryReport, generateOpenDataBrief, generateChatbotReadinessReport, generateLayerActionPlan, generateInternalDashboardBrief | 18 | 1 |
| `qualityArcgisBoundaries` | arcgis/client, arcgis/urls, config | 8 | 3 |
| **Total** | **18 modules ciblés, fixtures synthétiques** | **70** | **10** |

Les dix attentes ignorées couvrent les sept défauts de production ci-dessus.
Des copies temporaires, où ces seuls cas sont transformés en `it.fails`, ont produit
**10 échecs attendus confirmés**, 0 échec inattendu ; les fichiers du dépôt restent
en `skip`. Aucun changement dans `src/`, `api/`, les schémas, le lockfile ou `.github/`.

## Validation exacte

Répertoire temporaire de mission (`$T` ci-dessous) :
`C:\Users\credo\Code\_pilotage\tmp\annecy-sig-mcp-qualite-20261209`.
Les journaux, configurations auxiliaires, copies de reproduction, caches et
exports de test y sont placés. TMP/TEMP et REPORT_OUTPUT_DIR sont dirigés vers ce
répertoire ; les accès distants sont désactivés et les identifiants de test factices.

| Commande | Résultat |
| --- | --- |
| `npm ci --no-audit --no-fund --cache "$T\npm-cache"` | code 0, 198 paquets installés, lockfile inchangé |
| `npm run lint` | code 1, script absent ; aucun contrôle lint exécuté |
| `npm run typecheck` | code 0, 0 erreur |
| `npm run typecheck:api` | code 1, 3 erreurs TS2307 : imports `dist/runtime/httpHandler.js` absents sans compilation |
| `node "$T\typecheck-api-source.mjs"` | code 0, 0 erreur ; contrôle complémentaire sans émission des adaptateurs API, résolution des trois imports vers `src/runtime/httpHandler.ts` |
| `node node_modules/typescript/bin/tsc --noEmit -p "$T\tsconfig.tests-quality.json"` | code 0, 0 erreur sur nouveaux tests et support ajouté |
| `node node_modules/vitest/vitest.mjs run --config "$T\vitest.offline.config.ts" --configLoader runner --reporter=default --reporter=json --outputFile.json="$T\tests-unitaires.json" --silent=passed-only` | code 0, 47 fichiers réussis, **437 tests réussis, 0 échec, 15 ignorés**, 14,63 s |
| `node node_modules/vitest/vitest.mjs run --config "$T\vitest.reproductions.config.ts" --configLoader runner --testNamePattern='Q-' --reporter=default --reporter=json --outputFile.json="$T\reproductions.json" --silent=passed-only` | code 0, 4 fichiers réussis, **10 échecs attendus**, 70 autres cas filtrés, 1,37 s |
| `git diff --check` | code 0 |

La configuration auxiliaire importe celle du dépôt et impose un worker,
`fileParallelism: false`, `maxConcurrency: 1`, des caches externes et l'exclusion
des fichiers `*.e2e.test.ts` / `*.integration.test.ts`. Les cinq anciens tests réseau
restent ignorés (`RUN_NETWORK_TESTS=false`), en plus des dix nouveaux cas de défauts.
Le heap Node est plafonné à 512 Mio par processus. Aucune couverture globale chiffrée
n'est revendiquée : ni coverage, ni build, smoke, Docker, E2E, audit npm ou CI exécutés.

## Suites à donner

Corriger séparément les sept défauts documentés, avec autorisation de modifier la
production, puis réactiver leurs dix tests. Choisir et configurer un linter.
Le script API standard exige toujours les artefacts de compilation : le contrôle
complémentaire depuis les sources ne certifie pas ces artefacts ni le déploiement.
Une validation Node 24 et une recette réseau éventuelle relèvent d'une autre mission.
