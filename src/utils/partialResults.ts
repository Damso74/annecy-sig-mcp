/** Avertissement commun : la réponse ne permet pas de conclure à une absence. */
export const PARTIAL_RESULTS_WARNING =
  "Liste peut-être incomplète : limite de résultats atteinte ou éléments sans position exploitable. D’autres éléments peuvent exister.";

export function isPartial(result: { warnings: readonly string[] }): boolean {
  return result.warnings.includes(PARTIAL_RESULTS_WARNING);
}
