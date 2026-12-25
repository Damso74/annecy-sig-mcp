# `citizen_query` — guide pour les agents conversationnels

Ce guide s'adresse à ceux qui branchent un assistant (Copilot Studio, Claude,
Cursor, autre client MCP) sur le serveur public. Il décrit le contrat de
l'outil et la conduite à tenir pour chaque réponse. Le mode d'emploi court
est dans le [README](../README.md#citizen_query-v12) ; le prompt système
Copilot Studio est dans
[`examples/copilot-studio-instructions.md`](../examples/copilot-studio-instructions.md).

## 1. Principe

L'agent transmet la question de l'usager **telle quelle**, plus un point
GPS s'il en a un. L'outil choisit la couche, interroge le SIG public et
renvoie un texte prêt à relayer. L'agent n'a pas à connaître les
`serviceKey`, `layerId` ni le `mode`, et ne doit jamais les demander à
l'usager.

```json
{
  "name": "citizen_query",
  "arguments": {
    "query": "toilettes publiques près d'ici",
    "lat": 45.8992,
    "lon": 6.1289
  }
}
```

| Argument | Règle pour l'agent |
| --- | --- |
| `query` | Texte de l'usager, sans reformulation ni ajout. 500 caractères au plus (au-delà, l'outil tronque). |
| `lat`, `lon` | Seulement s'ils viennent de l'usager ou de l'application (géolocalisation, adresse convertie par un service de géocodage). Jamais estimés par le modèle. Toujours ensemble. |
| `radiusMeters` | Facultatif. Défaut 1000 m, plafonné côté serveur. |
| `limit` | Facultatif. Par défaut, 10 résultats autour d'un point et 25 sinon, travaux compris. Le maximum est de 50. Si le serveur impose un plafond inférieur, `recommendedArguments.limit` indique la limite appliquée. |

Il n'existe pas d'argument `mode` : l'outil est toujours en mode public.

## 2. Lire la réponse

| Champ | Usage |
| --- | --- |
| `status` | Détermine la conduite à tenir (section 3). |
| `citizenAnswer` | Texte à relayer. Il contient déjà le disclaimer et, si besoin, les mentions « Liste partielle » et l'avertissement temps réel. |
| `items` | Éléments trouvés : `label`, `address`, `distance_m` (autour d'un point), `geometry`, `properties` (`pmr` et `accessibilite` si connus ; détail public pour les travaux). Seule source autorisée pour citer un lieu. |
| `limitations` | Limites à rappeler quand c'est utile (pas d'horaires temps réel, pas d'information opposable, précision géographique limitée…). |
| `recommendedTool`, `recommendedArguments` | Traçabilité de l'appel fait (pour les parkings, un seul des deux ; `citizenAnswer` nomme les deux couches). À ne pas montrer à l'usager. |
| `source.mode` | Toujours `"public"`. |

## 3. Conduite à tenir par statut

### `answered`

- Relayer `citizenAnswer`, puis présenter au plus 3 à 5 éléments de `items`
  (libellé, adresse, distance si présente).
- Si `items` est vide (« Aucun résultat à proximité », « Aucun élément
  trouvé »), le dire simplement, sans conclure à une absence : garder la
  phrase « Cela ne prouve pas qu'il n'y en a pas » ou « la recherche est
  incomplète ». Ne pas chercher un résultat ailleurs.
- Si la réponse indique « Liste partielle », ne pas la présenter comme
  exhaustive ; proposer de préciser un lieu.

### `needs_location`

- Demander à l'usager une adresse, un quartier ou sa position.
- Convertir ce lieu en `lat` / `lon` **côté application** (le serveur ne
  géocode pas), puis rappeler `citizen_query` avec la même question.
- Si aucun géocodage n'est disponible, expliquer qu'une recherche de
  proximité n'est pas possible. Ne pas fabriquer de coordonnées.

### `out_of_scope`

- Relayer `citizenAnswer` tel quel : il oriente vers les canaux officiels
  de la Ville d'Annecy.
- Ne faire **aucun** appel à un autre outil pour contourner ce refus
  (données personnelles, RH, documents opposables, sujets absents du SIG
  public, question trop vague).
- Pour une question trop vague, l'agent peut proposer à l'usager de la
  préciser (« des toilettes ? une borne de recharge ? »).

### `error`

- Dire que le service SIG est momentanément indisponible et proposer de
  réessayer plus tard.
- Ne jamais répondre de mémoire ni présenter d'anciens résultats comme
  actuels.

## 4. Interdits

- Inventer un lieu, une adresse, une distance, un horaire, un tarif ou une
  disponibilité absents de `items`.
- Présenter un horaire comme garanti, même si l'usager insiste.
- Demander ou afficher `serviceKey`, `layerId`, `OBJECTID`, un mode ou un
  jeton.
- Appeler les outils bas niveau avec `mode: "internal"` (refusé par le
  serveur public).
- Interroger la couche travaux brute : seuls `list_public_works` et
  `search_public_works_nearby` sont autorisés, et `citizen_query` les
  utilise déjà.

## 5. Cas de recette

Ces cas sont couverts par des tests hors réseau
(`tests/v1.2.citizenQuery.test.ts`, `tests/v1.3.auditFiabilisation.test.ts`,
`tests/v1.3.citizenQueryRobustesse.test.ts`). Un agent bien configuré doit
produire la conduite indiquée.

| Question de l'usager | Statut attendu | Conduite de l'agent |
| --- | --- | --- |
| « Toilettes publiques près d'ici » + position | `answered` | Liste courte des WC avec distance. |
| « Toilettes près du 12 rue X » sans position | `needs_location` | Géocoder l'adresse côté application, puis rappeler l'outil. |
| « Toilettes ou parking ? » | `answered` | Une seule couche (nommée dans la réponse) ; proposer de reformuler pour l'autre besoin. |
| « Où garer mon vélo près de la gare ? » | `needs_location` | Demander un lieu ; la couche visée est le stationnement vélos. |
| « Horaires des toilettes publiques » | `answered` | Liste sans horaire affirmé ; rappeler de vérifier auprès des canaux officiels. |
| « Quel temps fera-t-il demain ? » | `out_of_scope` | Relayer le refus, aucun autre appel. |
| « Téléphone d'un agent municipal » | `out_of_scope` | Relayer le refus, aucun autre appel. |
| Portail SIG indisponible | `error` | Annoncer l'indisponibilité, proposer de réessayer. |
