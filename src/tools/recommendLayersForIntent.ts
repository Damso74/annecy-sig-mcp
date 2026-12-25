/**
 * `recommend_layers_for_intent` — outil MCP V1.1 d'aide à la découverte.
 *
 * Reçoit une intention citoyenne en français libre et renvoie une liste classée
 * de couches pertinentes, accompagnée d'exemples d'appels prêts à l'emploi
 * (`tool` + `args`) pour `query_layer` ou `search_nearby`.
 *
 * Implémentation volontairement **simple** (matching lexical pondéré) :
 *
 * - tokenise la requête (FR, accents/casse-insensible) ;
 * - score chaque couche allowlistée selon les mots-clés présents dans
 *   `layerName`, `description`, `useCases`, `serviceKey` et un dictionnaire
 *   sémantique mince ;
 * - filtre selon `mode` (les couches `internal-only` sortent en mode public) ;
 * - garantit qu'aucune couche `riskLevel: "red"` n'apparaît en mode public ;
 * - propose un appel `search_nearby` quand `lat`/`lon` sont fournis,
 *   sinon `query_layer`.
 *
 * Pas de dépendance NLP, pas de modèle externe → réponse instantanée et
 * 100% offline / déterministe.
 */
import type { AppConfig } from "../config.js";
import { withoutAccents } from "../utils/typos.js";
import { LAYER_REGISTRY, type LayerRegistryEntry, type VisibilityMode } from "../registry.js";

export type IntentRecommendation = {
  serviceKey: string;
  layerId: number;
  layerName: string;
  score: number;
  reasons: string[];
  riskLevel: string;
  visibility: VisibilityMode;
  suggestedCall: {
    tool: "query_layer" | "search_nearby";
    args: Record<string, unknown>;
  };
};

export type RecommendIntentResult = {
  intent: string;
  mode: VisibilityMode;
  recommendations: IntentRecommendation[];
  source: { type: "annecy_sig_mcp_intent_router" };
};

/** Salle à louer ou salle municipale. « salle de sport » ou « salle de concert » n'en sont pas. */
const MUNICIPAL_ROOM =
  /\b(lou(er|e|ez|ent|ons)|location|reserv\w*)( (d|de|des|la|les|une))* salles?\b(?! (de|d) (sport|concert|spectacle|cinema|bain|jeu))|\bsalles? (des fetes|polyvalentes?|municipales?|communales?)\b/i;

/** Voie nommée d'après un lieu : « rue des Écoles » ne parle pas d'écoles. */
const STREET_NAME = /\b(rue|avenue|boulevard|chemin|impasse|allee|route|quai|ruelle)s? (de la|de l|des|du|de|d) [a-z]+/g;

/** Lieu servant de repère : « des toilettes près de l'école » ne cherche pas une école. */
const LANDMARK = /\b(pres|proches?|a cote|autour|en face|derriere|devant) (de la|de l|des|du|de|d) [a-z]+/g;

/** Aires de jeux : aucune couche publique ne les décrit. */
const PLAYGROUND = /\b(aires?|parcs?|terrains?|espaces?) (de|a) jeux?\b|\bbacs? a sable\b/;

/**
 * Mots-clés métier injectés en fallback : étend la couverture du matching
 * au-delà du libellé de la couche (ex. "voiture" → couches stationnement).
 * Volontairement court et explicite — toute extension future doit rester
 * vérifiable manuellement (pas de NLP probabiliste).
 */
const KEYWORD_BOOSTS: Array<{
  pattern: RegExp;
  /** Si ce motif matche aussi, le boost est ignoré (ex. « garer mon vélo » ≠ parking voiture). */
  unless?: RegExp;
  matches: Array<{ serviceKey: string; layerId: number; reason: string; weight?: number }>;
}> = [
  {
    pattern: /\b(borne|recharg|electriqu|irve|ev\b|ve\b|charger (ma|mon|sa|son|une?) (voiture|auto|vehicule))/i,
    unless: /\b(cartes?|telephones?|portables?|abonnements?|tickets?|compteurs?|factures?|pannes? d|incendie|wifi|tri|arcade)\b/i,
    matches: [{ serviceKey: "mobilite", layerId: 9, reason: "intention véhicule électrique" }],
  },
  {
    pattern: /\b(velo|cycle|cyclis|vae|trottinet)/i,
    matches: [
      { serviceKey: "mobilite", layerId: 10, reason: "intention vélo / stationnement deux-roues", weight: 4 },
      { serviceKey: "mobilite", layerId: 3, reason: "stations vélonecy" },
    ],
  },
  {
    // Louer quoi ? Sans vélo dans la question, ce n'est pas une station de vélos.
    pattern: /\bvelonecy\b|\blibre service\b|^(?=.*\b(lou(er|e|ez|ent|ons)|location)\b).*\b(velo|cycle|vae\b|trottinet)/i,
    matches: [{ serviceKey: "mobilite", layerId: 3, reason: "location de vélos (vélonecy)", weight: 2 }],
  },
  {
    pattern: MUNICIPAL_ROOM,
    matches: [{ serviceKey: "equipements", layerId: 10, reason: "salle municipale" }],
  },
  {
    pattern: /\b(pmr|handicap|accessib|fauteuil|mobilite reduite)/i,
    matches: [
      { serviceKey: "mobilite", layerId: 8, reason: "intention places PMR" },
      { serviceKey: "equipements", layerId: 5, reason: "WC publics PMR" },
    ],
  },
  {
    pattern:
      /\b(parkings?|parcs? relais|p r|garer|gare (ma|mon|sa|son|notre|une?) (voiture|auto|vehicule|moto|scooter|caisse|bagnole)|stationn\w*|(poser|mettre|laisser) (ma|mon|sa|son|notre|une?) (voiture|auto|vehicule|caisse|bagnole))\b/i,
    unless: /\b(velo|cycle|cyclis|vae|trottinet|pmr|handicap|fauteuil|mobilite reduite)/i,
    matches: [
      { serviceKey: "mobilite", layerId: 16, reason: "Annecy Parking" },
      { serviceKey: "mobilite", layerId: 2, reason: "parkings relais" },
      { serviceKey: "mobilite", layerId: 7, reason: "parking moto" },
    ],
  },
  // Poids 1 : avec le mot du libellé, atteint tout juste le score minimal de
  // `citizen_query` (2) sans passer devant une couche plus précise.
  {
    pattern: /\bhorodateur/i,
    matches: [{ serviceKey: "mobilite", layerId: 1, reason: "horodateurs", weight: 1 }],
  },
  {
    pattern: /\bcimetiere/i,
    matches: [{ serviceKey: "equipements", layerId: 4, reason: "cimetières", weight: 1 }],
  },
  {
    pattern: /\bvergers?\b/i,
    matches: [{ serviceKey: "equipements", layerId: 8, reason: "vergers communaux", weight: 2 }],
  },
  {
    pattern: /\b(toilet|wc|sanitair|urinoir|chiottes?\b|pissotiere)/i,
    matches: [{ serviceKey: "equipements", layerId: 5, reason: "WC publics", weight: 4 }],
  },
  {
    pattern: /\b(ecole|college|scolair|petite enfance|creche|garderie|maternelle|primair)/i,
    matches: [
      { serviceKey: "equipements", layerId: 1, reason: "établissements scolaires" },
      { serviceKey: "equipements", layerId: 2, reason: "accueils petite enfance" },
    ],
  },
  {
    pattern: /\b(culture|bibliotheque|mediatheque|musee|theatre|concert|spectacle|expo)/i,
    matches: [{ serviceKey: "equipements", layerId: 6, reason: "équipements culturels" }],
  },
  {
    pattern: /\b(sport|gymnase|piscine|stade|terrain|foot|basket|tennis|rugby|handball|volley|skate)/i,
    matches: [{ serviceKey: "equipements", layerId: 9, reason: "équipements sport" }],
  },
  {
    pattern: /\b(travau|chantier|voirie|deviation|arret(?:e| de) voirie)/i,
    matches: [{ serviceKey: "travaux", layerId: 3, reason: "couche travaux internes" }],
  },
];

function normalize(s: string): string {
  return withoutAccents(s).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

/** Texte sur lequel chercher une couche : sans nom de voie, repère ni aire de jeux. */
function normalizeIntent(intent: string): string {
  return normalize(normalize(intent).replace(STREET_NAME, " ").replace(LANDMARK, " ").replace(PLAYGROUND, " "));
}

/**
 * Mots outils français (déjà normalisés sans accents) ignorés au scoring :
 * sans ce filtre, « les », « qui » ou « pour » (et « annecy », présent partout)
 * suffisaient à faire remonter
 * une couche (« Qui est le maire ? » → couche Administration).
 */
const STOP_WORDS = new Set([
  "les", "des", "une", "uns", "aux", "par", "pour", "dans", "sur", "sous", "avec", "sans", "chez",
  "qui", "que", "quoi", "dont", "est", "sont", "etre", "ete", "ont", "avoir", "fait", "faire",
  "quel", "quels", "quelle", "quelles", "comment", "combien", "pourquoi", "quand", "ou",
  "mon", "mes", "ton", "tes", "son", "ses", "notre", "nos", "votre", "vos", "leur", "leurs",
  "cette", "ces", "cet", "celui", "celle", "ceux", "tout", "tous", "toute", "toutes",
  "plus", "moins", "tres", "bien", "peut", "peux", "veux", "voudrais", "faut", "ici",
  "cherche", "chercher", "trouver", "trouve", "savoir", "connaitre", "donner", "liste",
  "annecy", "ville", "the", "and", "for", "with", "where",
]);

function tokenize(s: string): string[] {
  return s.split(" ").filter(t => t.length >= 3 && !STOP_WORDS.has(t));
}

function singular(word: string): string {
  return word.replace(/[sx]$/, "");
}

function scoreLayer(
  entry: LayerRegistryEntry,
  normalizedIntent: string,
  intentTokens: string[],
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  const layerWords = normalize(
    `${entry.layerName} ${entry.description} ${entry.useCases.join(" ")} ${entry.serviceKey}`,
  ).split(" ");

  for (const tok of intentTokens) {
    // Mot entier au singulier, ou début de mot assez long : « aire » n'est pas dans
    // « scolaire », ni « parc » dans « parcelles ».
    const stem = singular(tok);
    if (layerWords.some(word => singular(word) === stem || (stem.length >= 5 && word.startsWith(stem)))) {
      score += 1;
      reasons.push(`mot-clé « ${tok} » présent dans la couche`);
    }
  }

  for (const boost of KEYWORD_BOOSTS) {
    // Motifs testés sur le texte normalisé : « électrique » doit déclencher
    // le motif `electriqu` (l'accent empêchait le match).
    if (!boost.pattern.test(normalizedIntent)) continue;
    if (boost.unless?.test(normalizedIntent)) continue;
    for (const m of boost.matches) {
      if (m.serviceKey === entry.serviceKey && m.layerId === entry.layerId) {
        score += m.weight ?? 3;
        reasons.push(m.reason);
      }
    }
  }

  return { score, reasons: [...new Set(reasons)] };
}

function suggestCall(
  entry: LayerRegistryEntry,
  input: RecommendIntentInput,
): IntentRecommendation["suggestedCall"] {
  if (
    typeof input.lat === "number" &&
    typeof input.lon === "number" &&
    Number.isFinite(input.lat) &&
    Number.isFinite(input.lon)
  ) {
    return {
      tool: "search_nearby",
      args: {
        serviceKey: entry.serviceKey,
        layerId: entry.layerId,
        lat: input.lat,
        lon: input.lon,
        radiusMeters: input.radiusMeters ?? 1000,
        limit: input.limit ?? 10,
        mode: input.mode ?? "public",
      },
    };
  }
  return {
    tool: "query_layer",
    args: {
      serviceKey: entry.serviceKey,
      layerId: entry.layerId,
      limit: input.limit ?? 25,
      mode: input.mode ?? "public",
    },
  };
}

export type RecommendIntentInput = {
  intent: string;
  mode: VisibilityMode;
  lat?: number;
  lon?: number;
  radiusMeters?: number;
  limit?: number;
  maxRecommendations?: number;
};

export function runRecommendLayersForIntent(
  _cfg: AppConfig,
  input: RecommendIntentInput,
): RecommendIntentResult {
  const intent = input.intent.trim();
  if (!intent) {
    return {
      intent,
      mode: input.mode,
      recommendations: [],
      source: { type: "annecy_sig_mcp_intent_router" },
    };
  }
  const normalizedIntent = normalizeIntent(intent);
  const tokens = tokenize(normalizedIntent);
  const max = Math.min(Math.max(input.maxRecommendations ?? 5, 1), 10);

  const scored: IntentRecommendation[] = [];
  for (const entry of LAYER_REGISTRY) {
    if (input.mode === "public" && entry.visibility !== "public") continue;
    if (input.mode === "public" && entry.riskLevel === "red") continue;
    const { score, reasons } = scoreLayer(entry, normalizedIntent, tokens);
    if (score <= 0) continue;
    scored.push({
      serviceKey: entry.serviceKey,
      layerId: entry.layerId,
      layerName: entry.layerName,
      score,
      reasons,
      riskLevel: entry.riskLevel,
      visibility: entry.visibility,
      suggestedCall: suggestCall(entry, input),
    });
  }

  scored.sort((a, b) => b.score - a.score || a.layerId - b.layerId);

  return {
    intent,
    mode: input.mode,
    recommendations: scored.slice(0, max),
    source: { type: "annecy_sig_mcp_intent_router" },
  };
}
