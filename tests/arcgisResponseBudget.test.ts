import { afterEach, expect, it, vi } from "vitest";
import { clearArcgisHttpCache, getArcgisHttpStats, networkArcgisHttpClient } from "../src/arcgis/httpClient.js";
import { loadConfig } from "../src/config.js";

const config = { ...loadConfig(), arcgisMaxResponseBytes: 8 };
const url = config.annecySigBaseUrl + "/sample";
const getJson = () => networkArcgisHttpClient.getJson(url, config);
const error = { code: "ARCGIS_ERROR", details: { maxBytes: 8 } };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearArcgisHttpCache();
});

it("refuse le Content-Length excessif sans lire la réponse", async () => {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ cancel }), { headers: { "content-length": "9" } });
  const reader = vi.spyOn(response.body!, "getReader");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  await expect(getJson()).rejects.toMatchObject(error);
  expect(reader).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([{}, { "content-length": "4" }])("compte les octets reçus sans se fier à la longueur déclarée (%j)", async headers => {
  const cancel = vi.fn();
  const encoder = new TextEncoder();
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('"éé'));
      controller.enqueue(encoder.encode('éé"'));
    },
    cancel,
  });
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(chunks, { headers }))
    .mockResolvedValueOnce(new Response('"ééé"'));
  vi.stubGlobal("fetch", fetchMock);
  await expect(getJson()).rejects.toMatchObject(error);
  expect(cancel).toHaveBeenCalledOnce();
  expect(getArcgisHttpStats().cacheSize).toBe(0);
  await expect(getJson()).resolves.toBe("ééé");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("annule aussi un flux ArcGIS qui bloque après les en-têtes", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }))));
  const result = networkArcgisHttpClient.getJson(url, { ...config, arcgisTimeoutMs: 20 });
  const assertion = expect(result).rejects.toMatchObject({ code: "ARCGIS_ERROR", message: expect.stringMatching(/Timeout ArcGIS/) });
  await vi.advanceTimersByTimeAsync(20);
  await assertion;
  expect(cancel).toHaveBeenCalledOnce();
});
