import { AppError } from "./errors.js";

export type TimestampParseResult = {
  isoUtc: string;
  /** Indication lisible côté Europe (date locale approximative via ISO). */
  isoLocalNote: string;
  warning?: string;
};

const MS_PER_DAY = 86_400_000;
const MIN_REASONABLE_MS = Date.UTC(1970, 0, 1);
const MAX_REASONABLE_MS = Date.UTC(2100, 0, 1);

function toMilliseconds(value: number): { ms: number; warning?: string } {
  if (!Number.isFinite(value)) return { ms: NaN };
  if (Math.abs(value) < 1e11) {
    return { ms: value * 1000, warning: "Valeur numérique interprétée comme secondes Unix (conversion x1000)." };
  }
  return { ms: value };
}

/**
 * Convertit un timestamp ArcGIS (ms en général) en ISO UTC + note locale.
 */
export function timestampMsToIso(value: unknown): TimestampParseResult | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    return {
      isoUtc: "",
      isoLocalNote: "",
      warning: "Valeur de date incohérente ou non numérique.",
    };
  }
  const { ms, warning } = toMilliseconds(n);
  if (!Number.isFinite(ms)) {
    return { isoUtc: "", isoLocalNote: "", warning: "Timestamp invalide après normalisation." };
  }
  const d = new Date(ms);
  if (ms < MIN_REASONABLE_MS || ms > MAX_REASONABLE_MS) {
    return {
      isoUtc: d.toISOString(),
      isoLocalNote: d.toISOString(),
      warning: "Date hors plage raisonnable (avant 1970 ou après 2100).",
    };
  }
  const isoUtc = d.toISOString();
  const w = warning;
  return {
    isoUtc,
    isoLocalNote: `${isoUtc} (UTC ; adapter au fuseau pour affichage citoyen)`,
    ...(w ? { warning: w } : {}),
  };
}

/** Chaîne ISO unique pour les champs *_iso en sortie. */
export function timestampMsToIsoString(value: unknown): { value: string | null; warning?: string } {
  const r = timestampMsToIso(value);
  if (!r) return { value: null };
  if (r.warning && !r.isoUtc) return { value: null, warning: r.warning };
  return { value: r.isoUtc || null, warning: r.warning };
}

/** Bornes du jour civil en UTC pour une date `YYYY-MM-DD`. */
export function utcDayBoundsMs(isoDate: string): { startMs: number; endMs: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    const d = new Date(isoDate);
    const t = d.getTime();
    const startMs = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).getTime();
    const endMs = startMs + MS_PER_DAY - 1;
    return { startMs, endMs: Number.isFinite(t) ? endMs : startMs + MS_PER_DAY - 1 };
  }
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const day = Number(m[3]);
  const startMs = Date.UTC(y, mo, day);
  return { startMs, endMs: startMs + MS_PER_DAY - 1 };
}

const annecyDayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Jour civil `YYYY-MM-DD` à l'heure d'Annecy (et non en UTC). */
export function annecyIsoDay(date: Date = new Date()): string {
  const parts = Object.fromEntries(annecyDayFormat.formatToParts(date).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function isRealCalendarDay(isoDay: string): boolean {
  const d = new Date(`${isoDay}T00:00:00Z`);
  // `Date` accepte le 31 février et le reporte en mars : comparer après conversion.
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === isoDay;
}

/** Date fournie par l'appelant ramenée à `YYYY-MM-DD` ; aujourd'hui à Annecy si absente. */
export function parseIsoDayOrToday(raw?: string): string {
  const t = raw?.trim();
  if (!t) return annecyIsoDay();
  // Seul l'ISO est lu : `Date.parse` prendrait « 02/07/2026 » pour le 7 février.
  const [, day, time, offset] = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}[\d:.]*)(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(t) ?? [];
  const ms = Date.parse(`${day}T${time ?? "00:00"}${offset ?? "Z"}`);
  if (!day || !Number.isFinite(ms) || !isRealCalendarDay(day)) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Date invalide : fournir une date ISO existante (YYYY-MM-DD ou chaîne ISO 8601).",
      {},
    );
  }
  // Sans fuseau, le jour écrit est déjà celui d'Annecy, quel que soit le fuseau du serveur.
  return offset ? annecyIsoDay(new Date(ms)) : day;
}

/** Vrai seulement si les deux dates sont renseignées et que la fin précède le début. */
export function endsBeforeStart(start: unknown, end: unknown): boolean {
  const startIso = timestampMsToIsoString(start).value;
  const endIso = timestampMsToIsoString(end).value;
  return startIso !== null && endIso !== null && Date.parse(endIso) < Date.parse(startIso);
}
