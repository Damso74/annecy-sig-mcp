/**
 * `citizen_query` — outil MCP V1.2 « haut niveau citoyen ».
 *
 * Objectif :
 *   Éviter qu'un assistant (Copilot Studio, Claude, etc.) demande
 *   `serviceKey` / `layerId` / `mode` à l'usager. L'outil prend une question
 *   citoyenne en français libre, choisit la meilleure couche via
 *   `recommend_layers_for_intent`, puis exécute le bon outil sous-jacent
 *   (`search_nearby` si lat/lon fournis, `query_layer` sinon).
 *
 * Garde-fous :
 *   - Toujours en mode public (jamais d'élévation).
 *   - Jamais d'invention (horaires, disponibilités, réglementation, etc.).
 *   - Si la question semble localisée mais sans coordonnées : statut
 *     `needs_location` avec un message citoyen clair, pas de fallback risqué.
 *   - Si aucune couche ne matche : statut `out_of_scope` avec une
 *     orientation explicite vers les canaux officiels.
 *   - Jamais d'`OBJECTID` brut côté travaux : on délègue aux outils
 *     existants qui appliquent déjà la sanitisation de sortie.
 *
 * On reste dans les 17 outils publics — pas de nouvelle dépendance.
 */

import type { AppConfig } from "../config.js";
import { getLayerEntry } from "../registry.js";
import { runRecommendLayersForIntent, type IntentRecommendation } from "./recommendLayersForIntent.js";
import { runQueryLayer, runSearchNearby } from "./queryLayer.js";
import { runListPublicWorks, runSearchPublicWorksNearby } from "./publicWorks.js";
import { isPartial } from "../utils/partialResults.js";
import { errorCode, errorMessages } from "../utils/errors.js";
import { correctTypos, withoutAccents } from "../utils/typos.js";
import { PARTIAL_RESULTS_WARNING } from "../utils/partialResults.js";
import { parseLatLon, parseRadiusMeters } from "../utils/validation.js";

/** Longueur maximale d'une question (au-delà, tronquée avant analyse). */
export const CITIZEN_QUERY_MAX_LENGTH = 500;
/** Plafond de résultats renvoyés par `citizen_query`. */
export const CITIZEN_QUERY_MAX_LIMIT = 50;
/**
 * Score minimal de pertinence pour exécuter une requête SIG. Un seul mot
 * commun avec la description d'une couche (score 1) ne suffit pas : on
 * préfère répondre « hors périmètre » que renvoyer une liste sans rapport.
 */
export const CITIZEN_QUERY_MIN_SCORE = 2;

/**
 * Disclaimers récurrents dans la sortie. On les concentre ici pour rester
 * cohérent et facilement testable.
 */
const DISCLAIMER =
  "Données indicatives issues du SIG public d'Annecy, à vérifier via les canaux officiels pour une démarche administrative.";

const NO_INVENTION_NOTE =
  "Cet outil ne renseigne ni les horaires en temps réel, ni la disponibilité, ni les informations réglementaires opposables.";

const REAL_TIME_CAVEAT =
  "Je ne peux pas garantir les horaires, tarifs ou disponibilités en temps réel : vérifiez auprès de l'équipement ou des canaux officiels de la Ville d'Annecy.";

const NEEDS_LOCATION_HINT =
  "Précisez un lieu (adresse, quartier, point GPS) pour que je puisse chercher les éléments les plus proches.";

const PERIOD_NOT_FILTERED_NOTICE =
  "La période demandée n'est pas filtrée : cette recherche ne porte que sur les chantiers en cours aujourd'hui, pas sur les chantiers prévus, en retard ou terminés.";

const PLACE_NOT_FILTERED_NOTICE =
  "Cette liste n'est pas filtrée par commune, quartier ou rue : pour cibler un secteur, indiquez un lieu.";

const ACCESSIBILITY_NOT_FILTERED_NOTICE =
  "Cette liste n'est pas filtrée selon l'accessibilité : fiez-vous à l'indication de chaque lieu quand elle existe, et vérifiez avant de vous déplacer.";

const SPORT_TYPE_UNKNOWN_NOTICE =
  "Les données publiques ne précisent pas le type d'équipement (piscine, gymnase, stade…) : je ne peux pas dire lesquels de ces lieux correspondent à votre demande.";

const SCHOOL_LEVEL_NOT_FILTERED_NOTICE =
  "Cette liste n'est pas filtrée par niveau (maternelle, élémentaire, collège, lycée) : vérifiez celui de chaque établissement.";

const CULTURE_TYPE_NOT_FILTERED_NOTICE =
  "Cette liste n'est pas filtrée par type de lieu culturel (bibliothèque, musée, théâtre…) : vérifiez celui de chaque lieu.";

const EMPTY_NOT_ABSENCE_NOTICE =
  "Cela ne prouve pas qu'il n'y en a pas : seules ces données ont été consultées, et elles peuvent être incomplètes.";

const INCOMPLETE_SEARCH_ANSWER =
  "Je n'ai rien trouvé, mais la recherche est incomplète : je ne peux pas affirmer qu'il n'y en a pas.";

const OUT_OF_SCOPE_HINT =
  "Ce service expose uniquement les couches SIG publiques d'Annecy (équipements, mobilité, vue travaux citoyenne). Pour toute autre demande, consulter les canaux officiels de la Ville d'Annecy.";

/**
 * Message dédié aux refus RGPD / données nominatives / documents opposables.
 * Réponse sobre, non technique, oriente vers les canaux officiels.
 */
const OUT_OF_SCOPE_PERSONAL_DATA_MESSAGE =
  "Cette demande sort du périmètre du SIG public d'Annecy. Le service ne donne pas accès aux coordonnées personnelles, aux données internes ou aux informations nominatives d'agents. Pour une demande officielle, utilisez les canaux de contact de la Ville d'Annecy.";

export interface CitizenQueryInput {
  query: string;
  lat?: number;
  lon?: number;
  radiusMeters?: number;
  limit?: number;
}

export type CitizenQueryStatus =
  | "answered"
  | "needs_location"
  | "out_of_scope"
  | "error";

export interface CitizenQueryItem {
  /** Libellé court (mappé sur `labelField` de la couche si dispo). */
  label?: string;
  /** Adresse / commune si disponibles. */
  address?: string;
  /** Distance (m) si l'outil sous-jacent l'a calculée. */
  distance_m?: number;
  /** Bloc de propriétés sanitisé (déjà filtré par les outils existants). */
  properties?: Record<string, unknown>;
  /** Géométrie GeoJSON si fournie par l'outil sous-jacent. */
  geometry?: unknown;
}

export interface CitizenQueryResult {
  query: string;
  status: CitizenQueryStatus;
  citizenAnswer: string;
  recommendedTool?: string;
  recommendedArguments?: Record<string, unknown>;
  items: CitizenQueryItem[];
  limitations: string[];
  source: { type: "annecy_sig_mcp_citizen_router"; mode: "public" };
}

/**
 * Heuristique légère : la question contient-elle une intention spatiale
 * (« près de … », « proche », « à proximité », « autour », etc.) ?
 *
 * On accepte les variantes morphologiques (pluriels, féminins) en s'appuyant
 * sur des préfixes plutôt que des mots stricts.
 */
function hasSpatialIntent(query: string): boolean {
  const normalised = query
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  // Préfixes plutôt que mots stricts : capture "proche" / "proches" /
  // "proximite" / "alentour" / "alentours" / "abord" / "abords" /
  // "près" → "pres".
  return /(?:^|\s)(pres|proch|proxim|autour|alentour|abord|nearby|near|a cote|cote de)/i.test(
    normalised,
  );
}

/**
 * « La rue Carnot est-elle fermée ? » : la voie doit être le sujet d'une question
 * simple. « La piscine de la rue X est-elle fermée ? » n'est pas une question travaux.
 */
const CLOSED_ROAD =
  /^\s*(bonjour[\s,.!]*)?((est|ce|que|qu|c|pourquoi|quand|savoir|si|la|le|l|ma|une|un|cette|les|des|quelles?|quels?)[\s'’-]+)*(rue|route|voie|avenue|boulevard|quai|pont|chemin)s?\b[^,;.?!]*\b(barre|ferme|coupe)[^,;.?!]*[\s.?!]*$/;

/**
 * Heuristique : la question vise-t-elle l'univers travaux ?
 * On préfère router vers `list_public_works` / `search_public_works_nearby`
 * plutôt que vers la couche brute (qui n'est pas exposée en public).
 *
 * On n'utilise pas `\b` pour autoriser les variantes morphologiques
 * (« travaux », « chantiers », « perturbations », « déviations » après NFD).
 */
export function isWorksIntent(query: string): boolean {
  const norm = query
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return (
    /(travau|chantier|voirie|deviation|perturbation)/.test(norm) ||
    /(rue|route|voie)\s+(barr|ferm|coup)/.test(norm) ||
    CLOSED_ROAD.test(norm) ||
    /\b(rue|route|voie|avenue|boulevard|quai|pont|chemin|place|impasse|allee)s?\b[^.?!]*\bbarree?s?\b/.test(norm) ||
    /(circulation\s+pertur)/.test(norm)
  );
}

/**
 * Heuristique : la question demande-t-elle des données hors-périmètre du SIG
 * public (données nominatives d'agents, contact direct, RGPD, documents
 * officiels opposables) ?
 *
 * Détectée AVANT tout routing couche pour éviter de retourner des résultats
 * absurdes (ex. couche « Cimetière » en réponse à une question sur les
 * coordonnées d'un agent municipal).
 */
export function isOutOfScopeIntent(query: string): boolean {
  const norm = query
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const hasMunicipalContext =
    /(mairie|municipa|ville d'annecy|ville annecy|commune|service|sig|voirie|technique|administratif|rh)/.test(
      norm,
    );
  const hasPersonRole =
    // Mots entiers : « celui » n'est pas un « élu ».
    /\b(agents?|employee?s?|personnel(le)?s?|salariee?s?|fonctionnaires?|elue?s?|maires?|adjointe?s?|conseill(er|ere)s?|cadres?|directeurs?|directrices?|responsables?)\b/.test(
      norm,
    );
  const hasContactField =
    /\b(telephones?|portables?|mobiles?|(e-?)?mails?|courriels?|adresses?|contact\w*|coordonnees?|numeros?)\b/.test(norm);

  // Combo « rôle municipal + champ contact » → contact d'agent (cas type
  // « téléphone d'un agent municipal », « email d'un employé de la mairie »,
  // « coordonnées personnelles des agents de la voirie »).
  if (hasPersonRole && hasContactField) return true;
  // Variante : le contexte municipal + un champ de contact direct sans le
  // mot « agent » (ex. « téléphone du service voirie en direct »).
  if (hasMunicipalContext && /(coordonnees personnelles?|contact direct|telephone (personnel|prive)|email personnel|adresse personnelle|adresse privee|domicile)/.test(norm)) {
    return true;
  }
  // Données nominatives / RH / rémunération.
  if (
    /(donnees? nominatives?|donnees? personnelles?|donnees? rh|salaire|remuneration|fiche de paie|contrat de travail|ressources humaines)/.test(
      norm,
    )
  ) {
    return true;
  }
  // Documents officiels opposables — hors périmètre d'un SIG indicatif.
  if (
    /(certificat|attestation officielle|document officiel|decision administrative|arrete officiel|piece justificative)/.test(
      norm,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Sujets sans réponse dans les couches publiques, à refuser même si un autre mot
 * évoque une couche (« bureau de vote de l'école ») : élections, et parkings des
 * convoyeurs de fonds (couche interne).
 */
export function isNeverPublicTopic(query: string): boolean {
  return /\b(votes?|voter|votent|votants?|elections?|electoral(es?)?|electoraux|electeurs?|electrices?|scrutins?|referendums?|candidate?s?|convoyeurs?)\b/.test(
    withoutAccents(query),
  );
}

/**
 * La question porte-t-elle sur une information que le SIG ne garantit pas
 * (horaires, ouverture, tarifs, disponibilité, temps réel) ? Dans ce cas on
 * répond quand même avec les lieux, mais en le disant explicitement.
 */
export function asksRealTimeInfo(query: string): boolean {
  const norm = query
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
  return /(horaire|\bheures?\b|ouvert|\bouvr(e|ent|ir)\b|\bferme(e|es|nt)?\b|tarif|prix|cout|payant|gratuit|\bgratos\b|\bdispo|places? libres?|temps reel|en ce moment|maintenant|aujourd'hui)/.test(
    norm,
  );
}

function clampCitizenLimit(limit: number | undefined, fallback: number): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(Math.trunc(limit), 1), CITIZEN_QUERY_MAX_LIMIT);
}

/** La question vise-t-elle des travaux à une autre période qu'aujourd'hui ? */
function asksOtherPeriod(query: string): boolean {
  const norm = withoutAccents(query);
  return /(prevu|prochain|a venir|futur|bientot|demain|\bhier\b|retard|hors delai|termine|semaine|\bmois\b|week-?end|\b20\d\d\b|\b(aura|auront)\b|\b(cet |l['’ ]|en |d['’ ])(ete|hiver|automne)\b|\bprintemps\b|\b(en|fin|debut|mi|courant|depuis|jusqu['’ ]en|d['’ ]ici) ?-?(janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)\b)/.test(norm);
}

/** Une réponse vide n'est jamais présentée comme une absence certaine. */
function emptyAnswer(summary: string, incomplete: boolean): string {
  return incomplete ? INCOMPLETE_SEARCH_ANSWER : `${summary} ${EMPTY_NOT_ABSENCE_NOTICE}`;
}

function answerWithNotices(
  summary: string,
  query: string,
  partial: boolean,
  notices: string[] = [],
): string {
  return [
    summary,
    ...(partial ? ["Liste partielle."] : []),
    ...notices,
    ...(asksRealTimeInfo(query) ? [REAL_TIME_CAVEAT] : []),
    DISCLAIMER,
  ].join(" ");
}

/** Critères de la question que la couche interrogée ne permet pas d'appliquer. */
function unfilteredCriteriaNotices(query: string, serviceKey: string, layerId: number): string[] {
  const norm = withoutAccents(query);
  const notices: string[] = [];
  const isPmrParking = serviceKey === "mobilite" && layerId === 8;
  if (serviceKey === "equipements") {
    if (layerId === 1) notices.push(SCHOOL_LEVEL_NOT_FILTERED_NOTICE);
    if (layerId === 6) notices.push(CULTURE_TYPE_NOT_FILTERED_NOTICE);
    if (layerId === 9) notices.push(SPORT_TYPE_UNKNOWN_NOTICE);
  }
  if (!isPmrParking && /\b(pmr|handicap|accessib|fauteuil|mobilite reduite)/.test(norm)) {
    notices.push(ACCESSIBILITY_NOT_FILTERED_NOTICE);
  }
  return notices;
}

/** Couches publiques de parkings voiture : parkings de la Ville, puis parkings relais. */
const PUBLIC_CAR_PARK_LAYERS = [16, 2];

/**
 * Couches à interroger. « Où est le parking ? » porte sur tous les parkings publics ;
 * seule une question qui nomme les parkings relais reste sur cette couche.
 */
function layersToQuery(query: string, top: IntentRecommendation): { layerId: number; layerName: string }[] {
  const isCarPark = top.serviceKey === "mobilite" && PUBLIC_CAR_PARK_LAYERS.includes(top.layerId);
  if (!isCarPark || /\brelai|\bp ?\+ ?r\b/.test(withoutAccents(query))) return [top];
  return PUBLIC_CAR_PARK_LAYERS.flatMap(layerId => {
    const entry = getLayerEntry(top.serviceKey, layerId);
    return entry?.visibility === "public" ? [entry] : [];
  });
}

type LayerResult = { features: Record<string, unknown>[]; warnings: string[] };

/**
 * Interroge chaque couche. Si une seule répond, le résultat est marqué incomplet ;
 * si aucune ne répond, l'erreur remonte.
 */
async function queryEach(
  cfg: AppConfig,
  layers: { layerId: number }[],
  run: (layerId: number) => Promise<LayerResult>,
): Promise<LayerResult> {
  const settled = await Promise.allSettled(layers.map(({ layerId }) => run(layerId)));
  cfg.requestSignal?.throwIfAborted();
  const results = settled.flatMap(s => (s.status === "fulfilled" ? [s.value] : []));
  if (results.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
  return {
    features: results.flatMap(r => r.features),
    warnings: [
      ...results.flatMap(r => r.warnings),
      ...(results.length < settled.length ? [PARTIAL_RESULTS_WARNING] : []),
    ],
  };
}

/**
 * Valide les coordonnées et plafonne le rayon (MAX_SEARCH_RADIUS_METERS)
 * avant tout appel ArcGIS. Coordonnées partielles (lat sans lon) : ignorées.
 */
function normaliseLocation(cfg: AppConfig, input: CitizenQueryInput): CitizenQueryInput {
  if (input.lat === undefined || input.lon === undefined) {
    return { ...input, lat: undefined, lon: undefined, radiusMeters: undefined };
  }
  const { lat, lon } = parseLatLon(input.lat, input.lon);
  const radiusMeters = parseRadiusMeters(input.radiusMeters, 1000, cfg.maxSearchRadiusMeters);
  return { ...input, lat, lon, radiusMeters };
}

function buildItem(feature: Record<string, unknown>): CitizenQueryItem {
  const { name, address, commune, distanceMeters, geometry, pmr, accessibility } = feature;
  // Champs publics de la couche, déjà filtrés en amont ; absents si non renseignés.
  const access = Object.entries({ pmr, accessibilite: accessibility })
    .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== "");
  const addressParts = [address, commune].filter(part => typeof part === "string" && part.trim() !== "");
  return {
    label: typeof name === "string" && name.trim() !== "" ? name : undefined,
    address: addressParts.join(", ") || undefined,
    distance_m: typeof distanceMeters === "number" && Number.isFinite(distanceMeters) ? distanceMeters : undefined,
    ...(access.length > 0 && { properties: Object.fromEntries(access) }),
    geometry,
  };
}

/**
 * Si l'utilisateur cible explicitement les travaux, on déroule la vue
 * public-light (jamais la couche brute).
 */
async function handleWorksIntent(
  cfg: AppConfig,
  input: CitizenQueryInput & { limit: number },
): Promise<CitizenQueryResult> {
  const { query, limit } = input;
  const periodNotice = asksOtherPeriod(query) ? [PERIOD_NOT_FILTERED_NOTICE] : [];
  if (typeof input.lat === "number" && typeof input.lon === "number") {
    const args = {
      latitude: input.lat,
      longitude: input.lon,
      radiusMeters: input.radiusMeters,
      limit,
    };
    const out = await runSearchPublicWorksNearby(cfg, args);
    const incomplete = isPartial(out);
    const items: CitizenQueryItem[] = out.items.map(it => ({
      label: it.titre_public ?? undefined,
      address: it.secteur_public ?? it.commune_deleguee ?? undefined,
      distance_m: it.distance_m ?? undefined,
      properties: { ...it },
    }));
    return {
      query: input.query,
      // Demande dans le périmètre (travaux) → "answered" même si 0 résultat
      // côté API publique. "out_of_scope" est réservé aux demandes hors
      // périmètre (RGPD, données nominatives, etc.).
      status: "answered",
      citizenAnswer: answerWithNotices(
        items.length > 0
          ? `J'ai trouvé ${items.length} chantier(s) en cours à proximité, vue citoyenne filtrée.`
          : emptyAnswer(`Aucun chantier en cours connu à cette distance (rayon de ${out.radiusMeters} m).`, incomplete),
        query, items.length > 0 && (incomplete || items.length >= limit), periodNotice,
      ),
      recommendedTool: "search_public_works_nearby",
      recommendedArguments: args,
      items,
      limitations: [NO_INVENTION_NOTE, "Vue citoyenne filtrée — pas d'arrêté complet, pas de pièce jointe."],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  }
  // Sans coordonnées : on liste les travaux actifs sur le périmètre Annecy.
  const out = await runListPublicWorks(cfg, { mode: "public", limit });
  const incomplete = isPartial(out);
  const items: CitizenQueryItem[] = out.items.map(it => ({
    label: it.titre_public ?? undefined,
    address: it.secteur_public ?? it.commune_deleguee ?? undefined,
    properties: { ...it },
  }));
  return {
    query: input.query,
    // Idem branche géolocalisée : demande dans le périmètre, statut
    // "answered" même quand aucun chantier n'est référencé.
    status: "answered",
    citizenAnswer: answerWithNotices(
      items.length > 0
        ? "Voici les travaux actifs (vue citoyenne filtrée). Pour cibler un quartier précis, indiquez un lieu."
        : emptyAnswer("Aucun chantier actif n'est référencé pour aujourd'hui.", incomplete),
      query,
      items.length > 0 && incomplete,
      periodNotice,
    ),
    recommendedTool: "list_public_works",
    recommendedArguments: { limit },
    items,
    limitations: [NO_INVENTION_NOTE, "Aucune coordonnée fournie : la précision géographique est limitée."],
    source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
  };
}

export async function runCitizenQuery(
  cfg: AppConfig,
  input: CitizenQueryInput,
): Promise<CitizenQueryResult> {
  const trimmed = input.query.trim().slice(0, CITIZEN_QUERY_MAX_LENGTH);
  if (trimmed.length < 2) {
    return {
      query: trimmed,
      status: "out_of_scope",
      citizenAnswer: "Pouvez-vous reformuler la question avec un peu plus de détails ?",
      items: [],
      limitations: [],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  }

  // Cas spécial — out_of_scope explicite (RGPD, données nominatives,
  // documents opposables) : on bloque AVANT tout routing pour éviter
  // les fallbacks absurdes (ex. couche « Cimetière » en réponse à une
  // question sur les coordonnées d'un agent municipal).
  if (isOutOfScopeIntent(trimmed)) {
    return {
      query: trimmed,
      status: "out_of_scope",
      citizenAnswer: OUT_OF_SCOPE_PERSONAL_DATA_MESSAGE,
      items: [],
      limitations: [NO_INVENTION_NOTE],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  }

  // Cas spécial — travaux : on délègue à la vue public-light, pas au router
  // générique (la couche brute n'est jamais publique).
  // Validation lat/lon + plafond du rayon (erreur VALIDATION_ERROR explicite).
  input = normaliseLocation(cfg, input);
  const hasLocation = typeof input.lat === "number" && typeof input.lon === "number";
  const limit = Math.min(cfg.maxResultLimit, clampCitizenLimit(input.limit, hasLocation ? 10 : 25));

  // Les fautes de frappe évidentes sont corrigées pour choisir la couche seulement :
  // la question rendue et les refus ci-dessus gardent le texte d'origine.
  const routed = correctTypos(trimmed);

  if (isWorksIntent(routed)) {
    try {
      return await handleWorksIntent(cfg, {
        ...input,
        query: trimmed,
        limit,
      });
    } catch (e) {
      return {
        query: trimmed,
        status: "error",
        citizenAnswer:
          "Le service travaux est temporairement indisponible. Réessayez plus tard ou contactez la Ville d'Annecy.",
        items: [],
        limitations: [NO_INVENTION_NOTE, errorMessages[errorCode(e)]],
        source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
      };
    }
  }

  // Cas général : on demande au routeur d'intention quelle couche est
  // pertinente. Sans coordonnées et avec une intention spatiale, on demande
  // poliment une localisation plutôt que d'inventer.
  const recommendation = runRecommendLayersForIntent(cfg, {
    intent: routed,
    mode: "public",
    lat: input.lat,
    lon: input.lon,
    radiusMeters: input.radiusMeters,
    limit,
    maxRecommendations: 1,
  });
  const candidate = recommendation.recommendations[0];
  const top = !isNeverPublicTopic(trimmed) && candidate && candidate.score >= CITIZEN_QUERY_MIN_SCORE ? candidate : undefined;

  if (!top) {
    return {
      query: trimmed,
      status: "out_of_scope",
      citizenAnswer:
        "Je ne sais pas répondre à cette question avec les données SIG publiques d'Annecy. " +
        OUT_OF_SCOPE_HINT,
      items: [],
      limitations: [NO_INVENTION_NOTE],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  }

  const criteriaNotices = unfilteredCriteriaNotices(routed, top.serviceKey, top.layerId);
  const layers = layersToQuery(routed, top);
  const layerLabel = `${layers.length > 1 ? "les couches" : "la couche"} ${layers.map(l => `« ${l.layerName} »`).join(" et ")}`;
  const wantsLocation = hasSpatialIntent(routed) || top.suggestedCall.tool === "search_nearby";

  if (wantsLocation && !hasLocation) {
    return {
      query: trimmed,
      status: "needs_location",
      citizenAnswer: `Je peux chercher dans ${layerLabel}, mais j'ai besoin d'un lieu de référence. ${NEEDS_LOCATION_HINT}`,
      recommendedTool: "search_nearby",
      recommendedArguments: top.suggestedCall.args,
      items: [],
      limitations: [NO_INVENTION_NOTE],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  }

  try {
    if (top.suggestedCall.tool === "search_nearby" && hasLocation) {
      const radiusMeters = input.radiusMeters ?? 1000;
      const out = await queryEach(cfg, layers, layerId => runSearchNearby(cfg, {
        serviceKey: top.serviceKey,
        layerId,
        lat: input.lat as number,
        lon: input.lon as number,
        radiusMeters,
        limit,
        mode: "public",
      }));
      const items = out.features
        .sort((a, b) => Number(a.distanceMeters) - Number(b.distanceMeters))
        .slice(0, limit)
        .map(buildItem);
      const incomplete = isPartial(out);
      return {
        query: trimmed,
        status: "answered",
        citizenAnswer: answerWithNotices(
          items.length > 0
            ? `J'ai trouvé ${items.length} résultat(s) autour du point indiqué dans ${layerLabel}.`
            : emptyAnswer(`Aucun résultat à proximité (rayon de ${radiusMeters} m) dans ${layerLabel}.`, incomplete),
          trimmed, items.length > 0 && (incomplete || items.length >= limit), items.length > 0 ? criteriaNotices : [],
        ),
        recommendedTool: "search_nearby",
        recommendedArguments: top.suggestedCall.args,
        items,
        limitations: [NO_INVENTION_NOTE],
        source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
      };
    }

    const out = await queryEach(cfg, layers, layerId => runQueryLayer(cfg, {
      serviceKey: top.serviceKey,
      layerId,
      limit,
      mode: "public",
    }));
    const incomplete = isPartial(out);
    const items = out.features.slice(0, limit).map(buildItem);
    return {
      query: trimmed,
      status: "answered",
      citizenAnswer: answerWithNotices(
        items.length > 0
          ? `Voici ${items.length} élément(s) dans ${layerLabel}.`
          : emptyAnswer(`Aucun élément trouvé pour cette question dans ${layerLabel}.`, incomplete),
        trimmed, items.length > 0 && (incomplete || items.length >= limit),
        items.length > 0 ? [PLACE_NOT_FILTERED_NOTICE, ...criteriaNotices] : [],
      ),
      recommendedTool: "query_layer",
      recommendedArguments: top.suggestedCall.args,
      items,
      limitations: [NO_INVENTION_NOTE],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  } catch (e) {
    return {
      query: trimmed,
      status: "error",
      citizenAnswer:
        "Une erreur est survenue côté service SIG. Réessayez dans quelques instants.",
      recommendedTool: top.suggestedCall.tool,
      recommendedArguments: top.suggestedCall.args,
      items: [],
      limitations: [NO_INVENTION_NOTE, errorMessages[errorCode(e)]],
      source: { type: "annecy_sig_mcp_citizen_router", mode: "public" },
    };
  }
}
