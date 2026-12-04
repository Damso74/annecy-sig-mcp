import { setArcgisHttpClient } from "../../src/arcgis/httpClient.js";
import { createMockArcgisClient } from "./mockArcgisClient.js";
import { workflowFixtures } from "./workflowFixtures.js";

globalThis.fetch = async () => { throw new Error("Appel réseau interdit dans le processus de test."); };
setArcgisHttpClient(createMockArcgisClient(workflowFixtures()));
await import("../../src/index.js");
