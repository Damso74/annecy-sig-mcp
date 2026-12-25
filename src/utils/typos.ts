/**
 * Correction de fautes de frappe limitée au vocabulaire des couches publiques.
 * Déterministe, hors ligne, sans dictionnaire : un mot n'est corrigé que s'il est
 * à une faute d'un mot du vocabulaire et n'est pas lui-même un vrai mot proche.
 */

/** Texte en minuscules et sans accents. */
export function withoutAccents(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export const TYPO_VOCABULARY = [
  "travaux", "chantier", "deviation", "voirie",
  "parking", "stationnement", "voiture", "horodateur", "electrique", "recharge", "trottinette",
  "toilettes", "ecole", "college", "maternelle", "primaire", "creche", "garderie",
  "gymnase", "piscine", "musee", "theatre", "bibliotheque", "mediatheque", "cimetiere", "handicape", "verger", "jardin",
] as const;

/**
 * Vrais mots français à une faute du vocabulaire : ne jamais les « corriger »
 * (« chanter » n'est pas « chantier », « décharge » n'est pas « recharge »).
 */
export const REAL_WORDS_NEAR_VOCABULARY: ReadonlySet<string> = new Set(
  ("breche cheche crache crachee croche crochee cruche preche prechee reche berger venger verge vergee verrier verser " +
    "chanter chantiez chatier cimeterre collage collette collete colletee collige colligee collegue colere " +
    "decharge dechargee rechange rechangee gymnaste lectrice selectrice electrice electrise electrisee erectrice " +
    "frimaire hoirie jardon materielle mediatique paternelle stationnerent tertre voilette tuilette toiture voilure voire")
    .split(" ").flatMap(word => [word, `${word}s`]),
);

/** Forme de comparaison : lettres doublées et graphies de même son confondues. */
function soundKey(word: string): string {
  return word
    .replace(/ph/g, "f")
    .replace(/th/g, "t")
    .replace(/qu|k/g, "c")
    .replace(/y/g, "i")
    .replace(/(.)\1+/g, "$1");
}

/** Vrai si une seule lettre est ajoutée, oubliée, remplacée ou permutée. */
function withinOneTypo(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    const swapped = a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
    return swapped || a.slice(i + 1) === b.slice(i + 1);
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

const VOCABULARY_KEYS = TYPO_VOCABULARY.map(word => ({ word, key: soundKey(word) }));

/** Un mot court ressemble à trop d'autres : seule une lettre finale oubliée est admise. */
const SHORT_KEY = 5;

/** Mot du vocabulaire visé par `word` (sans accents, au singulier ou au pluriel), sinon `undefined`. */
export function closestVocabularyWord(word: string): string | undefined {
  if (word.length < 4) return undefined;
  const keys = [soundKey(word), soundKey(word.replace(/[sx]$/, ""))];
  return VOCABULARY_KEYS.find(v => keys.some(key => v.key.length <= SHORT_KEY
    ? key === v.key || key === v.key.slice(0, -1)
    : withinOneTypo(key, v.key)))?.word;
}

/** Texte sans accents dont les fautes de frappe évidentes sont corrigées. */
export function correctTypos(text: string): string {
  return withoutAccents(text).replace(/[a-z]+/g, word =>
    REAL_WORDS_NEAR_VOCABULARY.has(word) ? word : closestVocabularyWord(word) ?? word);
}
