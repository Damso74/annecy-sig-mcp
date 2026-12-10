/**
 * Garde réseau de la suite de tests : tout `fetch` vers un hôte autre que
 * la machine locale échoue immédiatement avec un message explicite.
 *
 * Les tests rejouent des réponses ArcGIS enregistrées (`tests/fixtures/arcgis/`).
 * Un test qui oublierait d'installer le client mock interrogerait sinon le
 * portail SIG réel ; ce garde le fait échouer au lieu de laisser partir la
 * requête.
 */
const LOCAL_HOST = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i;
const realFetch = globalThis.fetch;

function requestUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return (input as { url?: string }).url ?? String(input);
}

globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = requestUrl(input);
  if (LOCAL_HOST.test(url)) return realFetch(input, init);
  return Promise.reject(
    new Error(
      `Appel réseau bloqué pendant les tests : ${new URL(url).host}. ` +
        "Installer le client ArcGIS mock (tests/helpers/mockArcgisClient.ts).",
    ),
  );
}) as typeof fetch;
