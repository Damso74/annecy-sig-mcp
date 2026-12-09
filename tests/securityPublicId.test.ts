import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPublicWorkId,
  getPublicWorkIdSalt,
  PUBLIC_WORK_ID_FALLBACK_SALT,
  resetPublicWorkIdSaltWarningForTests,
} from "../src/utils/publicId.js";

const hostedMarkers = [
  ["VERCEL", "1"],
  ["VERCEL_ENV", "preview"],
  ["NODE_ENV", "production"],
] as const;

beforeEach(() => {
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("PUBLIC_WORK_ID_SALT", undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  resetPublicWorkIdSaltWarningForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPublicWorkIdSaltWarningForTests();
});

describe("SEC-04 — secret des identifiants publics en hébergement", () => {
  describe.each(hostedMarkers)("%s=%s", (marker, value) => {
    beforeEach(() => {
      vi.stubEnv(marker, value);
    });

    it.each([undefined, "", " \t ", PUBLIC_WORK_ID_FALLBACK_SALT, ` ${PUBLIC_WORK_ID_FALLBACK_SALT} `])(
      "refuse un salt absent, vide ou égal au fallback public (cas %#)", salt => {
        vi.stubEnv("PUBLIC_WORK_ID_SALT", salt);
        expect(() => buildPublicWorkId("travaux", 3, 42))
          .toThrow(expect.objectContaining({ code: "INTERNAL_ERROR" }));
        expect(console.error).toHaveBeenCalledTimes(1);
        const log = JSON.parse(vi.mocked(console.error).mock.calls[0]![0] as string);
        expect(log).toMatchObject({ event: "public_id.salt_missing", level: "warn" });
        expect(JSON.stringify(log)).not.toContain(PUBLIC_WORK_ID_FALLBACK_SALT);
      },
    );

    it("préserve les identifiants existants avec un salt configuré", () => {
      vi.stubEnv("PUBLIC_WORK_ID_SALT", " synthetic-public-work-salt-for-tests ");
      expect(buildPublicWorkId("travaux", 3, 42)).toBe("pw_28206b8d7dbf");
      expect(console.error).not.toHaveBeenCalled();
    });
  });

  it("conserve le fallback stable uniquement hors hébergement et avertit une seule fois", () => {
    const first = buildPublicWorkId("travaux", 3, 42);
    expect(getPublicWorkIdSalt()).toBe(PUBLIC_WORK_ID_FALLBACK_SALT);
    expect(buildPublicWorkId("travaux", 3, 42)).toBe(first);
    expect(first).toMatch(/^pw_[0-9a-f]{12}$/);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("refuse le fallback si le processus devient hébergé après un premier appel local", () => {
    buildPublicWorkId("travaux", 3, 42);
    vi.stubEnv("VERCEL", "1");
    expect(() => buildPublicWorkId("travaux", 3, 42)).toThrow(/configuration serveur incomplète/);
    expect(console.error).toHaveBeenCalledTimes(1);
  });
});
