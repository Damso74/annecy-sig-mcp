import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { setArcgisHttpClient, clearArcgisHttpCache } from "../src/arcgis/httpClient.js";
import { runQueryLayer } from "../src/tools/queryLayer.js";

/** Vérifie le garde `tests/setup/noNetwork.ts` : la suite ne peut pas joindre le portail réel. */
describe("garde réseau des tests", () => {
  it("un fetch vers le portail SIG est bloqué avant de partir", async () => {
    await expect(fetch("https://portailsig.annecy.fr/server/rest/services?f=pjson")).rejects.toThrow(
      /Appel réseau bloqué pendant les tests : portailsig\.annecy\.fr/,
    );
  });

  it("un outil sans client mock échoue au lieu d'interroger le portail", async () => {
    setArcgisHttpClient(null);
    clearArcgisHttpCache();
    await expect(
      runQueryLayer(loadConfig(), { serviceKey: "equipements", layerId: 5, limit: 1, mode: "public" }),
    ).rejects.toThrow();
  });
});
