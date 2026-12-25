# annecy-sig-mcp

> **Prototype MCP open source pour interroger les données SIG publiques d'Annecy en langage naturel.**

> ⚠️ **Service expérimental.** Données publiques **indicatives, non opposables**.
> Pour toute démarche officielle, se référer aux canaux de la Ville d'Annecy.

Serveur **MCP** (Model Context Protocol) en TypeScript, **lecture seule**, qui
expose les couches ArcGIS REST du portail SIG de la Ville d'Annecy
(`portailsig.annecy.fr`) à un assistant IA — Cursor, Claude Desktop, Continue,
n8n, ChatGPT MCP, agent custom…

- **28 couches** allowlistées : équipements (11), mobilité (16), travaux (1 vue citoyenne)
- **17 outils MCP publics** + 3 outils internal réservés DSI (V1.2 : ajout de `citizen_query`)
- **Allowlist stricte** d'hôtes et de couches, sanitation systématique des champs sensibles
- **Lecture seule absolue** : pas une seule route POST/PUT/DELETE vers ArcGIS dans ce code
- **Endpoint de démonstration** sur <https://mcp.leadalpes.fr> (HTTPS, Bearer, public-only, rate-limité)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)]()
[![MCP](https://img.shields.io/badge/MCP-Streamable_HTTP-0b5fff)](https://modelcontextprotocol.io/)

---

## Vous voulez juste **utiliser** le MCP ?

C'est par ici, pas besoin de cloner le dépôt :

| Profil | Où aller |
| --- | --- |
| **Citoyen, développeur, autre collectivité** qui veut interroger le SIG depuis son IA | [**mcp.leadalpes.fr**](https://mcp.leadalpes.fr/) — landing publique avec démarrage en 3 étapes |
| **DSI / agent Ville d'Annecy** qui veut le mode internal local | [**docs/README-DSI-Annecy.md**](docs/README-DSI-Annecy.md) — onboarding 15 min |
| **Développeurs** qui veulent comprendre le code, contribuer ou héberger une instance | Suite de ce README |

---

## 1. Architecture en 60 secondes

```
┌──────────────────┐     MCP HTTP/stdio     ┌────────────────────┐     HTTPS     ┌─────────────────────┐
│  Client MCP      │ ─────────────────────▶ │  annecy-sig-mcp    │ ───────────▶  │  portailsig.annecy   │
│  (Cursor, etc.)  │ ◀───────────────────── │  (ce serveur)      │ ◀───────────  │  ArcGIS REST         │
└──────────────────┘    JSON structuré      └────────────────────┘   f=pjson     └─────────────────────┘
                                                    │
                                                    ▼
                                            ┌────────────────────┐
                                            │  Allowlist + Zod   │
                                            │  + sanitation      │
                                            └────────────────────┘
```

- **Transport HTTP** (`api/`, `src/runtime/`) — routes publiques, diagnostic admin, CORS et quotas.
- **Transport stdio** (`src/index.ts`) : usage local DSI avec mode `internal` activable.
- **Outils MCP** (`src/server.ts`, `src/tools/`) — schémas d’entrée et fonctions métier. `src/tools/catalog.ts` porte leur visibilité, leur coût et leur traçage.
- **Catalogue** (`src/registry.ts`, `src/registry.fields.generated.ts`) — couches, visibilité et champs autorisés.
- **Accès ArcGIS** (`src/arcgis/`) — URLs, requêtes GET, cache et normalisation des réponses.
- **Inventaires et contrats** (`src/inventory/`, `src/contracts/`, `schemas/`) — échantillonnage, diagnostics et schémas JSON.

Le registre (`src/registry.ts`) est **autoritaire** sur ce qui est exposé. Il
est tenu à jour par le script `scripts/sync-registry-from-arcgis.ts`
(synchronisation des champs depuis `f=pjson` ArcGIS) et vérifié quotidiennement
en CI (cron `check:registry`).

## 2. Installation locale

```bash
git clone https://github.com/Damso74/annecy-sig-mcp.git
cd annecy-sig-mcp
npm ci
npm run build
npm test
```

Utilisez **Node.js 24 LTS** pour le lancement et les tests. `npm start`
démarre le serveur en stdio et attend des messages MCP sur l’entrée standard.
Pour un client MCP, configurez `node` avec le chemin absolu de `dist/index.js`.

## 3. Configuration MCP (stdio local)

Voir le modèle prêt à coller : [`examples/cursor-mcp-config.json`](examples/cursor-mcp-config.json) (Windows + macOS/Linux).

Le mode par défaut est `public`. Pour personnaliser les réglages, configurez
les variables dans le client MCP. En terminal, `node --env-file .env dist/index.js`
charge explicitement un fichier `.env` local.

```env
ANNECY_SIG_BASE_URL=https://portailsig.annecy.fr/server/rest/services
DEFAULT_MODE=public         # ou "internal" pour DSI
CONTRACT_POLICY=warn        # "strict" en CI/dev, "silent" pour les benchs
```

> **Attention.** Le serveur communique en **stdio**. **Ne pas brancher d'autre logger sur stdout** :
> le transport MCP s'en sert pour le protocole. Tous les logs vont sur **stderr**
> au format NDJSON.

## 4. Commandes utiles

```bash
npm run build           # tsc → dist/
npm run start           # lance dist/index.js (stdio MCP)
npm test                # vitest (offline, fixtures sous tests/fixtures/arcgis/)
npm run smoke:mcp       # smoke stdio : démarre dist/index.js, vérifie tools + stdout silencieux
npm run smoke:http      # smoke HTTP local : auth, refus internal, périmètre 17 outils
npm run sync:registry   # régénère registry.fields.generated.ts depuis ArcGIS LIVE
npm run check:registry  # vérifie le drift registre ↔ ArcGIS LIVE (CI cron quotidien)
npm run schemas         # régénère schemas/*.schema.json
npm run schemas:check   # vérifie que les schemas versionnés sont à jour
```

Sur Windows (PowerShell) : `$env:RUN_NETWORK_TESTS="true"; npm test` pour
activer les tests réseau (désactivés par défaut).

## 5. Sécurité — les 8 garde-fous

1. **Lecture seule** : aucun `POST` / `applyEdits` / token éditeur dans ce dépôt.
2. **Allowlist d'hôte** : seules les URLs sous `ANNECY_SIG_BASE_URL` sont acceptées.
3. **Allowlist de couches** : tout service ou couche absent de `src/registry.ts` est refusé.
4. **Sanitation des sorties** : `created_user`, `last_edited_*`, `url_pj`, `url_piece_jointe`, `attachment`, `token`, `password`, `secret`, `bearer`, `GLOBALID` filtrés.
5. **Mode `public` strict** : couches `internal` invisibles, `generate_internal_dashboard_brief` refuse tout autre mode.
6. **`WHERE` sécurisé** : longueur max 500, motifs SQL dangereux refusés (`assertSafeWhere`).
7. **Limites configurables** : `MAX_RESULT_LIMIT=1000`, `MAX_SEARCH_RADIUS_METERS=5000`, `ARCGIS_TIMEOUT_MS=10000`.
8. **Stdio MCP propre** : aucun message ne fuit sur stdout depuis le code (validé par `scripts/smoke-mcp.ts`).

Détail complet, modèle de menace et procédure de divulgation responsable :
[`SECURITY.md`](SECURITY.md).

### Limites d’exploitation

- Le cache ArcGIS expire automatiquement. Par processus, il conserve jusqu’à
  128 réponses et 16 Mio de JSON, avec éviction des réponses les moins utilisées récemment.
  Voir [`httpClient.ts`](src/arcgis/httpClient.ts).
- Un quota actif en hébergement dépend de la disponibilité de Redis partagé.
  Un backend indisponible renvoie `503`. Voir [`rateLimit.ts`](src/runtime/rateLimit.ts).

## 6. Documentation

| Document | Contenu |
| --- | --- |
| [`docs/README-DSI-Annecy.md`](docs/README-DSI-Annecy.md) | Onboarding 1 page DSI Annecy (15 min, profils remote/local) |
| [`SECURITY.md`](SECURITY.md) | Modèle de menace, allowlist, sanitation, rotation des secrets, divulgation |
| [`docs/TECHNICAL_CONTRACTS.md`](docs/TECHNICAL_CONTRACTS.md) | Contrats Zod, `schemaVersion`, `usageProfiles`, architecture |
| [`docs/PUBLIC_REMOTE_USAGE.md`](docs/PUBLIC_REMOTE_USAGE.md) | Mode d'emploi détaillé du serveur HTTP distant public |
| [`docs/DATA_CATALOG_PUBLIC_REMOTE.md`](docs/DATA_CATALOG_PUBLIC_REMOTE.md) | Catalogue détaillé : services, couches, champs publics |
| [`docs/RECETTE_TERRAIN.md`](docs/RECETTE_TERRAIN.md) | Six prompts détaillés + check-lists pour valider une release |
| [`docs/RELEASE_CHECKLIST.md`](docs/RELEASE_CHECKLIST.md) | Pré-vol, build/tests, smoke, recette, tag Git |
| [`examples/cursor-mcp-config.json`](examples/cursor-mcp-config.json) | Config Cursor stdio prête à coller (Windows + macOS/Linux) |
| [`examples/cursor-mcp-remote-config.json`](examples/cursor-mcp-remote-config.json) | Config Cursor remote HTTPS prête à coller |
| [`docs/CITIZEN_QUERY_AGENTS.md`](docs/CITIZEN_QUERY_AGENTS.md) | `citizen_query` pour les agents : contrat, conduite par statut, interdits, cas de recette |
| [`examples/copilot-studio-instructions.md`](examples/copilot-studio-instructions.md) | Instructions Copilot Studio |
| [`examples/prompts.md`](examples/prompts.md) | Catalogue de prompts (public, internal, chatbot, open data, qualité) |
| [`CHANGELOG.md`](CHANGELOG.md) | Historique des versions |

## 7. Outils MCP exposés (résumé)

**Public (17, exposés HTTP + stdio)** :
`list_services`, `list_layers`, `describe_layer`, `recommend_layers_for_intent`,
`citizen_query`,
`query_layer`, `search_nearby`, `count_layer`, `detect_data_quality_issues`,
`list_public_works`, `search_public_works_nearby`,
`inventory_all_layers`, `recommend_open_data_candidates`,
`generate_inventory_report`, `generate_open_data_brief`,
`generate_chatbot_readiness_report`, `generate_layer_action_plan`.

**Internal (3, stdio uniquement)** :
`list_current_works`, `list_late_works`, `generate_internal_dashboard_brief`.

Détails des structured outputs : [`docs/TECHNICAL_CONTRACTS.md`](docs/TECHNICAL_CONTRACTS.md).

### `citizen_query` (V1.2)

Outil haut-niveau pour les assistants citoyens (Copilot Studio, Claude, etc.).
Reçoit une question en français libre, choisit la couche pertinente et
exécute l'outil sous-jacent (`search_nearby`, `list_public_works`, etc.).

- Toujours en **mode public**.
- **Jamais d'invention** d'horaires, disponibilités ou règles opposables.
- Si la localisation manque, l'outil renvoie `status: "needs_location"` et
  demande **un lieu** (pas un `serviceKey` / `layerId`).
- Retourne toujours un disclaimer : *« Données indicatives issues du SIG
  public d'Annecy, à vérifier via les canaux officiels pour une démarche
  administrative. »*

#### Mode d'emploi

**Entrées**

| Paramètre | Obligatoire | Rôle |
| --- | --- | --- |
| `query` | oui | Question de l'usager, en français libre (2 caractères minimum). |
| `lat`, `lon` | non | Point WGS84 de référence. Les deux sont nécessaires ; l'un sans l'autre est ignoré. |
| `radiusMeters` | non | Rayon de recherche autour du point (défaut 1000 m, plafonné par `MAX_SEARCH_RADIUS_METERS`). |
| `limit` | non | Par défaut, 10 résultats autour d'un point et 25 sinon, travaux compris. Le plafond est de 50 ou de `MAX_RESULT_LIMIT` si celui-ci est inférieur. La réponse indique « Liste partielle » dès que la limite appliquée est atteinte. |

Il n'y a **pas de paramètre `mode`** : l'outil force le mode public, même sur
un serveur stdio configuré en `internal`. Les champs internes d'une couche ne
sont ni demandés à ArcGIS ni restitués.

**Exemple d'appel**

```json
{
  "name": "citizen_query",
  "arguments": { "query": "toilettes publiques près d'ici", "lat": 45.8992, "lon": 6.1289 }
}
```

**Réponse** : un objet JSON avec `status`, `citizenAnswer` (texte prêt à
relayer), `items` (libellé, adresse, distance, géométrie, accessibilité si
connue), `limitations`,
`recommendedTool` / `recommendedArguments` (traçabilité) et
`source.mode = "public"`.

| `status` | Situation | Ce que l'assistant doit faire |
| --- | --- | --- |
| `answered` | Une couche publique a été interrogée. `items` peut être vide (« Aucun résultat à proximité », « Aucun élément trouvé »). | Relayer `citizenAnswer` et les éléments tels quels, avec le disclaimer. Ne rien compléter. |
| `needs_location` | La question vise un lieu proche mais aucun point exploitable n'a été fourni. | Demander à l'usager une adresse, un quartier ou sa position, la convertir en `lat` / `lon` côté application, puis rappeler l'outil. |
| `out_of_scope` | Question hors des couches publiques (météo, démarches, déchetterie…), trop vague pour désigner une couche avec assurance, ou demande de données personnelles, RH ou de documents opposables. | Orienter vers les canaux officiels de la Ville d'Annecy. Ne pas chercher de réponse ailleurs dans le SIG. |
| `error` | Couche introuvable, requête refusée ou portail SIG indisponible. | Dire que le service est momentanément indisponible et proposer de réessayer. Ne jamais donner de résultat de mémoire. |

**Ce que l'outil ne fait pas**

- **Pas de géocodage** : une adresse écrite dans la question (« près du 12 rue
  X ») n'est pas convertie en coordonnées. L'outil répond `needs_location` ;
  la conversion adresse → `lat` / `lon` revient à l'application appelante.
- **Une seule couche par question** : pour une question ambiguë (« toilettes
  ou parking ? »), la couche la mieux classée est interrogée et nommée dans
  `citizenAnswer`. Pour un autre besoin, reformuler la question.
- **Pas d'horaires, de disponibilité ou de règle opposable** : même si la
  couche contient un champ horaire, la réponse ne l'affirme pas. La note
  correspondante figure dans `limitations`. Si la question porte sur des
  horaires, des tarifs ou une disponibilité, `citizenAnswer` le rappelle
  explicitement.
- **Travaux** : seule la vue citoyenne filtrée est utilisée
  (`list_public_works`, `search_public_works_nearby`), jamais la couche brute.
  Seuls les chantiers en cours sont cherchés : pour une autre période (prévus,
  en retard), `citizenAnswer` le dit.
  Sans point de référence, la réponse liste les travaux actifs en général et
  ne les attribue pas à la rue citée.
- **Hors Annecy** : autour d'un point éloigné, aucun équipement d'Annecy n'est
  présenté comme proche ; la réponse est « Aucun résultat à proximité ».

Ces comportements sont couverts par des tests hors réseau
(`tests/v1.2.citizenQuery.test.ts`, `tests/v1.3.citizenQueryRobustesse.test.ts`),
qui rejouent des réponses ArcGIS enregistrées dans `tests/fixtures/arcgis/`.

## 8. Déploiement Vercel (transport HTTP public)

Le repo est prêt pour Vercel sans configuration supplémentaire.

```bash
vercel link
vercel --prod
```

Variables d'environnement à configurer dans **Project → Settings → Environment Variables** :

| Variable | Valeur recommandée | Remarque |
| --- | --- | --- |
| `ANNECY_SIG_BASE_URL` | `https://portailsig.annecy.fr/server/rest/services` | Allowlist d'hôte |
| `CONTRACT_POLICY` | `warn` | `strict` casserait les rapports en prod |
| `MCP_PUBLIC_READ_TOKEN` | `openssl rand -hex 32` | Sans valeur → auth désactivée |
| `MCP_ADMIN_TOKEN` | Valeur dédiée | Requis pour accéder à `/api/health/internal`, distinct de l’accès de lecture publique. |
| `PUBLIC_WORK_ID_SALT` | `openssl rand -hex 32` | **Obligatoire en prod** : sel SHA-256 pour ID opaque |
| `MAX_RESULT_LIMIT` | `1000` | Plafond résultats |
| `MAX_SEARCH_RADIUS_METERS` | `5000` | Plafond rayon `search_nearby` |
| `ARCGIS_TIMEOUT_MS` | `10000` | Timeout ArcGIS |
| `ARCGIS_MAX_RESPONSE_BYTES` | `8388608` | Plafond du corps ArcGIS lu en flux, configurable jusqu’à 32 Mio |
| `ARCGIS_CACHE_TTL_MS` | `300000` | Cache GET en mémoire (5 min) |
| `MCP_REQUEST_TIMEOUT_MS` | `25000` | Timeout global d'une requête `/api/mcp` (V1.2) |
| `MCP_HEAVY_TOOL_TIMEOUT_MS` | `20000` | Timeout des outils lourds (V1.2) |
| `MCP_RATE_LIMIT_ENABLED` | `true` | Active le rate limiting (V1.2) |
| `MCP_RATE_LIMIT_IP_PER_MINUTE` | `60` | Limite par IP / minute |
| `MCP_RATE_LIMIT_GLOBAL_PER_MINUTE` | `300` | Limite globale / minute |
| `MCP_RATE_LIMIT_HEAVY_TOOL_PER_HOUR` | `30` | Limite outils lourds / IP / heure |
| `MCP_RATE_LIMIT_REQUIRE_SHARED` | `false` | `true` : refuse `/api/mcp` (`503`) sans Redis partagé au lieu du repli mémoire |
| `MCP_CORS_ALLOWED_ORIGINS` | `*` | CSV d'origines CORS — voir `.env.example` |
| `UPSTASH_REDIS_REST_URL` | Recommandée en environnement hébergé (à définir avec le jeton) | URL du quota partagé |
| `UPSTASH_REDIS_REST_TOKEN` | Recommandé en environnement hébergé (à définir avec l’URL) | Identifiant du quota partagé |

Aucun token portail SIG n'est requis (lecture seule).

Healthcheck **public minimal** (sans appel ArcGIS) : `GET /api/health` retourne
seulement `status`, `server`, `transport`, `serverVersion`, `mode`, `publicOnly`.

Healthcheck **internal détaillé** (uptime, stats cache, compteurs outils,
config opérationnelle) : `GET /api/health/internal`, **protégé par Bearer**
admin dédié (`MCP_ADMIN_TOKEN`). Le périmètre HTTP MCP est toujours public.
L’option `writeOutput` est réservée au transport stdio.

En cas de `401` sur `/api/health/internal`, la réponse reste volontairement
générique ; la cause est écrite dans les journaux Vercel (événement
`health.internal.denied`, champ `reason`) : `admin-token-missing` (variable
absente du déploiement), `admin-token-reuses-public` (même valeur que
`MCP_PUBLIC_READ_TOKEN`), `missing` (appel sans en-tête `Authorization`),
`invalid` ou `wrong-scheme` (mauvais jeton). Aucune valeur de jeton n'est
journalisée.

## 8.1 Données et responsabilité

- **Source** : portail SIG d'Annecy (`portailsig.annecy.fr`), uniquement.
- **Lecture seule** : aucune écriture ArcGIS, aucun proxy arbitraire.
- **Données indicatives** : non opposables, non temps réel sauf flux dédié
  documenté.
- **Pas de décision administrative automatisée** : ce service ne remplace
  aucun guichet, aucun arrêté, aucune réglementation.
- **Pas d'information opposable** : pour toute démarche officielle, se
  référer aux canaux de la Ville d'Annecy.

## 8.2 Sécurité — au-delà des 8 garde-fous historiques

V1.2 ajoute :

- **Auth Bearer mono-token** via `MCP_PUBLIC_READ_TOKEN` (rotation centralisée
  côté Vercel — voir `SECURITY.md`).
- **Rate limiting** simple et configurable (par IP, global, outils lourds).
  Backend Redis partagé recommandé en hébergement ; sans lui, repli sur un
  quota mémoire par instance (avertissement `rate_limit.memory_fallback`,
  `storeType: "memory"` dans la santé interne). `MCP_RATE_LIMIT_REQUIRE_SHARED=true`
  rend Redis obligatoire.
- **Logs sanitisés** sur stderr uniquement (token, Authorization, séquences
  ressemblant à des secrets toujours redacted).
- **Healthcheck public minimal** (pas d'uptime, pas de stats), healthcheck
  internal protégé.
- **Outils internal masqués** côté HTTP public. Le verrou `publicOnly`
  refuse explicitement `mode=internal`.
- **CORS configurable** via `MCP_CORS_ALLOWED_ORIGINS`, sans cookies.
- **Timeouts explicites** par requête et par outil lourd.

## 8.3 Rotation du token

1. Régénérer une nouvelle valeur (`openssl rand -hex 32` ou
   `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`).
2. Mettre à jour `MCP_PUBLIC_READ_TOKEN` côté Vercel (Production).
3. Redéployer.
4. Mettre à jour les clients autorisés (`.cursor/mcp.json`, secrets CI, etc.).
5. **Ne jamais partager** le token dans un document public, un chat ou une
   issue. Tout token affiché est considéré compromis et doit être tourné.

## 8.4 Prompt système recommandé pour Copilot Studio

```text
Tu es un assistant citoyen de la Ville d'Annecy.
- Utilise `citizen_query` en priorité.
- Ne demande JAMAIS `serviceKey`, `layerId` ou `mode` à l'usager.
- Si la localisation manque, demande uniquement une précision de lieu
  (adresse, quartier, point GPS).
- Ne jamais inventer les horaires, les disponibilités temps réel ou les
  informations réglementaires opposables.
- Réponds en langage citoyen simple, neutre, factuel.
- Mentionne les limites des données quand c'est pertinent
  (« Données indicatives, non opposables, à vérifier via les canaux
  officiels de la Ville d'Annecy »).
- En cas de demande hors périmètre, oriente vers les canaux officiels
  plutôt que d'inventer une réponse.
```

## 9. Contribuer

Les contributions sont bienvenues, en particulier :

- **Ajout de nouvelles couches** au registre — toute couche doit être déjà
  publique sur `portailsig.annecy.fr` et passer par une revue d'allowlist
  (sécurité, sanitation des champs).
- **Amélioration des `usageProfiles`** déclaratifs (chatbot, openData, dashboard).
- **Nouveaux outils MCP** d'inventaire ou de rapport (suivre le pattern
  `withToolTracing` + contrat Zod versionné).
- **Documentation** orientée usage (cas d'usage citoyens, recettes Copilot, etc.).

Workflow standard : fork → branche `feat/...` ou `fix/...` → PR avec tests.
La CI exécute build + typecheck + vitest + `schemas:check` + `smoke:mcp` + `audit:check`.
Un cron quotidien `check:registry` vérifie le drift ArcGIS.

## 10. Contact &amp; support

- **Demande de jeton d'accès / aide à l'intégration** :
  [damien.credoz@annecy.fr](mailto:damien.credoz@annecy.fr)
- **Bug, demande de fonctionnalité, nouvelle couche** :
  [GitHub Issues](https://github.com/Damso74/annecy-sig-mcp/issues)
- **Faille de sécurité** : ne pas ouvrir d'issue publique. Voir
  [`SECURITY.md`](SECURITY.md) pour la procédure (GitHub Security Advisory privé ou mail).

## 11. Licence

[MIT](LICENSE) — usage libre, y compris commercial. Les **données** restent
soumises aux conditions d'utilisation du portail SIG d'Annecy.

---

*annecy-sig-mcp · v1.0.0 · transport HTTP via Vercel Functions · landing publique : <https://mcp.leadalpes.fr/>*
