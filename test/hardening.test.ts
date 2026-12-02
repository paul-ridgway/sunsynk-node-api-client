import nock from "nock";
import { describe, expect, it } from "vitest";
import { ApiError, Client, DefaultRefreshTokenProvider } from "../src";
import { BASE, PASSWORD, USERNAME, mockAuth, mockPublicKey, ok, setupHttpMocks } from "./helpers";

setupHttpMocks();

function recordPaths(base: string = BASE): string[] {
  const paths: string[] = [];
  nock(base)
    .persist()
    .get((uri: string) => {
      if (!/^\/+api\//.test(uri)) {
        return false;
      }
      // nock may evaluate the matcher more than once per request.
      if (paths[paths.length - 1] !== uri) {
        paths.push(uri);
      }
      return true;
    })
    .reply(200, ok(1));
  return paths;
}

describe("dot-segment serial numbers", () => {
  it.each([".", ".."])("getGridRealtime(%j) is refused before any request or authentication", async (sn) => {
    const paths = recordPaths();

    const error = await new Client(USERNAME, PASSWORD).getGridRealtime(sn).catch((e) => e);

    // URL parsing would collapse these (even as %2E) and address a different resource.
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(`Invalid path value: "${sn}"`);
    expect(paths).toEqual([]);
  });

  it.each([
    ["...", "/api/v1/inverter/grid/.../realtime?sn=..."],
    ["a.b", "/api/v1/inverter/grid/a.b/realtime?sn=a.b"],
    ["..a", "/api/v1/inverter/grid/..a/realtime?sn=..a"],
  ])("getGridRealtime(%j) is sent as an ordinary serial number", async (sn, expected) => {
    mockAuth();
    const paths = recordPaths();

    await new Client(USERNAME, PASSWORD).getGridRealtime(sn);

    // The matcher can see the URI with and without its query string.
    expect(paths).toContain(expected);
    expect(Array.from(new Set(paths.map((path) => path.split("?")[0])))).toEqual([expected.split("?")[0]]);
  });
});

describe("empty response bodies", () => {
  it("throws ApiError('Empty response') when a data endpoint answers 200 with a JSON null", async () => {
    mockAuth();
    nock(BASE).get("/api/v1/message/count").reply(200, "null", { "content-type": "application/json" });

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("Empty response");
    expect(error.code).toBeUndefined();
  });
});

describe("token responses without a refresh token", () => {
  it.each([
    ["missing", {}],
    ["null", { refresh_token: null }],
    ["empty", { refresh_token: "" }],
  ])("keeps the stored refresh token when refresh_token is %s", async (_name, extra) => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("stored-refresh-token");
    mockPublicKey();
    const refresh = nock(BASE)
      .post("/oauth/token/new", (body: any) => body.grant_type === "refresh_token")
      .reply(200, ok({ access_token: "access-token-9", token_type: "bearer", expires_in: 3600, scope: "all", ...extra }));
    const api = nock(BASE, { reqheaders: { authorization: "Bearer access-token-9" } })
      .get("/api/v1/message/count")
      .reply(200, ok(3));

    expect(await new Client(USERNAME, PASSWORD, provider).getMessagesCount()).toBe(3);

    expect(refresh.isDone()).toBe(true);
    expect(api.isDone()).toBe(true);
    expect(provider.getRefreshToken()).toBe("stored-refresh-token");
  });
});

describe("base URL with many trailing slashes", () => {
  it.each(["https://custom.test", "https://custom.test/", "https://custom.test///", "https://custom.test/////"])(
    "sends auth and data calls for %s to single-slash paths",
    async (baseUrl) => {
      const auth = mockAuth({}, "https://custom.test");
      const paths = recordPaths("https://custom.test");

      await new Client(USERNAME, PASSWORD, undefined, baseUrl).getMessagesCount();

      expect(auth.scope.isDone()).toBe(true);
      expect(paths).toEqual(["/api/v1/message/count"]);
      expect(nock.pendingMocks().filter((m: string) => !m.includes("/api/"))).toEqual([]);
    }
  );
});
