import { createHash } from "node:crypto";
import { isHostedRuntime } from "../config.js";
import { logger } from "../runtime/logger.js";
import { AppError } from "./errors.js";

/**
 * V1.0 — génération d’identifiants publics **opaques** pour les vues
 * « public-light » exposées sur le transport HTTP remote.
 *
 * Pourquoi un fichier dédié ?
 * - L’`OBJECTID` ArcGIS est un identifiant interne ; l’exposer brut (même
 *   préfixé) faciliterait la corrélation avec d’autres flux internes (export
 *   métier DSI, dossier travaux, archives, etc.).
 * - On hashe `serviceKey:layerId:objectid:salt` en SHA-256 et on tronque à
 *   12 caractères hex (48 bits). Ce format historique n'est pas une garantie
 *   d'unicité ; tout changement d'algorithme ou de longueur doit être coordonné.
 * - Le **salt** est lu dans `PUBLIC_WORK_ID_SALT`. En son absence, on retombe
 *   sur un fallback stable mais explicitement non sensible — utile en local
 *   et dans les tests offline. En hébergement, l'absence de salt ou le
 *   fallback public bloque la génération (cf. `SECURITY.md` §10).
 * - L’identifiant n’est **pas** réversible côté client : reconstituer
 *   l’`OBJECTID` exigerait à la fois le salt secret et la connaissance
 *   de la plage d’`OBJECTID` du flux, ce qui sort du périmètre public.
 */

/**
 * Fallback explicitement marqué « non secret ». Utilisé uniquement quand
 * `PUBLIC_WORK_ID_SALT` n’est pas défini (local / tests). Le code émet un
 * `console.error` de rappel au premier usage, sans bruit sur stdout (le
 * transport stdio MCP réserve stdout au protocole).
 */
const FALLBACK_SALT = "annecy-sig-mcp-local-dev-salt-not-for-production";

let fallbackWarned = false;

/** Refuse le fallback public en hébergement ; le réserve au développement local. */
export function getPublicWorkIdSalt(): string {
  const salt = process.env.PUBLIC_WORK_ID_SALT?.trim();
  const hosted = isHostedRuntime();
  if (salt && (!hosted || salt !== FALLBACK_SALT)) return salt;
  if (!fallbackWarned) {
    fallbackWarned = true;
    logger.warn("public_id.salt_missing");
  }
  if (hosted) {
    throw new AppError("INTERNAL_ERROR", "Identifiants publics indisponibles : configuration serveur incomplète.");
  }
  return FALLBACK_SALT;
}

/**
 * Construit un `id_public` opaque, stable pour un même `(serviceKey, layerId,
 * objectid, salt)`. Format : `pw_` + 12 caractères hex SHA-256.
 *
 * - `rawObjectId` peut être numérique ou string ; toute valeur null/undefined
 *   est neutralisée par un marqueur `unknown` (ne fuite pas l’absence
 *   d’identifiant côté client).
 * - On stringifie via `String(...)` puis on `trim()` pour éviter qu’un espace
 *   parasite ne change la valeur retournée.
 */
export function buildPublicWorkId(
  serviceKey: string,
  layerId: number,
  rawObjectId: unknown,
): string {
  const id =
    typeof rawObjectId === "number" && Number.isFinite(rawObjectId)
      ? String(rawObjectId)
      : typeof rawObjectId === "string" && rawObjectId.trim() !== ""
        ? rawObjectId.trim()
        : "unknown";
  const salt = getPublicWorkIdSalt();
  const hash = createHash("sha256")
    .update(`${serviceKey}:${layerId}:${id}:${salt}`)
    .digest("hex");
  return `pw_${hash.slice(0, 12)}`;
}

/** Exposé pour les tests : permet de neutraliser l’avertissement entre tests. */
export function resetPublicWorkIdSaltWarningForTests(): void {
  fallbackWarned = false;
}

/** Exposé pour les tests : valeur du fallback (non secrète). */
export const PUBLIC_WORK_ID_FALLBACK_SALT = FALLBACK_SALT;
