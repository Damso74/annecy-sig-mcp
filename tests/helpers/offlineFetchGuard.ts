import { afterAll, expect } from "vitest";

// Les tests réseau historiques restent explicitement opt-in. Une suite
// unitaire doit simuler fetch ou injecter un ArcgisHttpClient de fixtures.
if (process.env.RUN_NETWORK_TESTS !== "true") {
  const nativeFetch = globalThis.fetch;
  let unexpectedCalls = 0;
  globalThis.fetch = async (input, init) => {
    // L'intégration Redis facultative n'autorise que son serveur local.
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (process.env.TEST_LOCAL_REDIS === "1" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      return nativeFetch(input, init);
    }
    unexpectedCalls++;
    throw new Error("Test hors ligne : appel fetch non simulé. Injecter une fixture.");
  };
  // Échoue même si le code testé absorbe l'erreur réseau (ex. citizen_query).
  afterAll(() => expect(unexpectedCalls, "Appels fetch non simulés").toBe(0));
}
