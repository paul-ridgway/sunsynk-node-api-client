import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { Client } from "../src/client";
import { AuthenticationError } from "../src/errors";
import { DefaultRefreshTokenProvider, RefreshTokenProvider } from "../src/RefreshTokenProvider";
import {
  BASE,
  PASSWORD,
  PUBLIC_KEY,
  TokenOverrides,
  USERNAME,
  decryptPassword,
  md5,
  mockPublicKey,
  ok,
  setupHttpMocks,
  tokenResponse,
} from "./helpers";

setupHttpMocks();

const T0 = new Date("2026-01-01T00:00:00.000Z").getTime();
const API_PATH = "/api/v1/message/count";

type Grant = "password" | "refresh_token";
type Responder = (interceptor: nock.Interceptor) => nock.Scope;

interface CapturedGrant {
  body?: any;
  scope: nock.Scope;
}

class RecordingProvider implements RefreshTokenProvider {
  readonly sets: string[] = [];
  gets = 0;

  constructor(private token: string = "") {}

  getRefreshToken(): string {
    this.gets++;
    return this.token;
  }

  setRefreshToken(refreshToken: string): void {
    this.sets.push(refreshToken);
    this.token = refreshToken;
  }

  /** Reads the stored token without counting as a client read. */
  peek(): string {
    return this.token;
  }
}

/** Mocks one POST /oauth/token/new that only matches the given grant type. No public key mock. */
function mockTokenPost(grant: Grant, respond: Responder): CapturedGrant {
  const captured: CapturedGrant = { scope: nock(BASE) };
  captured.scope = respond(
    nock(BASE).post("/oauth/token/new", (body: any) => {
      if (body?.grant_type !== grant) {
        return false;
      }
      captured.body = body;
      return true;
    })
  );
  return captured;
}

/** Mocks one public key fetch plus one token call of the given grant type. */
function mockGrant(grant: Grant, respond: Responder): CapturedGrant {
  mockPublicKey();
  return mockTokenPost(grant, respond);
}

const succeedWith = (overrides: TokenOverrides): Responder => (i) => i.reply(200, tokenResponse(overrides));

function mockPasswordGrant(overrides: TokenOverrides = {}): CapturedGrant {
  return mockGrant("password", succeedWith(overrides));
}

function mockRefreshGrant(overrides: TokenOverrides = {}): CapturedGrant {
  return mockGrant("refresh_token", succeedWith(overrides));
}

/** Mocks one API call that only matches when sent with the given bearer token. */
function mockApi(token: string, status: number = 200, body: any = ok(7)): nock.Scope {
  return nock(BASE, { reqheaders: { authorization: `Bearer ${token}` } })
    .get(API_PATH)
    .reply(status, body);
}

/** A client that has already completed a credential login (access-token-1 / refresh-token-1 by default). */
async function authenticatedClient(
  provider: RefreshTokenProvider = new DefaultRefreshTokenProvider(),
  overrides: TokenOverrides = {}
): Promise<Client> {
  const login = mockPasswordGrant(overrides);
  const client = new Client(USERNAME, PASSWORD, provider);
  await (client as any).updateTokens();
  expect(login.scope.isDone()).toBe(true);
  return client;
}

/**
 * Mocks any number of public key fetches and token grants. Token replies are held back until
 * `concurrency` requests have arrived, so every concurrent caller has sent its request before the
 * first reply lands. Reply N issues access-token-rN / refresh-token-rN. Returns the grants received.
 */
function mockRotatingTokenEndpoint(concurrency: number): string[] {
  const sent: string[] = [];
  let release: () => void = () => {};
  const allArrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  nock(BASE).persist().get("/anonymous/publicKey").query(true).reply(200, ok(PUBLIC_KEY));
  let replies = 0;
  nock(BASE)
    .persist()
    .post("/oauth/token/new", (body: any) => {
      // nock also evaluates this matcher, with no body, for GET requests on the same host.
      if (body?.grant_type) {
        sent.push(`${body.grant_type}:${body.refresh_token}`);
        if (sent.length >= concurrency) {
          release();
        }
      }
      return true;
    })
    .reply(200, async () => {
      await allArrived;
      const n = ++replies;
      return tokenResponse({ access_token: `access-token-r${n}`, refresh_token: `refresh-token-r${n}` });
    });
  return sent;
}

function freezeTimeAt(ms: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

function expectedSign(nonce: number): string {
  return md5(`nonce=${nonce}&source=sunsynk${PUBLIC_KEY.substring(0, 10)}`);
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject");
}

describe("isTokenExpired", () => {
  it("is true when no token has ever been obtained", () => {
    const client = new Client(USERNAME, PASSWORD);
    expect((client as any).isTokenExpired()).toBe(true);
  });

  it("records the expiry as now + expires_in seconds", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 3600 });
    expect((client as any)._accessTokenExpiresAt).toEqual(new Date(T0 + 3600_000));
  });

  it("is false until 60 seconds before the real expiry", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 3600 });

    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 3540_000 - 1);
    expect((client as any).isTokenExpired()).toBe(false);
  });

  it("is true from exactly 60 seconds before the real expiry", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 3600 });

    vi.setSystemTime(T0 + 3540_000);
    expect((client as any).isTokenExpired()).toBe(true);
    vi.setSystemTime(T0 + 3600_000);
    expect((client as any).isTokenExpired()).toBe(true);
  });

  it("treats a token with expires_in of 60 seconds or less as expired immediately", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 60 });
    expect((client as any).isTokenExpired()).toBe(true);
  });
});

describe("request interceptor", () => {
  it("reuses the token without re-authenticating just inside the expiry buffer", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient();
    const unusedKeyFetch = mockPublicKey();
    const api = mockApi("access-token-1");

    vi.setSystemTime(T0 + 3540_000 - 1);

    expect(await client.getMessagesCount()).toBe(7);
    expect(api.isDone()).toBe(true);
    expect(unusedKeyFetch.isDone()).toBe(false);
  });

  it("refreshes before the request once the expiry buffer is reached", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient();
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const api = mockApi("access-token-2");

    vi.setSystemTime(T0 + 3540_000);

    expect(await client.getMessagesCount()).toBe(7);
    expect(refresh.scope.isDone()).toBe(true);
    expect(api.isDone()).toBe(true);
  });

  it("uses the refreshed token for later calls and measures expiry from the refresh", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient();
    const refresh = mockRefreshGrant({ access_token: "access-token-2", expires_in: 1000 });
    mockApi("access-token-2");
    vi.setSystemTime(T0 + 4000_000);
    await client.getMessagesCount();
    expect(refresh.scope.isDone()).toBe(true);

    expect((client as any)._accessTokenExpiresAt).toEqual(new Date(T0 + 5000_000));

    const second = mockApi("access-token-2", 200, ok(8));
    vi.setSystemTime(T0 + 4000_000 + 939_999);
    expect(await client.getMessagesCount()).toBe(8);
    expect(second.isDone()).toBe(true);
  });

  it("re-authenticates on every call when expires_in never exceeds the buffer", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 30 });

    const first = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2", expires_in: 30 });
    mockApi("access-token-2");
    await client.getMessagesCount();

    const second = mockRefreshGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3", expires_in: 30 });
    mockApi("access-token-3");
    await client.getMessagesCount();

    expect(first.body.refresh_token).toBe("refresh-token-1");
    expect(second.body.refresh_token).toBe("refresh-token-2");
  });

  it("does not attach a token or authenticate for the excluded auth URLs", async () => {
    const client = new Client();
    const axiosInstance = (client as any)._client;
    const scope = nock(BASE, { badheaders: ["authorization"] })
      .get("/anonymous/publicKey")
      .reply(200, ok("key"))
      .post("/oauth/token/new")
      .reply(200, ok("token"))
      .get("/oauth/token")
      .reply(200, ok("legacy"));

    expect((await axiosInstance.get("/anonymous/publicKey")).data.data).toBe("key");
    expect((await axiosInstance.post("/oauth/token/new", {})).data.data).toBe("token");
    expect((await axiosInstance.get("/oauth/token")).data.data).toBe("legacy");
    expect(scope.isDone()).toBe(true);
    expect((client as any)._accessToken).toBeUndefined();
  });

  it("rejects with the authentication error and never sends the API request when no token can be obtained", async () => {
    const client = new Client();
    const api = nock(BASE).get(API_PATH).reply(200, ok(7));

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
    expect(api.isDone()).toBe(false);
  });

  it("makes one full token exchange per concurrent call while unauthenticated", async () => {
    // Concern: there is no shared in-flight token promise, so N parallel calls log in N times.
    let keyFetches = 0;
    let tokenRequests = 0;
    nock(BASE)
      .persist()
      .get("/anonymous/publicKey")
      .query(true)
      .reply(200, () => {
        keyFetches++;
        return ok(PUBLIC_KEY);
      });
    nock(BASE)
      .persist()
      .post("/oauth/token/new")
      .reply(200, () => {
        tokenRequests++;
        return tokenResponse({ access_token: `access-token-${tokenRequests}` });
      });
    let apiCalls = 0;
    nock(BASE)
      .persist()
      .get(API_PATH)
      .reply(200, () => {
        apiCalls++;
        return ok(7);
      });

    const client = new Client(USERNAME, PASSWORD);
    const results = await Promise.all([client.getMessagesCount(), client.getMessagesCount(), client.getMessagesCount()]);

    expect(results).toEqual([7, 7, 7]);
    expect(keyFetches).toBe(3);
    expect(tokenRequests).toBe(3);
    expect(apiCalls).toBe(3);
  });

  it("sends the same refresh token once per concurrent call when the token has expired", async () => {
    // Concern: with rotating refresh tokens the second of these would be rejected by a real server.
    freezeTimeAt(T0);
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    vi.setSystemTime(T0 + 3600_000);

    const sentRefreshTokens = mockRotatingTokenEndpoint(2);
    const api = nock(BASE, { reqheaders: { authorization: /^Bearer access-token-r[12]$/ } })
      .get(API_PATH)
      .times(2)
      .reply(200, ok(7));

    expect(await Promise.all([client.getMessagesCount(), client.getMessagesCount()])).toEqual([7, 7]);

    expect(sentRefreshTokens).toEqual(["refresh_token:refresh-token-1", "refresh_token:refresh-token-1"]);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-r1", "refresh-token-r2"]);
    expect(api.isDone()).toBe(true);
  });

  it("logs whether it is obtaining a first token or refreshing an expired one", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient();
    const log = vi.mocked(console.log);
    expect(log).not.toHaveBeenCalledWith("[Sunsynk Client] Access token expired, refreshing...");

    const fresh = new Client(USERNAME, PASSWORD);
    mockPasswordGrant();
    mockApi("access-token-1");
    await fresh.getMessagesCount();
    expect(log).toHaveBeenCalledWith("[Sunsynk Client] No access token, obtaining new token...");
    expect(log).not.toHaveBeenCalledWith("[Sunsynk Client] Access token expired, refreshing...");

    log.mockClear();
    vi.setSystemTime(T0 + 3600_000);
    mockRefreshGrant({ access_token: "access-token-2" });
    mockApi("access-token-2");
    await client.getMessagesCount();
    expect(log).toHaveBeenCalledWith("[Sunsynk Client] Access token expired, refreshing...");
    expect(log).toHaveBeenCalledWith(`[Sunsynk Client] Token expired at ${new Date(T0 + 3600_000).toISOString()}`);
    expect(log).not.toHaveBeenCalledWith("[Sunsynk Client] No access token, obtaining new token...");
  });
});

describe("refresh grant (getTokenWithRefreshToken)", () => {
  it("posts the refresh grant with the stored refresh token and no password", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient();
    vi.setSystemTime(T0 + 3600_000);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockApi("access-token-2");

    await client.getMessagesCount();

    expect(refresh.body).toEqual({
      sign: expectedSign(T0 + 3600_000),
      nonce: T0 + 3600_000,
      username: USERNAME,
      grant_type: "refresh_token",
      refresh_token: "refresh-token-1",
      client_id: "csp-web",
      source: "sunsynk",
    });
    expect(refresh.body).not.toHaveProperty("password");
  });

  it("signs the public key fetch with the POWER_VIEW constant", async () => {
    freezeTimeAt(T0);
    const client = new Client(USERNAME, undefined, new RecordingProvider("stored-refresh-token"));
    const nonce = String(T0);
    const keyFetch = nock(BASE)
      .get("/anonymous/publicKey")
      .query({ source: "sunsynk", nonce, sign: md5(`nonce=${nonce}&source=sunsynkPOWER_VIEW`) })
      .reply(200, ok(PUBLIC_KEY));
    mockTokenPost("refresh_token", succeedWith({}));

    await (client as any).getTokenWithRefreshToken();

    expect(keyFetch.isDone()).toBe(true);
  });

  it("sends JSON with the browser-like headers", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockPublicKey();
    const tokenCall = nock(BASE, {
      reqheaders: {
        "content-type": "application/json",
        accept: "application/json, text/plain, */*",
        "accept-language": "en-US,en;q=0.9",
        "user-agent": /^Mozilla\/5\.0 .*Chrome\/120\.0\.0\.0/,
      },
      badheaders: ["authorization"],
    })
      .post("/oauth/token/new")
      .reply(200, tokenResponse());

    await (client as any).getTokenWithRefreshToken();

    expect(tokenCall.isDone()).toBe(true);
  });

  it("stores the new access token, expiry and refresh token", async () => {
    freezeTimeAt(T0);
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockRefreshGrant({ access_token: "access-token-9", refresh_token: "refresh-token-9", expires_in: 120 });

    await (client as any).getTokenWithRefreshToken();

    expect((client as any)._accessToken).toBe("access-token-9");
    expect((client as any)._accessTokenExpiresAt).toEqual(new Date(T0 + 120_000));
    expect(provider.sets).toEqual(["refresh-token-9"]);
  });

  it("uses a seeded refresh token in preference to credentials on the first call", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const api = mockApi("access-token-2");

    expect(await client.getMessagesCount()).toBe(7);

    expect(refresh.body.grant_type).toBe("refresh_token");
    expect(refresh.body.refresh_token).toBe("stored-refresh-token");
    expect(api.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-2"]);
  });

  it("works with a username and a stored refresh token but no password", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, undefined, provider);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockApi("access-token-2");

    expect(await client.getMessagesCount()).toBe(7);
    expect(refresh.body.username).toBe(USERNAME);
    expect(provider.peek()).toBe("refresh-token-2");
  });

  it.each(["https://custom.example.test", "https://custom.example.test/"])(
    "sends the key fetch and the grant to a custom base URL (%s) without a doubled slash",
    async (baseUrl) => {
      const host = "https://custom.example.test";
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, PASSWORD, provider, baseUrl);
      const keyFetch = mockPublicKey(host);
      const tokenCall = nock(host)
        .post("/oauth/token/new", (body: any) => body?.grant_type === "refresh_token")
        .reply(200, tokenResponse({ refresh_token: "refresh-token-2" }));

      await (client as any).getTokenWithRefreshToken();

      expect(keyFetch.isDone()).toBe(true);
      expect(tokenCall.isDone()).toBe(true);
      expect(provider.sets).toEqual(["refresh-token-2"]);
    }
  );

  it("throws AuthenticationError without any HTTP call when there is no username", async () => {
    const client = new Client(undefined, PASSWORD, new RecordingProvider("stored-refresh-token"));
    const keyFetch = mockPublicKey();

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.name).toBe("AuthenticationError");
    expect(error.message).toBe("Username is required to refresh the token");
    expect(error.code).toBeUndefined();
    expect(keyFetch.isDone()).toBe(false);
  });

  it("throws AuthenticationError with the API message and code on success:false", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Invalid refresh token");
    expect(error.code).toBe(102);
  });

  it("rejects a success:true response whose msg is not exactly Success", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(200, { ...tokenResponse(), msg: "OK" }));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("OK");
    expect(error.code).toBe(0);
    expect((client as any)._accessToken).toBeUndefined();
  });

  it("rejects a success:false response even when its msg is Success", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockGrant("refresh_token", (i) => i.reply(200, { ...tokenResponse(), code: 7, success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Success");
    expect(error.code).toBe(7);
    expect((client as any)._accessToken).toBeUndefined();
    expect(provider.sets).toEqual([]);
  });

  it("falls back to a generic message when a failed response has no msg", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(200, { code: 500, success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Token refresh failed");
    expect(error.code).toBe(500);
  });

  it("wraps an HTTP error carrying an API body using its msg and code", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(400, { code: 1001, msg: "Refresh token expired", success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Refresh token expired");
    expect(error.code).toBe(1001);
  });

  it("wraps an HTTP error without an API body using the axios message and HTTP status", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(503));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Request failed with status code 503");
    expect(error.code).toBe(503);
  });

  it("wraps an HTTP error from the public key fetch the same way", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    nock(BASE).get("/anonymous/publicKey").query(true).reply(500, { code: 9, msg: "Key service down" });

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Key service down");
    expect(error.code).toBe(9);
  });

  it("rethrows network errors unwrapped", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.replyWithError("socket hang up"));

    const error = await rejection((client as any).getTokenWithRefreshToken());

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain("socket hang up");
    expect(error.response).toBeUndefined();
  });

  it("leaves the stored tokens untouched when the refresh fails", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));

    await rejection((client as any).getTokenWithRefreshToken());

    expect((client as any)._accessToken).toBe("access-token-1");
    expect(provider.sets).toEqual(["refresh-token-1"]);
  });
});

describe("updateTokens", () => {
  it("goes straight to credential auth when the provider has no refresh token", async () => {
    const provider = new RecordingProvider();
    const client = new Client(USERNAME, PASSWORD, provider);
    const login = mockPasswordGrant({ access_token: "access-token-1", refresh_token: "refresh-token-1" });

    await (client as any).updateTokens();

    expect(login.body.grant_type).toBe("password");
    expect(login.body).not.toHaveProperty("refresh_token");
    expect(decryptPassword(login.body.password)).toBe(PASSWORD);
    expect(provider.sets).toEqual(["refresh-token-1"]);
    expect((client as any)._accessToken).toBe("access-token-1");
  });

  it("does not touch credentials when the refresh succeeds", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const unusedLogin = mockTokenPost("password", succeedWith({ access_token: "from-password" }));

    await (client as any).updateTokens();

    expect((client as any)._accessToken).toBe("access-token-2");
    expect(unusedLogin.scope.isDone()).toBe(false);
    expect(provider.sets).toEqual(["refresh-token-2"]);
  });

  describe("falls back to credential auth and still completes the API call when the refresh", () => {
    const failures: Array<[string, Responder]> = [
      ["returns success:false", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false })],
      ["returns an HTTP 500", (i) => i.reply(500, { code: 500, msg: "Server error" })],
      ["returns an HTTP 401", (i) => i.reply(401, { code: 401, msg: "Unauthorized" })],
      ["hits a network error", (i) => i.replyWithError("connect ECONNREFUSED")],
    ];

    it.each(failures)("%s", async (_name, respond) => {
      freezeTimeAt(T0);
      const provider = new RecordingProvider();
      const client = await authenticatedClient(provider);
      vi.setSystemTime(T0 + 3600_000);

      const refresh = mockGrant("refresh_token", respond);
      const login = mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
      const api = mockApi("access-token-3");

      expect(await client.getMessagesCount()).toBe(7);

      expect(refresh.body.refresh_token).toBe("refresh-token-1");
      expect(login.body.grant_type).toBe("password");
      expect(login.body.username).toBe(USERNAME);
      expect(decryptPassword(login.body.password)).toBe(PASSWORD);
      expect(api.isDone()).toBe(true);
      expect(provider.sets).toEqual(["refresh-token-1", "", "refresh-token-3"]);
      expect(nock.pendingMocks()).toEqual([]);
    });
  });

  it("falls back to credential auth when the public key fetch for the refresh fails", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    nock(BASE).get("/anonymous/publicKey").query(true).reply(500);
    const login = mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
    const api = mockApi("access-token-3");

    expect(await client.getMessagesCount()).toBe(7);

    expect(login.scope.isDone()).toBe(true);
    expect(api.isDone()).toBe(true);
    expect(provider.sets).toEqual(["", "refresh-token-3"]);
  });

  it("surfaces the credential error when both refresh and credential auth fail", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));
    mockGrant("password", (i) => i.reply(200, { code: 103, msg: "Bad credentials", success: false }));
    const api = nock(BASE).get(API_PATH).reply(200, ok(7));

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Bad credentials");
    expect(error.code).toBe(103);
    expect(provider.sets).toEqual([""]);
    expect(provider.peek()).toBe("");
    expect(api.isDone()).toBe(false);
  });

  it("surfaces an HTTP failure of the credential fallback as AuthenticationError", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockGrant("refresh_token", (i) => i.replyWithError("socket hang up"));
    mockGrant("password", (i) => i.reply(403, { code: 4003, msg: "Account locked" }));

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Account locked");
    expect(error.code).toBe(4003);
    expect(provider.sets).toEqual([""]);
  });

  it("keeps the previous access token when re-authentication fails", async () => {
    const client = await authenticatedClient();
    mockGrant("refresh_token", (i) => i.reply(500));
    mockGrant("password", (i) => i.reply(500));

    await rejection((client as any).updateTokens());

    expect((client as any)._accessToken).toBe("access-token-1");
  });

  it("logs the missing-username refresh failure, then falls back to credentials set later", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(undefined, undefined, provider);

    const first = await rejection(client.getMessagesCount());
    expect(first).toBeInstanceOf(AuthenticationError);
    expect(first.message).toBe("No credentials set");
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] Failed to refresh token with refresh token:",
      "Username is required to refresh the token"
    );

    client.setCredentials(USERNAME, PASSWORD);
    const login = mockPasswordGrant({ access_token: "access-token-1", refresh_token: "refresh-token-1" });
    const api = mockApi("access-token-1");

    expect(await client.getMessagesCount()).toBe(7);
    expect(login.body.grant_type).toBe("password");
    expect(api.isDone()).toBe(true);
    expect(provider.sets).toEqual(["", "refresh-token-1"]);
  });

  it("discards a stored refresh token without any HTTP call when the client has no credentials", async () => {
    // Concern: a still-valid persisted refresh token is wiped from the provider just because no
    // username was supplied, and the caller only sees "No credentials set".
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(undefined, undefined, provider);
    const keyFetch = mockPublicKey();

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
    expect(provider.sets).toEqual([""]);
    expect(provider.peek()).toBe("");
    expect(keyFetch.isDone()).toBe(false);
  });

  it("discards a successful refresh and logs in again when the token response has no expires_in", async () => {
    // Concern: without a numeric expires_in the expiry is an Invalid Date, and the success log line
    // calls toISOString() on it, which throws a RangeError after the tokens were already stored.
    // updateTokens treats that as a failed refresh: it wipes the new refresh token and does a
    // password login (which would throw the same RangeError if its response lacked expires_in too).
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    const refresh = mockGrant("refresh_token", (i) =>
      i.reply(200, tokenResponse({ access_token: "access-token-2", refresh_token: "refresh-token-2", expires_in: undefined }))
    );

    const direct = await rejection((client as any).getTokenWithRefreshToken());
    expect(direct).toBeInstanceOf(RangeError);
    expect(refresh.scope.isDone()).toBe(true);
    expect((client as any)._accessToken).toBe("access-token-2");
    expect(provider.sets).toEqual(["refresh-token-2"]);

    mockGrant("refresh_token", (i) =>
      i.reply(200, tokenResponse({ access_token: "access-token-3", refresh_token: "refresh-token-3", expires_in: undefined }))
    );
    const login = mockPasswordGrant({ access_token: "access-token-4", refresh_token: "refresh-token-4" });

    await (client as any).updateTokens();

    expect(login.scope.isDone()).toBe(true);
    expect((client as any)._accessToken).toBe("access-token-4");
    expect(provider.sets).toEqual(["refresh-token-2", "refresh-token-3", "", "refresh-token-4"]);
  });

  it("treats an empty-string username like a missing one", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client("", PASSWORD, provider);

    const error = await rejection((client as any).updateTokens());

    expect(error.message).toBe("No credentials set");
    expect(provider.sets).toEqual([""]);
  });
});

describe("refresh token providers", () => {
  it("defaults to an in-memory provider that receives the refresh token", async () => {
    const client = await authenticatedClient();
    const provider = (client as any)._refreshTokenProvider;

    expect(provider).toBeInstanceOf(DefaultRefreshTokenProvider);
    expect(provider.getRefreshToken()).toBe("refresh-token-1");
  });

  it("reads from and writes to a provider passed to the constructor", async () => {
    const provider = new RecordingProvider("ctor-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockApi("access-token-2");

    await client.getMessagesCount();

    expect(provider.gets).toBeGreaterThan(0);
    expect(refresh.body.refresh_token).toBe("ctor-refresh-token");
    expect(provider.sets).toEqual(["refresh-token-2"]);
  });

  it("reads from and writes to a provider swapped in with setRefreshTokenProvider", async () => {
    freezeTimeAt(T0);
    const original = new RecordingProvider();
    const client = await authenticatedClient(original);
    const replacement = new RecordingProvider("swapped-refresh-token");

    client.setRefreshTokenProvider(replacement);
    vi.setSystemTime(T0 + 3600_000);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockApi("access-token-2");

    expect(await client.getMessagesCount()).toBe(7);

    expect(refresh.body.refresh_token).toBe("swapped-refresh-token");
    expect(replacement.sets).toEqual(["refresh-token-2"]);
    expect(original.sets).toEqual(["refresh-token-1"]);
    expect(original.peek()).toBe("refresh-token-1");
  });

  it("clears only the swapped-in provider when its refresh token is rejected", async () => {
    const original = new RecordingProvider();
    const client = await authenticatedClient(original);
    const replacement = new RecordingProvider("swapped-refresh-token");
    client.setRefreshTokenProvider(replacement);

    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));
    mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });

    await (client as any).updateTokens();

    expect(replacement.sets).toEqual(["", "refresh-token-3"]);
    expect(original.sets).toEqual(["refresh-token-1"]);
  });

  it("switches to credential auth after swapping in an empty provider", async () => {
    const client = await authenticatedClient();
    const empty = new RecordingProvider();
    client.setRefreshTokenProvider(empty);
    const login = mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });

    await (client as any).updateTokens();

    expect(login.body.grant_type).toBe("password");
    expect(empty.sets).toEqual(["refresh-token-3"]);
  });
});

describe("response interceptor", () => {
  it("refreshes and retries once with the new token after a 401, returning the retried response", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    const rejected = mockApi("access-token-1", 401, { code: 401, msg: "Unauthorized" });
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const retried = mockApi("access-token-2", 200, ok(42));

    expect(await client.getMessagesCount()).toBe(42);

    expect(rejected.isDone()).toBe(true);
    expect(refresh.body.refresh_token).toBe("refresh-token-1");
    expect(retried.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-2"]);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("authenticates with credentials after a 401 when the provider holds no refresh token", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    provider.setRefreshToken("");
    mockApi("access-token-1", 401);
    const login = mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
    const retried = mockApi("access-token-3", 200, ok(5));

    expect(await client.getMessagesCount()).toBe(5);

    expect(login.body.grant_type).toBe("password");
    expect(retried.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "", "refresh-token-3"]);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("records the new expiry after a 401-triggered refresh", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient();
    vi.setSystemTime(T0 + 100_000);
    mockApi("access-token-1", 401);
    mockRefreshGrant({ access_token: "access-token-2", expires_in: 500 });
    mockApi("access-token-2");

    await client.getMessagesCount();

    expect((client as any)._accessTokenExpiresAt).toEqual(new Date(T0 + 600_000));
  });

  it("retries a 401 on the very first call after the initial login", async () => {
    const provider = new RecordingProvider();
    const client = new Client(USERNAME, PASSWORD, provider);
    const login = mockPasswordGrant({ access_token: "access-token-1", refresh_token: "refresh-token-1" });
    mockApi("access-token-1", 401);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const retried = mockApi("access-token-2", 200, ok(3));

    expect(await client.getMessagesCount()).toBe(3);

    expect(login.body.grant_type).toBe("password");
    expect(refresh.body.refresh_token).toBe("refresh-token-1");
    expect(retried.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-2"]);
  });

  it("refreshes once per concurrent 401, each sending the same refresh token", async () => {
    // Concern: same missing single-flight as in the request interceptor; with rotating refresh
    // tokens a real server would reject the second refresh.
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    nock(BASE, { reqheaders: { authorization: "Bearer access-token-1" } }).get(API_PATH).times(2).reply(401);
    const sentRefreshTokens = mockRotatingTokenEndpoint(2);
    const retried = nock(BASE, { reqheaders: { authorization: /^Bearer access-token-r[12]$/ } })
      .get(API_PATH)
      .times(2)
      .reply(200, ok(9));

    expect(await Promise.all([client.getMessagesCount(), client.getMessagesCount()])).toEqual([9, 9]);

    expect(sentRefreshTokens).toEqual(["refresh_token:refresh-token-1", "refresh_token:refresh-token-1"]);
    expect(retried.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-r1", "refresh-token-r2"]);
  });

  it("retries the same path and query string", async () => {
    const client = await authenticatedClient();
    nock(BASE).get("/api/v1/plants").query({ page: "2", limit: "5" }).reply(401);
    mockRefreshGrant({ access_token: "access-token-2" });
    const retried = nock(BASE, {
      reqheaders: {
        authorization: "Bearer access-token-2",
        accept: "application/json, text/plain, */*",
        "accept-language": "en-US,en;q=0.9",
        "user-agent": /^Mozilla\/5\.0 .*Chrome\/120\.0\.0\.0/,
      },
    })
      .get("/api/v1/plants")
      .query({ page: "2", limit: "5" })
      .reply(200, ok({ pageSize: 5, pageNumber: 2, total: 0, infos: [] }));

    expect(await client.getPlants(2, 5)).toEqual({ pageSize: 5, pageNumber: 2, total: 0, infos: [] });
    expect(retried.isDone()).toBe(true);
  });

  it("falls back to credentials when the refresh after a 401 fails, then retries", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    mockApi("access-token-1", 401);
    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));
    const login = mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
    const retried = mockApi("access-token-3", 200, ok(11));

    expect(await client.getMessagesCount()).toBe(11);

    expect(login.scope.isDone()).toBe(true);
    expect(retried.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "", "refresh-token-3"]);
  });

  it("surfaces the authentication error, not the 401, when re-authentication fails", async () => {
    const client = await authenticatedClient();
    mockApi("access-token-1", 401, { code: 401, msg: "Unauthorized" });
    mockGrant("refresh_token", (i) => i.reply(500));
    mockGrant("password", (i) => i.reply(401, { code: 1002, msg: "Password changed" }));

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Password changed");
    expect(error.code).toBe(1002);
  });

  it("keeps re-authenticating and retrying for as long as the API answers 401", async () => {
    // Concern: there is no retry cap. Every 401 triggers another token exchange and another retry,
    // so an endpoint that always answers 401 loops until authentication itself fails. The mocks
    // below allow exactly two refreshes and then fail the public key fetch to end the loop.
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);

    const attempts = ["access-token-1", "access-token-2", "access-token-3"].map((token) =>
      mockApi(token, 401, { code: 401, msg: "Unauthorized" })
    );
    mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockRefreshGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
    let failedKeyFetches = 0;
    nock(BASE)
      .persist()
      .get("/anonymous/publicKey")
      .query(true)
      .reply(503, () => {
        failedKeyFetches++;
        return "";
      });

    const error = await rejection(client.getMessagesCount());

    expect(attempts.map((attempt) => attempt.isDone())).toEqual([true, true, true]);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.response.status).toBe(503);
    expect(error.config.url).toBe(`${BASE}/anonymous/publicKey`);
    expect(failedKeyFetches).toBe(2);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-2", "refresh-token-3", ""]);
  });

  it.each([403, 500])("rejects a %i without refreshing or retrying", async (status) => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    let apiCalls = 0;
    nock(BASE)
      .persist()
      .get(API_PATH)
      .reply(status, () => {
        apiCalls++;
        return { code: status, msg: "Nope" };
      });
    const unusedKeyFetch = mockPublicKey();

    const error = await rejection(client.getMessagesCount());

    expect(error.isAxiosError).toBe(true);
    expect(error.response.status).toBe(status);
    expect(error.response.data).toEqual({ code: status, msg: "Nope" });
    expect(apiCalls).toBe(1);
    expect(unusedKeyFetch.isDone()).toBe(false);
    expect(provider.sets).toEqual(["refresh-token-1"]);
    expect((client as any)._accessToken).toBe("access-token-1");
  });

  it("rejects a network error without refreshing or retrying", async () => {
    const client = await authenticatedClient();
    nock(BASE).get(API_PATH).replyWithError("socket hang up");
    const unusedKeyFetch = mockPublicKey();

    const error = await rejection(client.getMessagesCount());

    expect(error.message).toContain("socket hang up");
    expect(error.response).toBeUndefined();
    expect(unusedKeyFetch.isDone()).toBe(false);
  });

  it("logs the failing URL, message and status", async () => {
    const client = await authenticatedClient();
    mockApi("access-token-1", 500, { msg: "boom" });

    await rejection(client.getMessagesCount());

    expect(console.error).toHaveBeenCalledWith(
      `[Sunsynk Client] API Error on ${API_PATH}:`,
      "Request failed with status code 500",
      500,
      JSON.stringify({ msg: "boom" }, null, 2)
    );
  });

  it("logs an authentication failure from the request interceptor against an unknown URL and rejects with it", async () => {
    const client = new Client();

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] API Error on unknown:",
      "No credentials set",
      undefined,
      undefined
    );
  });

  it("returns a success:false body untouched without re-authenticating", async () => {
    const client = await authenticatedClient();
    mockApi("access-token-1", 200, { code: 401, msg: "Token invalid", success: false });
    const unusedKeyFetch = mockPublicKey();

    expect(await client.getMessagesCount()).toBeUndefined();
    expect(unusedKeyFetch.isDone()).toBe(false);
  });

  it("replays the public key request as the API result when the login key fetch answers 401", async () => {
    // Concern: an auth failure thrown from the request interceptor reaches the response error
    // handler. When it is the raw 401 from the credential-path public key fetch, the handler
    // re-authenticates and then replays error.config, which is the public key request rather than
    // the caller's API request. The caller receives the public key and the API is never called.
    const client = new Client(USERNAME, PASSWORD);
    nock(BASE).get("/anonymous/publicKey").query(true).reply(401, { code: 401, msg: "Unauthorized" });
    const login = mockPasswordGrant();
    const replayedKeyFetch = nock(BASE, { badheaders: ["authorization"] })
      .get("/anonymous/publicKey")
      .query(true)
      .reply(200, ok("replayed-public-key"));
    const api = nock(BASE).get(API_PATH).reply(200, ok(7));

    expect(await client.getMessagesCount()).toBe("replayed-public-key");

    expect(login.scope.isDone()).toBe(true);
    expect(replayedKeyFetch.isDone()).toBe(true);
    expect(api.isDone()).toBe(false);
  });
});
