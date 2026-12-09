# Corrections de sécurité — 9 décembre 2026

Mission exécutée sur **YogaPro7**, dépôt `C:\Users\credo\Code\annecy-sig-mcp`,
branche `codex/securite-20261209`. Base : `f1afc14817aebd7d892c633cab03f7a489627b23`,
identique à la référence locale `origin/codex/correctifs-20261209` au départ.
Aucun fetch ni intégration de base nécessaire ; aucun conflit.

Source : revue externe
`C:\Users\credo\Code\_pilotage\revues\2026-12-09-securite-annecy-sig-mcp.md`
(0 critique, 0 élevée, 6 moyennes, 6 faibles). La mission autorise à documenter
les choix produit et changements visibles sans les appliquer.

## Traitement des constats

| Constat | Traitement | Preuve / limite |
| --- | --- | --- |
| SEC-01, moyenne | Corrigé | Quotas par appel d'outil, admission du lot avant exécution, 100 messages maximum, 4 outils simultanés, réponse cumulée bornée à 8 Mio. |
| SEC-02, moyenne | Arbitrage produit requis, non modifié | Le remplacement des titres/adresses libres modifierait les informations citoyennes affichées. Décisions de publication précisées ci-dessous. |
| SEC-03, moyenne | Corrigé | Champs intersectés avec l'allowlist avant le réseau ; aucun fallback `*` public, identifiant de secours seulement autorisé. |
| SEC-04, moyenne | Corrigé pour l'absence de secret et le fallback connu | Génération refusée en hébergement si salt absent, vide ou égal au fallback public. Algorithme et identifiants configurés préservés. |
| SEC-05, moyenne | Corrigé | Expiration effective, plafond de 10 000 compteurs, saturation bloquante sans éviction d'un quota actif. |
| SEC-06, moyenne | Arbitrage produit requis, non modifié | Rendre le Bearer obligatoire changerait la politique d'accès anonyme actuellement documentée. |
| SEC-07, faible | Hors périmètre de correction demandé | Les noms de champs hors allowlist dans les diagnostics d'inventaire restent à masquer en public. |
| SEC-08, faible | Hors périmètre de correction demandé | La projection des métadonnées publiques étendues reste à définir. |
| SEC-09, faible | Hors périmètre de correction demandé | Le refus serveur des origines hors liste reste à traiter. |
| SEC-10, faible | Hors périmètre de correction demandé | Verrou inchangé ; avis Hono/minimatch de la revue non réévalués. Pas de migration majeure de dépendance. |
| SEC-11, faible | Fichiers interdits | Aucun changement de `.github/`, garde-fou CI restant à traiter séparément. |
| SEC-12, faible | Hors périmètre de correction demandé | Variantes `.env*` non ajoutées à l'ignore ; aucun de ces fichiers ouvert ou modifié. |

## Correctifs et tests de non-régression

### SEC-01 — Lots MCP

`src/runtime/httpHandler.ts` facture une unité avant l'authentification puis
réserve les unités supplémentaires de tous les `tools/call`, légers compris,
avant de connecter le serveur. Le quota horaire des outils lourds reste
additionnel. Un lot refusé n'exécute aucun appel ArcGIS ; ses réservations
consommées ne sont pas remboursées. Un outil seul consomme toujours une unité.

La borne de 100 messages est appliquée explicitement avant les réservations,
même si les quotas sont désactivés. `src/server.ts` partage un limiteur de
4 outils par requête HTTP ; les attentes sont annulables. Le mode stdio conserve
son comportement. La concurrence interne de chaque outil conserve ses propres
bornes : quatre outils ne signifient pas quatre requêtes ArcGIS maximum.

Les messages publics sont bornés avant leur conservation dans le transport SDK.
Une réserve couvre les erreurs, les identifiants provenant du corps de 256 Kio
et la syntaxe du lot. Au dépassement, les outils en attente et les requêtes
ArcGIS actives sont annulés ; les réponses restantes portent une erreur sobre
`-32000` avec leur identifiant. Le plafond de 8 Mio concerne la réponse envoyée,
pas le pic mémoire nécessaire à la construction d'un résultat individuel.

`tests/securityMcpBatch.test.ts` : 7 cas, dont refus de 100 outils légers avec
quota IP/global à 1 avant tout fetch, facturation exacte de 3 outils, maintien
de l'appel simple, refus à 101 messages, concurrence, annulation et borne UTF-8
de la réponse agrégée. `tests/requestBudget.test.ts` conserve les contrôles de
quota lourd et de délai d'un lot.

### SEC-03 — Inventaire public

`src/inventory/buildLayerInventoryRow.ts` transmet le mode explicite au helper
commun `src/utils/inventorySampleArcgis.ts`. Le mode par défaut du helper est
public, indépendamment de `cfg.defaultMode`. Chaque tentative est limitée aux
champs autorisés ; sans champ utilisable, l'échantillon est indisponible et
aucune requête d'échantillon n'est envoyée. `*` reste réservé à l'interne explicite.

`tests/v0.4.inventorySample.test.ts` : 5 cas, dont 4 cas de sécurité sur l'échec
public, le secours OBJECTID autorisé, l'absence de champ et le défaut interne
de configuration. La fixture de `tests/inventoryConcurrency.test.ts` fournit
désormais les champs publics de ses couches, avec vérification des `outFields` ;
ses deux contrôles de concurrence à six appels restent inchangés.

### SEC-04 — Identifiants travaux

`src/utils/publicId.ts` refuse le fallback public en présence des marqueurs
d'hébergement reconnus par `isHostedRuntime`. Une erreur normalisée bloque la
génération concernée, sans exposer de valeur. Le fallback reste utilisable
hors hébergement. `tests/securityPublicId.test.ts` couvre 20 cas : absence,
vide, fallback explicite, trois marqueurs d'hébergement, transition local vers
hébergé et stabilité exacte d'un identifiant avec salt synthétique configuré.

La qualité d'un salt déjà configuré n'a pas été inspectée. Aucun minimum de
longueur nouveau n'est imposé aux valeurs existantes. HMAC, allongement des
identifiants et rotation sont différés : ils changeraient les identifiants déjà
diffusés. Le commentaire arithmétique erroné sur les collisions a été corrigé :
le format historique comporte 48 bits et ne garantit pas l'unicité.

### SEC-05 — Store mémoire

`src/runtime/rateLimit.ts` purge les compteurs expirés par un seul timer `unref`
et opportunément à l'admission. La Map est plafonnée à 10 000 entrées. À
saturation, une nouvelle clé produit une indisponibilité de quota (HTTP 503)
avec délai de reprise ; les quotas actifs ne sont pas évincés ou réinitialisés.
Les compteurs existants restent incrémentables jusqu'à leur échéance.

`tests/securityMemoryRateLimit.test.ts` : 11 cas sur purge de 1 000 IP
synthétiques sans retour de trafic, purge opportuniste, saturation, échéances
distinctes, délai de reprise, reset et capacités invalides. La purge balaie une
Map bornée ; aucune qualification de charge réelle n'a été effectuée.
La politique du store partagé reste inchangée : rendre Redis obligatoire par
défaut en hébergement est une décision de configuration distincte.

## Décisions laissées à Damien

- **SEC-02 :** choisir un champ de publication validé ou des catégories publiques
  contrôlées avec libellé neutre, puis définir la précision publique du secteur.
  Les titres et adresses libres peuvent toujours republier des valeurs sensibles
  amont ; une détection de noms de clés ne valide pas ces contenus. Aucune
  donnée réelle consultée, aucune fuite de données réelle établie.
- **SEC-06 :** choisir entre Bearer obligatoire en hébergement et option explicite
  d'accès anonyme. Sans ce choix, l'absence de token continue d'autoriser le MCP
  HTTP public ; un token configuré conserve son contrôle existant.
- **SEC-04 :** coordonner toute évolution de format ou rotation avant modification
  des identifiants publiés. Aucun secret opérationnel en clair n'est démontré
  par la revue. Si un secret est identifié ultérieurement : **à RÉVOQUER (Damien)**,
  remplacement par variable d'environnement et révocation séparée ; aucune
  rotation effectuée pendant cette mission.

## Validation

Node `22.12.0`, npm `11.3.0`, Vitest `5.1.2`. Dépendances déjà installées,
aucune installation nécessaire. Tests exécutés en série, un worker à la fois,
`RUN_NETWORK_TESTS=false`, `TEST_LOCAL_REDIS=0`, garde réseau hors ligne actif.
Les E2E et l'intégration Redis réelle sont explicitement exclus.

Les scripts temporaires, rapports JSON et logs sont exclusivement dans
`C:\Users\credo\Code\_pilotage\tmp\annecy-securite-20261209` (`$T` ci-dessous).
Le lancement général configure également `TMP` et `TEMP` vers ce répertoire.

| Commande | Résultat |
| --- | --- |
| `npx vitest run tests/v0.4.inventorySample.test.ts tests/v0.8.arcgisFixtures.test.ts tests/qualityInventory.test.ts --maxWorkers=1 --no-file-parallelism` | 69 réussites, 0 échec, 3 fichiers. |
| `npx vitest run tests/securityMemoryRateLimit.test.ts tests/v1.2.rateLimit.test.ts tests/securityPublicId.test.ts tests/v1.0.publicWorks.test.ts tests/publicWorksRobustness.test.ts --maxWorkers=1 --no-file-parallelism` | 75 réussites, 0 échec, 5 fichiers. |
| `npx vitest run tests/securityMcpBatch.test.ts tests/requestBudget.test.ts --maxWorkers=1 --no-file-parallelism` | 13 réussites, 0 échec, 2 fichiers. |
| `npm run lint` | Code 0, 0 erreur, 0 avertissement. |
| `npm run typecheck` | Code 0, 0 erreur. |
| `npm run typecheck:api` | Échec : 3 erreurs TS2307 préexistantes, imports vers `dist/runtime/httpHandler.js` absent sans compilation. Aucun build lancé. |
| `node "$T\typecheck-api-source.mjs"` | Code 0, 0 diagnostic ; résolution des trois imports vers les sources, sans émission. |
| `node node_modules/typescript/bin/tsc --noEmit -p "$T\tsconfig.tests-securite.json"` | Code 0, 0 erreur sur les nouveaux tests, le test d'échantillon modifié et la fixture de concurrence. |

Le premier passage général comptait 519 réussites, 2 échecs et 5 ignorés.
Les deux échecs venaient de la fixture de concurrence qui déclarait `fields: []`
et dépendait du fallback public `*`. La fixture a été alignée sur l'allowlist ;
le refus réseau quand aucun champ public n'est valide reste testé séparément.

Passage général final :

```powershell
npx vitest run --maxWorkers=1 --no-file-parallelism --exclude 'tests/primaryWorkflows.e2e.test.ts' --exclude 'tests/redisRateLimit.integration.test.ts' --reporter=default --reporter=json --outputFile.json="$T\unit-tests.json"
```

**Code 0 : 521 réussites, 0 échec, 5 ignorés (tests réseau opt-in), 50 fichiers
réussis, durée 15,93 s.** Rapport JSON : `$T\unit-tests.json` ; sortie complète :
`$T\unit-tests.log`. Le résultat initial est conservé dans
`$T\unit-tests-initial.json`.

## État de livraison

Commits de correction créés :

- `6b2bd02` — `fix(securite): limiter les champs de l'inventaire public (SEC-03)`
- `8069a90` — `fix(securite): borner et purger les quotas memoire (SEC-05)`
- `8859e38` — `fix(securite): refuser le salt public en hebergement (SEC-04)`
- `9e45661` — `fix(securite): facturer et borner les lots MCP (SEC-01)`
- `e72a86e` — `fix(securite): aligner la fixture de concurrence sur les champs publics (SEC-03)`

Le présent rapport fait l'objet d'un commit `docs:` distinct.

Aucun fichier `.env*`, workflow CI, fichier de déploiement, migration ou donnée
métier modifié. Aucun Docker, E2E, runner CI, build complet, push, PR, déploiement
ou release lancé. Le STOP LinkedIn #775 et la release Annecy `1778c8cb` restent
hors périmètre. Aucun conflit ni choix de résolution de conflit.

Le verdict autorise seulement le push par le script appelant, sans force.
SEC-02/SEC-06 et les évolutions visibles de SEC-04 sont explicitement différés
conformément à l'instruction de mission ; il ne s'agit pas d'une validation de
sécurité exhaustive ni d'une recette de production.

VERDICT: POUSSER
