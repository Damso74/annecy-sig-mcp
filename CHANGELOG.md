# Changelog — annecy-sig-mcp

## Unreleased — séries V1.1, V1.2, V1.2.1 (hardening citoyen)

> Ces séries sont déployées sur l'instance Vercel `https://mcp.leadalpes.fr`
> mais ne sont pas encore taggées dans `package.json` (toujours `1.0.0`).
> `source.serverVersion` exposé par le serveur reste donc `1.0.0` jusqu'au
> prochain bump explicite.

### V1.3.3 — corrections de l'audit de fiabilité (2026-12-25)

- **Pannes** : une erreur ArcGIS renvoyée en HTTP 200 n'est plus gardée en
  cache ; le service revient dès que le portail répond.
- **Travaux à proximité** : `distance_m` est la distance à la partie la plus
  proche du chantier (0 à l'intérieur), et non plus à son centre. Un chantier
  de rue étendu n'est plus annoncé comme absent.
- **Listes coupées** : `list_public_works` et `search_public_works_nearby`
  avertissent quand la limite est atteinte. `citizen_query` n'affirme plus
  « Aucun chantier » après une recherche incomplète.
- **Dates** : « aujourd'hui » suit l'heure d'Annecy ; une date impossible
  (31 février) est refusée ; une date de fin vide n'est plus une incohérence.
- **Géométrie** : elle n'est plus signalée manquante quand elle n'a pas été
  demandée. Dans `list_current_works` et `list_late_works` (mode internal),
  `stats.withoutGeometry` vaut alors `null` (non évalué).
- **`citizen_query`** : reconnaît « la rue X est-elle fermée ? », « à quelle
  heure ouvre / ferme », « mobilité réduite », les horodateurs, les cimetières
  et la location de salle. La réponse dit clairement quand la période, le lieu,
  l'accessibilité ou le type d'équipement sportif ne sont pas filtrés.
  `items[].properties` contient `pmr` et `accessibilite` quand ils sont connus.
- **Inventaire** : l'échantillon ne demande plus jamais `outFields=*`
  (`SECURITY.md` §3). La valeur `star` reste dans les contrats JSON pour
  compatibilité mais n'est plus produite.

Relecture contradictoire du même jour (`tests/relectureContradictoire.test.ts`) :

- **Équipements à proximité** : `search_nearby` mesure lui aussi la distance à
  la partie la plus proche. Une zone ou une ligne étendue n'est plus annoncée
  comme absente ; `distanceMeters` vaut 0 à l'intérieur d'une surface.
- **Réponses vides** : `citizen_query` dit qu'une réponse vide ne prouve pas
  une absence, annonce le rayon et la couche cherchés, et dit que la recherche
  est incomplète si la limite est atteinte ou
  si un élément reçu n'a pas de position exploitable.
- **Listes coupées** : `search_nearby`, `list_current_works`, `list_late_works`
  et le brief interne avertissent aussi.
- **Dates** : une date avec heure mais sans fuseau garde le jour écrit ; un
  format non ISO (« 02/07/2026 ») est refusé au lieu d'être lu à l'américaine.
- **Pannes** : la réponse `{ "status": "error" }` n'est plus gardée en cache.

Routage des questions d'habitants (120 questions rejouées) :

- **Parkings** : une question sur les parkings interroge les deux couches
  publiques (`mobilite/16` et `mobilite/2`), sauf si elle nomme les parkings
  relais. Une couche en panne rend la réponse « incomplète ».
- **Hors sujet** : nom de voie (« rue des Écoles »), lieu de repère, aire de
  jeux, carte de bus ou location sans vélo ne mènent plus à une autre couche.
- **Refus à tort** : fautes de frappe proches du vocabulaire des couches, mots
  familiers, vergers, salles des fêtes et « barré » sont reconnus. « celui »
  n'est plus pris pour un « élu ».
- **Refus conservés** : élus, agents, données internes, documents officiels ;
  élections et convoyeurs de fonds sont maintenant refusés explicitement.
- **Critères non filtrés** : saison, mois, gratuité et disponibilité signalés,
  ainsi que le niveau des établissements scolaires et le type de lieu culturel.
- **Bibliothèques et médiathèques** : mènent aux équipements culturels.

### V1.3.2 — tests sans réseau, santé publique réduite (2026-12-10)

- **Tests** : les 5 tests « réseau optionnel » (`RUN_NETWORK_TESTS`) des
  rapports et de l'inventaire rejouent désormais des réponses ArcGIS
  enregistrées, avec des champs sensibles fictifs injectés
  (`tests/helpers/offlineReports.ts`) ; ils tournent à chaque CI.
- **Garde réseau** : `tests/setup/noNetwork.ts` bloque tout `fetch` hors
  machine locale pendant les tests, avec un message explicite.
- **`/api/health`** : `bearerRequired` retiré de la réponse publique (aucun
  consommateur, renseignait un tiers sur l'activation de l'auth). L'information
  reste dans `/api/health/internal` (`config.bearerRequired`).

### V1.3.1 — diagnostic du jeton admin, guide agents (2026-12-10)

- **`/api/health/internal`** : la cause d'un refus est journalisée
  (`health.internal.denied`, `reason` : `admin-token-missing`,
  `admin-token-reuses-public`, `missing`, `invalid`, `empty`, `wrong-scheme`).
  Le `401` renvoyé au client reste identique, aucune valeur de jeton n'est
  journalisée. Distingue un `MCP_ADMIN_TOKEN` absent d'un appel sans jeton.
- **Documentation** : `docs/CITIZEN_QUERY_AGENTS.md` (contrat de
  `citizen_query`, conduite par statut, interdits, cas de recette) ;
  instructions Copilot Studio complétées (statut `error`, « Liste
  partielle », pas de géocodage côté serveur).

### V1.3 — audit de fiabilisation (2026-12-10)

- **Lots JSON-RPC plafonnés** : au plus 5 appels `tools/call` par requête HTTP
  (`400`, code `-32600` au-delà). Le SDK acceptait 100 messages par lot, soit
  100 appels d'outils pour un seul jeton de quota IP.
- **Quota mémoire borné** : `InMemoryRateLimitStore` purge les fenêtres
  expirées puis évince en LRU au-delà de 10 000 compteurs (le compteur global
  actif n'est jamais évincé en premier).
- **`citizen_query`** : lat/lon validés et rayon plafonné par
  `MAX_SEARCH_RADIUS_METERS` (comme `search_nearby`), `limit` borné à 50,
  question tronquée à 500 caractères, seuil de pertinence minimal (un seul mot
  commun ne suffit plus), mention « liste partielle » quand le plafond est
  atteint, avertissement explicite pour les horaires / tarifs / disponibilités.
- **Routeur d'intention** : mots outils français ignorés (« les », « qui »,
  « annecy »…), motifs métier testés sur le texte sans accents (« électrique »),
  motif véhicule électrique resserré (« événement », « je veux » ne matchent plus),
  « garer mon vélo » ne remonte plus les parkings voiture/moto (stationnement
  vélos en tête, vélonecy pour « louer un vélo »).
- **`search_nearby`** : repli sans filtre spatial seulement si ArcGIS refuse
  explicitement la requête ; timeout, panne réseau ou 5xx sont propagés (pas
  de seconde requête large vers un portail déjà en difficulté).
- **En-têtes** : `cache-control: no-store` sur toutes les réponses `/api/mcp` ;
  `x-frame-options: DENY` et `frame-ancestors 'none'` sur `/api/*` (vercel.json).
- **Tests** : `tests/v1.3.auditFiabilisation.test.ts` (29 tests, réponses
  ArcGIS enregistrées, client mock strict, aucun appel réseau).

### V1.2.1 — patch routing `citizen_query` (2026-05-05)

- **Bug fix `citizen_query` — intentions travaux** : les requêtes du type
  *« travaux près de Bonlieu »*, *« chantier dans ma rue »*, *« voirie /
  perturbation / circulation perturbée / rue barrée »* étaient parfois
  routées vers la couche générique `equipements/0` (Administration). Désormais
  routage déterministe vers `search_public_works_nearby` si lat/lon fournis,
  sinon `list_public_works`. `isWorksIntent` exporté pour réutilisation.
- **Bug fix `citizen_query` — données nominatives / RGPD** : les questions
  type *« coordonnées personnelles d'un agent »*, *« téléphone / email d'un
  employé municipal »*, *« attestation / décision administrative »* étaient
  routées vers une couche SIG arbitraire (ex. `equipements/4` Cimetière) et
  retournaient des items absurdes. Nouveau garde `isOutOfScopeIntent` placé
  **avant** tout routing : retour immédiat `status: "out_of_scope"`, message
  citoyen sobre renvoyant vers les canaux officiels de la Ville d'Annecy,
  zéro item SIG, jamais de mention `serviceKey`/`layerId`.
- **Sémantique `handleWorksIntent`** : retourne désormais `status: "answered"`
  même quand zéro travaux trouvés — l'intention reste dans le périmètre
  même si le résultat est vide (cohérence UX citoyenne).
- **Tests** : `tests/v1.2.citizenQuery.test.ts` étendu (216 tests passed,
  5 skipped) — couverture des 6 prompts citoyens de référence et des cas
  RGPD adverses.
- **Scripts QA** : `scripts/replay-citizen-prompts.ts` (local) et
  `scripts/replay-citizen-prompts-remote.ts` (production) pour rejouer la
  batterie des 6 prompts en un appel.
- **Aucun changement** d'auth, de rate-limit, des routes Vercel ou du
  contrat `MCP_PUBLIC_READ_TOKEN`. Patch minimal sur `src/tools/citizenQuery.ts`.

### V1.2 — outil `citizen_query` (2026-05-05)

- **Nouvel outil public `citizen_query`** : haut-niveau, prend une question
  en français en entrée, choisit la couche pertinente et appelle l'outil
  sous-jacent (`search_nearby`, `list_public_works`,
  `search_public_works_nearby`…). Aucune invention, mode public uniquement,
  ne demande **jamais** `serviceKey`/`layerId` à l'utilisateur final.
  Recommandé pour Copilot Studio, Claude Desktop et Cursor en usage citoyen.
- **Total surface publique passée à 17 outils** (16 historiques +
  `citizen_query`). Surface internal stdio inchangée : 17 publics + 3
  internal-only = **20 outils** en `DEFAULT_MODE=internal`.
- **Documentation** : `examples/copilot-studio-instructions.md` recommande
  désormais `citizen_query` comme outil principal pour les agents Copilot.

### V1.1 — hardening transport HTTP public (2026-05-05)

- **Auth Bearer obligatoire** sur `/api/mcp` via `MCP_PUBLIC_READ_TOKEN`
  (lecture publique) et `MCP_ADMIN_TOKEN` (admin/health internal).
  Refus typé `401`/`403` en JSON minimal, sans fuite de structure interne.
- **Refus `mode=internal`** côté HTTP : tout appel JSON-RPC déclarant
  `mode: "internal"` ou ciblant un outil internal-only (`list_current_works`,
  `list_late_works`, `generate_internal_dashboard_brief`) est refusé avec
  un message clair renvoyant vers le profil B (stdio local DSI). Garantit
  qu'**aucune couche internal-only** ne peut fuiter par le transport HTTP.
- **Rate-limit** : variables d'environnement `MCP_RATE_LIMIT_*` (fenêtre,
  capacité, mode `local|disabled`) ; rejet `429` propre.
- **CORS** strictement allowlisté (origines configurables), pas de wildcard
  en production.
- **Endpoint `/api/health` minimal et public** : ne retourne que
  `status`, `version`, `uptimeSec`, jamais d'info sensible.
  `/api/health?mode=internal` protégé par `MCP_ADMIN_TOKEN`, expose la liste
  des outils, le mode actif et les compteurs de couches.
- **Anti-leak global** : test de non-régression vérifiant que les en-têtes,
  les corps de réponse et les messages d'erreur ne contiennent jamais
  `bearer`, `token`, `password`, `secret`, `created_user`, `last_edited_*`,
  `url_pj` etc., même en cas d'erreur ArcGIS.
- **Tracing** : ID de requête + ligne NDJSON sur stderr pour chaque appel
  HTTP, sans écrire la moindre donnée sensible.
- **Salt opaque** `PUBLIC_WORK_ID_SALT` pour les IDs travaux exposés en
  public (rotation possible sans casser le contrat schemaVersion).

## 1.0.0 (2026-05-05)

Première **release stable**. Promotion depuis `1.0.0-rc.1` après validation
terrain Cursor (mode public distant + mode internal local DSI), rebuild propre
du registre ArcGIS et hardening final.

- **Fix `internalExtraFields` du registre généré** :
  `scripts/sync-registry-from-arcgis.ts` exposait précédemment uniquement les
  champs ArcGIS qui figuraient déjà dans la liste générique du service. Cela
  laissait passer beaucoup de champs métier réels (`site`, `nb_borne`,
  `chademo` sur `mobilite/9` BRVE ; champs additionnels sport, équipements,
  etc.). Désormais **tous** les champs ArcGIS non sensibles non-public sont
  classés en `internalExtraFields`. Le filtre `SENSITIVE_LC` reste l'unique
  garde-fou. Régénération complète : 28 couches couvertes, exemples notables
  `mobilite/9` 0 → 5 internal extras, `equipements/9` (sport) 0 → 9 internal
  extras.
- **Test offline `v1.1.registryDrift`** assoupli en cohérence : la fixture
  statique ne pouvant suivre l'évolution live ArcGIS, on ne valide plus que
  `publicFields ⊆ fixture` ; la cohérence registre ↔ ArcGIS LIVE reste
  certifiée par le cron quotidien `npm run check:registry`.
- **Bug fix `DEFAULT_MODE` stdio local** (commit `a433691`) : `createMcpServer`
  ne propageait pas `cfg.defaultMode`, ce qui forçait silencieusement
  `mode: "public"` même quand `.cursor/mcp.json` déclarait
  `DEFAULT_MODE=internal`. Désormais propagé explicitement.
- **Page d'accueil publique refaite** (`public/index.html`) : design moderne
  responsive light/dark, badges live (version + uptime via `/api/health`),
  bouton copier-coller pour la config Cursor, sections démarrer / outils /
  couches / sécurité.
- **Documentation onboarding DSI** : nouveau `docs/README-DSI-Annecy.md`
  (1 page, 15 minutes, profils remote public et stdio internal local,
  dépannage opérationnel).
- **Aucun changement de contrat** : `schemaVersion` de tous les `generate_*`
  inchangé (`*.v1`). Aucune modification de la logique public/internal,
  lecture seule, allowlist, sanitation.

## 1.0.0-rc.1 (2026-04-30)

Release candidate — pas de nouvelle fonctionnalité métier, le MCP est prêt à
tagger.

- **Documentation orientée usage** : `README.md` réécrit (présentation,
installation, configuration Cursor, 5 commandes utiles, 6 prompts de recette,
sécurité en 8 points). Les sections détaillées sont déplacées dans
`docs/TECHNICAL_CONTRACTS.md`, `docs/SECURITY.md`, `docs/RECETTE_TERRAIN.md`
et `docs/RELEASE_CHECKLIST.md`.
- **Smoke test MCP** : `scripts/smoke-mcp.ts` (`npm run smoke:mcp`) démarre
`dist/index.js` en stdio, vérifie que les 9 outils requis sont présents
(`list_services`, `describe_layer`, `query_layer`, `inventory_all_layers`,
  - les 5 `generate_*`) et qu’**aucune ligne** ne fuit sur stdout en dehors
  des trames JSON-RPC. Branché en CI.
- **Examples copier-coller** :
  - `examples/cursor-mcp-config.json` (Windows + macOS/Linux, avec
  `CONTRACT_POLICY=warn` et `DEFAULT_MODE=public`),
  - `examples/prompts.md` (catalogue ré-organisé public / internal / chatbot
  / open data / qualité),
  - `examples/terrain-recette-results.template.md` (à remplir pendant la
  recette terrain, OK/KO + temps de réponse + champs sensibles).
- **CI** : `.github/workflows/ci.yml` intègre `npm run smoke:mcp` après
`schemas:check` ; le workflow manuel `network-tests.yml` reste optionnel.
- **Versionnage** : `package.json` passe en `1.0.0-rc.1` ; `SERVER_VERSION`
est lu depuis `package.json` via `runtime/version.ts`, donc tout
`source.serverVersion` exposé porte la nouvelle valeur sans intervention.
- **Aucune nouvelle feature métier** ; aucune régression contractuelle ;
aucune modification de la logique public/internal, lecture seule, allowlist
ou sanitation.

## 0.9.0 (2026-04-30)

Release hardening : pas de nouvelle fonctionnalité métier, mais le MCP devient
**présentable** (CI, schémas propres, contrats complets, recette terrain).

- **Contrats complets** : ajout des schémas Zod `InventoryReportSchema` et
`InternalDashboardBriefSchema` ; `validateContract` est désormais branché sur
**tous** les rapports `generate_*` (inventory, open data, chatbot, action plan,
internal dashboard).
- **JSON Schemas nettoyés** : `exportJsonSchemas` passe les briques communes
(`ServiceKey`, `LayerId`, `ServerVersion`, `RuntimeMs`, `ReportFormat`,
`VisibilityMode`, `SampleStatus`, `GeometryStatus`, `RiskLevel`, `UsageStatus`,
`SamplingMode`, `SampleFallbackUsed`, `InventoryTarget`, `InventoryDiagnostic`,
`InventoryDiagnosticsCounts`, `InventoryExecutionMeta`, `InventorySourceV1`)
comme `definitions` partagées, ce qui supprime les `$ref` croisés bizarres
(ex. `serverVersion` qui pointait vers `serviceKey` parce que les deux
utilisaient `z.string().min(1)`). Les `description` Zod remontent dans les
JSON Schemas générés.
- **Affinement des schémas Zod** : `SemanticValidationSchema`, `SemanticCoverageSchema`,
`FieldValidationSchema` figent les structures qui étaient encore en `unknown`.
Les blocs restés permissifs (sample features Esri brutes, stats agrégées de
`list_*_works`) portent un commentaire qui justifie le choix.
- `**CONTRACT_POLICY=strict|warn|silent`** : politique de validation configurable.
Par défaut, strict en test/dev, warn en prod MCP. `STRICT_CONTRACTS=true|false`
reste accepté (compat V0.8). Aucun message ne fuit jamais sur stdout.
- `**npm run schemas:check`** : vérifie que les fichiers `schemas/*.schema.json`
versionnés sont exactement ceux régénérés depuis les schémas Zod actuels.
Sortie 1 + message exploitable sinon, sans dépendance à git.
- **GitHub Actions CI** : `.github/workflows/ci.yml` (build + tests offline +
schemas + schemas:check, `CONTRACT_POLICY=strict`). Workflow optionnel
`network-tests.yml` pour `RUN_NETWORK_TESTS=true`.
- **Sanitation exports renforcée** : suite dédiée `tests/v0.9.sanitation.test.ts`
qui vérifie qu’aucun marqueur sensible (`created_user`, `created_date`,
`last_edited_user`, `last_edited_date`, `token`, `password`, `secret`,
`url_piece_jointe`, `url_pj`, `attachment`, `bearer`) ne fuit ni en JSON ni
en Markdown sur les **cinq** rapports — y compris le brief dashboard interne
testé avec une fixture travaux qui injecte ces champs.
- **Recette terrain V0.9** dans `README.md` : 6 prompts Cursor avec la check-list
de ce qu’il faut vérifier (contrat de sortie, sanitation, mode public/internal).
- **Version** : `package.json` et le serveur MCP passent en `0.9.0` (le serveur
utilise désormais `SERVER_VERSION` issu de `runtime/version.ts`).

## 0.8.0 (2026-04-30)

Industrialisation : aucun nouveau rapport métier, mais le serveur passe d’un projet
qui « marche » à un projet **testable hors réseau, contractuel et maintenable**.

- **Client ArcGIS injectable / mockable** : nouvelle abstraction `ArcgisHttpClient`
(`src/arcgis/httpClient.ts`) consommée par `client.ts` ; `setArcgisHttpClient`
permet d’injecter un mock en test sans toucher aux garde-fous (GET only,
allowlist `ANNECY_SIG_BASE_URL`, timeout, cache GET interne).
- **Fixtures ArcGIS offline** : `tests/fixtures/arcgis/` (métadonnées, GeoJSON,
Esri JSON, `error-failed-query`, `empty-sample`, `exceededTransferLimit`,
fixture avec champs sensibles) + helper `tests/helpers/mockArcgisClient.ts`
(`installMockArcgisClient`, `defaultRegistryMatchers`, matchers ciblés).
- **Tests d’intégration offline** : `tests/v0.8.arcgisFixtures.test.ts`
(parsing, fallbacks, inventaire, rapports, sanitation), `tests/v0.8.contracts.test.ts`
(validation Zod + non-régression schemaVersion), `tests/v0.8.usageProfiles.test.ts`
(registre déclaratif). Pas un seul appel réseau réel sous `npx vitest run`.
- `**usageProfiles` déclaratifs** : `LayerRegistryEntry.usageProfiles?` avec
trois sous-profils (`chatbot`, `openData`, `dashboard`). `CHATBOT_CITIZEN_LAYERS`
est désormais **dérivé** du registre via `usageProfiles.chatbot.citizenRelevant`.
`assessOpenDataCandidate` lit `requiresLegalReview` / `blockingReasons` /
`publicationReadinessHint` : une couche flaguée juridique ne peut jamais être
classée VERT automatiquement.
- **Contrats Zod (V0.8)** : `src/contracts/` regroupe les schémas
`InventoryRunResultSchema`, `InventoryLayerRowSchema`, `OpenDataBriefSchema`,
`ChatbotReadinessReportSchema`, `LayerActionPlanSchema`. `validateContract`
(avec `ContractViolationError`) est branché sur les structured outputs
principaux : strict en test/dev (`STRICT_CONTRACTS=true`), warning sur
stderr en prod MCP — jamais de log sur stdout.
- **JSON Schema exportable** : `npm run schemas` génère `schemas/*.schema.json`
via `zod-to-json-schema` (draft-07) pour `inventory-run-result`,
`inventory-layer-row`, `open-data-brief`, `chatbot-readiness`,
`layer-action-plan`.
- **Conservé / non régressé** : aucune clé `v04` / `v05` / `v06` dans les payloads,
schemaVersion `inventory.v1` / `report.v1` / `open_data.v1` / `chatbot_readiness.v1` /
`layer_action_plan.v1` figés via `runtime/version.ts`. Sanitation,
allowlist, lecture seule, `RUN_NETWORK_TESTS=true` : inchangés.

## 0.7.0 (2026-04-30)

- **Schéma stable** : inventaire et rapports utilisent un bloc `source` avec `schemaVersion` (contrat JSON, ex. `inventory.v1`) et `serverVersion` (version npm) — suppression des clés transitoires `v04` / `v05` / `v06`.
- **Diagnostics** : `layers[].diagnostics[]` typés (`code`, `severity`, `message`) en complément des `warnings` ; agrégats `source.diagnostics` (échecs / vides / géométrie inconnue).
- **Ciblage** : option `targets` (`{ serviceKey, layerId? }`) sur inventaire, recommandation open data, rapports associés et chatbot ; **interdit** de combiner `serviceKeys` et `targets`.
- **Échantillonnage** : exposition explicite de `requestedSampleLimit`, `effectiveSampleLimit` (1 en `fast=true`) et méta dans `source.execution`.
- **Refactor** : code inventaire sous `src/inventory/` ; `lowerPropertyKeys` dans `src/utils/properties.ts` ; `getSemanticEssentialKeys` et périmètre chatbot (`CHATBOT_CITIZEN_LAYERS`, `chatbotReportFamily`) dans `registry.ts`.
- **Tests** : `tests/v0.7.test.ts` (hors ligne + 1 test réseau optionnel).

## 0.6.0 (2026-04-30)

- **Sécurité** : `describe_layer` ne renvoie plus de métadonnées ArcGIS brutes par défaut ; option `includeRawMetadata` (toujours sanitisée) ; utilitaire `sanitizeArcgisMetadata`.
- **Performance** : inventaire et rapports associés avec `mapWithConcurrency` (option `concurrency` 1–6, défaut 3) ; cache métadonnées par run (`metadataCache.ts`) ; filtre `serviceKeys` ; mode `fast` avec `samplingMode` / `samplingReliabilityNote`.
- **Scores** : `technicalScore` et `dataQualityScore` sur chaque ligne d’inventaire ; `score` historique conservé.
- **search_nearby** : fallback requête large + Haversine si le filtre spatial échoue ; `MAX_SEARCH_RADIUS_METERS` dans la config.
- **Exports** : `exportMeta` (JSON) ou front-matter YAML (Markdown) ; noms de fichiers horodatés stables.
- **Tests** : suite offline par défaut ; tests portail derrière `RUN_NETWORK_TESTS=true` ; nouveaux tests V0.6 (`v0.6.test.ts`).

## 0.5.0 et antérieur

Voir historique Git / README pour V0.1–V0.5 (semanticMappings, usageStatus, rapports, etc.).