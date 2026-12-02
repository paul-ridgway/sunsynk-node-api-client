import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { Client } from "../src/client";
import { ApiError, AuthenticationError } from "../src/errors";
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

interface TokenEndpoint {
  /** One "<grant_type>:<refresh_token>" entry per token request received. */
  grants: string[];
  keyFetches: number;
}

/**
 * Mocks any number of public key fetches and token grants and counts them. Token reply N issues
 * access-token-rN / refresh-token-rN. Public key replies are held back until `holdKeyUntil`
 * settles, which keeps a token update in flight for as long as a test needs.
 */
function mockRotatingTokenEndpoint(holdKeyUntil: Promise<void> = Promise.resolve()): TokenEndpoint {
  const endpoint: TokenEndpoint = { grants: [], keyFetches: 0 };
  nock(BASE)
    .persist()
    .get("/anonymous/publicKey")
    .query(true)
    .reply(200, async () => {
      endpoint.keyFetches++;
      await holdKeyUntil;
      return ok(PUBLIC_KEY);
    });
  let replies = 0;
  nock(BASE)
    .persist()
    .post("/oauth/token/new", (body: any) => {
      // nock also evaluates this matcher, with no body, for GET requests on the same host.
      if (body?.grant_type) {
        endpoint.grants.push(`${body.grant_type}:${body.refresh_token}`);
      }
      return true;
    })
    .reply(200, () => {
      const n = ++replies;
      return tokenResponse({ access_token: `access-token-r${n}`, refresh_token: `refresh-token-r${n}` });
    });
  return endpoint;
}

/** Counts calls to the client's (private) updateTokens without changing what it does. */
function countTokenUpdates(client: Client): { calls: number } {
  const counter = { calls: 0 };
  const original = (client as any).updateTokens.bind(client);
  (client as any).updateTokens = () => {
    counter.calls++;
    return original();
  };
  return counter;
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

  it("keeps the full 60 second buffer for a one-hour token", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 3600 });
    expect((client as any)._expiryBufferMs).toBe(60_000);
  });

  it.each([
    [60, 30_000],
    [10, 5_000],
    [120, 60_000],
    [121, 60_000],
    [1, 500],
  ])("uses a buffer of min(60 s, half the lifetime) for expires_in %i", async (expiresIn, bufferMs) => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: expiresIn });
    const boundary = T0 + expiresIn * 1000 - bufferMs;

    expect((client as any)._accessTokenExpiresAt).toEqual(new Date(T0 + expiresIn * 1000));
    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(boundary - 1);
    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(boundary);
    expect((client as any).isTokenExpired()).toBe(true);
    vi.setSystemTime(T0 + expiresIn * 1000);
    expect((client as any).isTokenExpired()).toBe(true);
  });

  it("treats a 60-second token as valid for exactly its first 30 seconds", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 60 });

    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 29_999);
    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 30_000);
    expect((client as any).isTokenExpired()).toBe(true);
  });

  it("treats a 10-second token as valid for exactly its first 5 seconds", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 10 });

    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 4_999);
    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 5_000);
    expect((client as any).isTokenExpired()).toBe(true);
  });

  it("treats a token with expires_in 0 as expired immediately", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 0 });
    expect((client as any).isTokenExpired()).toBe(true);
  });

  it("recomputes the buffer for every token, in both directions", async () => {
    freezeTimeAt(T0);
    const client = await authenticatedClient(undefined, { expires_in: 3600 });

    mockRefreshGrant({ access_token: "access-token-2", expires_in: 10 });
    await (client as any).updateTokens();
    vi.setSystemTime(T0 + 4_999);
    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 5_000);
    expect((client as any).isTokenExpired()).toBe(true);

    mockRefreshGrant({ access_token: "access-token-3", expires_in: 3600 });
    await (client as any).updateTokens();
    vi.setSystemTime(T0 + 5_000 + 3540_000 - 1);
    expect((client as any).isTokenExpired()).toBe(false);
    vi.setSystemTime(T0 + 5_000 + 3540_000);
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

  it("reuses a 30-second token for its first 15 seconds and refreshes after that", async () => {
    freezeTimeAt(T0);
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider, { expires_in: 30 });
    const unusedKeyFetch = mockPublicKey();

    const first = mockApi("access-token-1");
    expect(await client.getMessagesCount()).toBe(7);
    vi.setSystemTime(T0 + 14_999);
    const second = mockApi("access-token-1", 200, ok(8));
    expect(await client.getMessagesCount()).toBe(8);
    expect(first.isDone()).toBe(true);
    expect(second.isDone()).toBe(true);
    expect(unusedKeyFetch.isDone()).toBe(false);
    nock.cleanAll();

    vi.setSystemTime(T0 + 15_000);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2", expires_in: 30 });
    const third = mockApi("access-token-2", 200, ok(9));
    expect(await client.getMessagesCount()).toBe(9);

    expect(refresh.body.refresh_token).toBe("refresh-token-1");
    expect(third.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-2"]);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("authenticates every request on the instance, with no exemption based on the URL", async () => {
    const client = new Client(USERNAME, PASSWORD);
    const axiosInstance = (client as any)._client;
    mockPasswordGrant({ access_token: "access-token-1" });
    const scope = nock(BASE, { reqheaders: { authorization: "Bearer access-token-1" } })
      .get("/api/v1/plant/oauth/token/eventCount")
      .reply(200, ok("a"))
      .get("/api/v1/anonymous/publicKey")
      .reply(200, ok("b"));

    // A string forced through the numeric id type must not switch authentication off.
    expect(await client.getEventCount("oauth/token" as any)).toBe("a");
    expect((await axiosInstance.get("/api/v1/anonymous/publicKey")).data.data).toBe("b");
    expect(scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("rejects with the authentication error and never sends the API request when no token can be obtained", async () => {
    const client = new Client();
    const api = nock(BASE).get(API_PATH).reply(200, ok(7));

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
    expect(api.isDone()).toBe(false);
  });

  it("shares one token exchange between concurrent calls while unauthenticated", async () => {
    const provider = new RecordingProvider();
    const client = new Client(USERNAME, PASSWORD, provider);
    const updates = countTokenUpdates(client);
    const endpoint = mockRotatingTokenEndpoint();
    const api = nock(BASE, { reqheaders: { authorization: "Bearer access-token-r1" } })
      .get(API_PATH)
      .times(3)
      .reply(200, ok(7));

    const results = await Promise.all([client.getMessagesCount(), client.getMessagesCount(), client.getMessagesCount()]);

    expect(results).toEqual([7, 7, 7]);
    expect(updates.calls).toBe(3);
    expect(endpoint.keyFetches).toBe(1);
    expect(endpoint.grants).toEqual(["password:undefined"]);
    expect(provider.sets).toEqual(["refresh-token-r1"]);
    expect(api.isDone()).toBe(true);
  });

  it("shares one refresh between concurrent calls when the token has expired, sending the refresh token once", async () => {
    freezeTimeAt(T0);
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    vi.setSystemTime(T0 + 3600_000);

    const updates = countTokenUpdates(client);
    const endpoint = mockRotatingTokenEndpoint();
    const api = nock(BASE, { reqheaders: { authorization: "Bearer access-token-r1" } })
      .get(API_PATH)
      .times(3)
      .reply(200, ok(7));

    const results = await Promise.all([client.getMessagesCount(), client.getMessagesCount(), client.getMessagesCount()]);

    expect(results).toEqual([7, 7, 7]);
    expect(updates.calls).toBe(3);
    expect(endpoint.keyFetches).toBe(1);
    expect(endpoint.grants).toEqual(["refresh_token:refresh-token-1"]);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-r1"]);
    expect(api.isDone()).toBe(true);
  });

  it("rejects every concurrent call with the same error when the shared token exchange fails", async () => {
    const client = new Client(USERNAME, PASSWORD);
    let keyFetches = 0;
    nock(BASE)
      .persist()
      .get("/anonymous/publicKey")
      .query(true)
      .reply(403, () => {
        keyFetches++;
        return { code: 4003, msg: "Forbidden" };
      });
    const api = nock(BASE).get(API_PATH).reply(200, ok(7));

    const errors = await Promise.all([rejection(client.getMessagesCount()), rejection(client.getMessagesCount())]);

    expect(errors[0]).toBeInstanceOf(AuthenticationError);
    expect(errors[0].message).toBe("Forbidden");
    expect(errors[0].code).toBe(4003);
    expect(errors[0].status).toBe(403);
    expect(errors[1]).toBe(errors[0]);
    expect(keyFetches).toBe(1);
    expect(api.isDone()).toBe(false);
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

    await (client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token");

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

    await (client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token");

    expect(tokenCall.isDone()).toBe(true);
  });

  it("stores the new access token, expiry and refresh token", async () => {
    freezeTimeAt(T0);
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockRefreshGrant({ access_token: "access-token-9", refresh_token: "refresh-token-9", expires_in: 120 });

    await (client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token");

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

      await (client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token");

      expect(keyFetch.isDone()).toBe(true);
      expect(tokenCall.isDone()).toBe(true);
      expect(provider.sets).toEqual(["refresh-token-2"]);
    }
  );

  it("sends exactly the username and refresh token it is given", async () => {
    freezeTimeAt(T0);
    const client = new Client(undefined, undefined, new RecordingProvider("provider-refresh-token"));
    const refresh = mockRefreshGrant();

    await (client as any).getTokenWithRefreshToken("someone@example.com", "explicit-refresh-token");

    expect(refresh.body).toEqual({
      sign: expectedSign(T0),
      nonce: T0,
      username: "someone@example.com",
      grant_type: "refresh_token",
      refresh_token: "explicit-refresh-token",
      client_id: "csp-web",
      source: "sunsynk",
    });
  });

  it("uses the constructor's clientId as client_id", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"), undefined, "my-client");
    const refresh = mockRefreshGrant();

    await (client as any).updateTokens();

    expect(refresh.body.grant_type).toBe("refresh_token");
    expect(refresh.body.client_id).toBe("my-client");
  });

  it("throws AuthenticationError with the API message and code on success:false", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Invalid refresh token");
    expect(error.code).toBe(102);
    expect(error.status).toBeUndefined();
  });

  it("rejects a success:true response whose msg is not exactly Success", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(200, { ...tokenResponse(), msg: "OK" }));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("OK");
    expect(error.code).toBe(0);
    expect(error.status).toBeUndefined();
    expect((client as any)._accessToken).toBeUndefined();
  });

  it("rejects a success:false response even when its msg is Success", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    mockGrant("refresh_token", (i) => i.reply(200, { ...tokenResponse(), code: 7, success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Success");
    expect(error.code).toBe(7);
    expect((client as any)._accessToken).toBeUndefined();
    expect(provider.sets).toEqual([]);
  });

  it("falls back to a generic message when a failed response has no msg", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(200, { code: 500, success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Token refresh failed");
    expect(error.code).toBe(500);
    expect(error.status).toBeUndefined();
  });

  it("wraps an HTTP error carrying an API body using its msg and code", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(400, { code: 1001, msg: "Refresh token expired", success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Refresh token expired");
    expect(error.code).toBe(1001);
    expect(error.status).toBe(400);
  });

  it("preserves a body code of 0 on an HTTP error instead of substituting the status", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(400, { code: 0, msg: "Refresh token expired", success: false }));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Refresh token expired");
    expect(error.code).toBe(0);
    expect(error.status).toBe(400);
  });

  it("wraps an HTTP error without an API body using the axios message and HTTP status", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.reply(503));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Request failed with status code 503");
    expect(error.code).toBe(503);
    expect(error.status).toBe(503);
  });

  it("wraps an HTTP error from the public key fetch the same way", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    nock(BASE).get("/anonymous/publicKey").query(true).reply(500, { code: 9, msg: "Key service down" });

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Key service down");
    expect(error.code).toBe(9);
    expect(error.status).toBe(500);
  });

  it("rethrows network errors unwrapped", async () => {
    const client = new Client(USERNAME, PASSWORD, new RecordingProvider("stored-refresh-token"));
    mockGrant("refresh_token", (i) => i.replyWithError("socket hang up"));

    const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.message).toContain("socket hang up");
    expect(error.response).toBeUndefined();
  });

  describe("rejects a malformed token response and stores nothing when", () => {
    const full = tokenResponse({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const { access_token: _accessToken, ...withoutAccessToken } = full.data;
    const { expires_in: _expiresIn, ...withoutExpiresIn } = full.data;
    const malformed: Array<[string, object]> = [
      ["data is missing", { code: 0, msg: "Success", success: true }],
      ["data is null", { ...full, data: null }],
      ["access_token is missing", { ...full, data: withoutAccessToken }],
      ["access_token is empty", { ...full, data: { ...full.data, access_token: "" } }],
      ["access_token is not a string", { ...full, data: { ...full.data, access_token: 12345 } }],
      ["expires_in is missing", { ...full, data: withoutExpiresIn }],
      ["expires_in is a numeric string", { ...full, data: { ...full.data, expires_in: "3600" } }],
      ["expires_in is null", { ...full, data: { ...full.data, expires_in: null } }],
    ];

    it.each(malformed)("%s", async (_name, body) => {
      freezeTimeAt(T0);
      const provider = new RecordingProvider();
      const client = await authenticatedClient(provider);
      const refresh = mockGrant("refresh_token", (i) => i.reply(200, body));

      const error = await rejection((client as any).getTokenWithRefreshToken(USERNAME, "refresh-token-1"));

      expect(refresh.scope.isDone()).toBe(true);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("Malformed token response");
      expect(error.code).toBeUndefined();
      expect(error.status).toBeUndefined();
      expect((client as any)._accessToken).toBe("access-token-1");
      expect((client as any)._accessTokenExpiresAt).toEqual(new Date(T0 + 3600_000));
      expect(provider.sets).toEqual(["refresh-token-1"]);
    });
  });

  it("leaves the stored tokens untouched when the refresh fails", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));

    await rejection((client as any).getTokenWithRefreshToken(USERNAME, "stored-refresh-token"));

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
    const CLEARED = true;
    const KEPT = false;
    const failures: Array<[string, Responder, boolean]> = [
      ["returns success:false (refresh token cleared)", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }), CLEARED],
      ["returns an HTTP 400 (refresh token cleared)", (i) => i.reply(400, { code: 1001, msg: "Refresh token expired" }), CLEARED],
      ["returns an HTTP 401 (refresh token cleared)", (i) => i.reply(401, { code: 401, msg: "Unauthorized" }), CLEARED],
      ["returns an HTTP 499 without a body (refresh token cleared)", (i) => i.reply(499), CLEARED],
      ["returns a malformed token response (refresh token kept)", (i) => i.reply(200, { code: 0, msg: "Success", success: true }), KEPT],
      ["returns an empty JSON body (refresh token kept)", (i) => i.reply(200, "null", { "content-type": "application/json" }), KEPT],
      ["returns an HTTP 408 (refresh token kept)", (i) => i.reply(408), KEPT],
      ["returns an HTTP 429 (refresh token kept)", (i) => i.reply(429, { code: 429, msg: "Too many requests" }), KEPT],
      ["returns an HTTP 500 (refresh token kept)", (i) => i.reply(500, { code: 500, msg: "Server error" }), KEPT],
      ["returns an HTTP 500 with a non-5xx body code (refresh token kept)", (i) => i.reply(500, { code: 102, msg: "Server error" }), KEPT],
      ["returns an HTTP 503 without a body (refresh token kept)", (i) => i.reply(503), KEPT],
      ["hits a network error (refresh token kept)", (i) => i.replyWithError("connect ECONNREFUSED"), KEPT],
    ];

    it.each(failures)("%s", async (_name, respond, cleared) => {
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
      expect(provider.sets).toEqual(
        cleared ? ["refresh-token-1", "", "refresh-token-3"] : ["refresh-token-1", "refresh-token-3"]
      );
      expect(console.log).toHaveBeenCalledWith("[Sunsynk Client] Falling back to credential-based authentication...");
      expect(nock.pendingMocks()).toEqual([]);
    });
  });

  describe("falls back to credential auth when the public key fetch for the refresh", () => {
    const failures: Array<[string, Responder, string[]]> = [
      ["answers 500 (refresh token kept)", (i) => i.reply(500), ["refresh-token-3"]],
      // The refresh token was never sent, so a key fetch failure says nothing about it.
      ["answers 403 (refresh token kept)", (i) => i.reply(403, { code: 4003, msg: "Forbidden" }), ["refresh-token-3"]],
      ["returns no key (refresh token kept)", (i) => i.reply(200, ok(null)), ["refresh-token-3"]],
      ["hits a network error (refresh token kept)", (i) => i.replyWithError("connect ECONNREFUSED"), ["refresh-token-3"]],
    ];

    it.each(failures)("%s", async (_name, respond, expectedSets) => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, PASSWORD, provider);
      const failedKeyFetch = respond(nock(BASE).get("/anonymous/publicKey").query(true));
      const unusedRefresh = mockTokenPost("refresh_token", succeedWith({ access_token: "from-refresh" }));
      const login = mockPasswordGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
      const api = mockApi("access-token-3");

      expect(await client.getMessagesCount()).toBe(7);

      expect(failedKeyFetch.isDone()).toBe(true);
      expect(unusedRefresh.scope.isDone()).toBe(false);
      expect(login.scope.isDone()).toBe(true);
      expect(api.isDone()).toBe(true);
      expect(provider.sets).toEqual(expectedSets);
    });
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
    expect(error.status).toBe(403);
    expect(provider.sets).toEqual([]);
    expect(provider.peek()).toBe("stored-refresh-token");
  });

  describe("rethrows the refresh error itself when no password is set and the refresh", () => {
    it("is rejected with success:false, clearing the refresh token", async () => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, undefined, provider);
      const refresh = mockGrant("refresh_token", (i) => i.reply(200, { code: 102, msg: "Invalid refresh token", success: false }));
      const unusedKeyFetch = mockPublicKey();
      const api = nock(BASE).get(API_PATH).reply(200, ok(7));

      const error = await rejection(client.getMessagesCount());

      expect(refresh.scope.isDone()).toBe(true);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("Invalid refresh token");
      expect(error.code).toBe(102);
      expect(error.status).toBeUndefined();
      expect(provider.sets).toEqual([""]);
      expect(unusedKeyFetch.isDone()).toBe(false);
      expect(api.isDone()).toBe(false);
      expect(console.log).not.toHaveBeenCalledWith("[Sunsynk Client] Falling back to credential-based authentication...");
      expect(console.log).not.toHaveBeenCalledWith("[Sunsynk Client] Attempting authentication with credentials...");
    });

    it("is rejected with an HTTP 401, clearing the refresh token", async () => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, undefined, provider);
      mockGrant("refresh_token", (i) => i.reply(401, { code: 1002, msg: "Refresh token revoked" }));
      const unusedKeyFetch = mockPublicKey();
      const api = nock(BASE).get(API_PATH).reply(200, ok(7));

      const error = await rejection(client.getMessagesCount());

      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("Refresh token revoked");
      expect(error.code).toBe(1002);
      expect(error.status).toBe(401);
      expect(provider.sets).toEqual([""]);
      expect(unusedKeyFetch.isDone()).toBe(false);
      expect(api.isDone()).toBe(false);
    });

    it("gets a malformed token response, keeping the refresh token", async () => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, undefined, provider);
      mockGrant("refresh_token", (i) => i.reply(200, { code: 0, msg: "Success", success: true }));

      const error = await rejection((client as any).updateTokens());

      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("Malformed token response");
      expect(provider.sets).toEqual([]);
      expect((client as any)._accessToken).toBeUndefined();
    });

    it("gets an HTTP 503, keeping the refresh token", async () => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, undefined, provider);
      mockGrant("refresh_token", (i) => i.reply(503));
      const api = nock(BASE).get(API_PATH).reply(200, ok(7));

      const error = await rejection(client.getMessagesCount());

      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("Request failed with status code 503");
      expect(error.code).toBe(503);
      expect(error.status).toBe(503);
      expect(provider.sets).toEqual([]);
      expect(provider.peek()).toBe("stored-refresh-token");
      expect(api.isDone()).toBe(false);
    });

    it("hits a network error, keeping the refresh token", async () => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, undefined, provider);
      mockGrant("refresh_token", (i) => i.replyWithError("socket hang up"));
      const api = nock(BASE).get(API_PATH).reply(200, ok(7));

      const error = await rejection(client.getMessagesCount());

      expect(error).not.toBeInstanceOf(AuthenticationError);
      expect(error.message).toContain("socket hang up");
      expect(error.response).toBeUndefined();
      expect(provider.sets).toEqual([]);
      expect(provider.peek()).toBe("stored-refresh-token");
      expect(api.isDone()).toBe(false);
    });

    it("can use the kept refresh token on the next call", async () => {
      const provider = new RecordingProvider("stored-refresh-token");
      const client = new Client(USERNAME, undefined, provider);
      mockGrant("refresh_token", (i) => i.reply(503));
      await rejection(client.getMessagesCount());

      const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
      const api = mockApi("access-token-2");

      expect(await client.getMessagesCount()).toBe(7);
      expect(refresh.body.refresh_token).toBe("stored-refresh-token");
      expect(api.isDone()).toBe(true);
      expect(provider.sets).toEqual(["refresh-token-2"]);
    });
  });

  describe("after a failed token update", () => {
    it("clears the in-flight update so a later call starts a fresh one", async () => {
      const client = new Client(USERNAME, PASSWORD);
      nock(BASE).get("/anonymous/publicKey").query(true).reply(500, { code: 9, msg: "Key service down" });

      const failed = (client as any).updateTokens();
      expect((client as any)._tokenUpdate).toBe(failed);
      const error = await rejection(failed);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("Key service down");
      expect((client as any)._tokenUpdate).toBeUndefined();

      const login = mockPasswordGrant({ access_token: "access-token-2" });
      const api = mockApi("access-token-2");
      expect(await client.getMessagesCount()).toBe(7);
      expect(login.scope.isDone()).toBe(true);
      expect(api.isDone()).toBe(true);
      expect((client as any)._tokenUpdate).toBeUndefined();
    });

    it("lets a later API call authenticate after concurrent calls shared one failure", async () => {
      const provider = new RecordingProvider();
      const client = new Client(USERNAME, PASSWORD, provider);
      mockGrant("password", (i) => i.reply(200, { code: 103, msg: "Bad credentials", success: false }));

      const errors = await Promise.all([rejection(client.getMessagesCount()), rejection(client.getMessagesCount())]);
      expect(errors[0]).toBeInstanceOf(AuthenticationError);
      expect(errors[0].message).toBe("Bad credentials");
      expect(errors[1]).toBe(errors[0]);
      expect(nock.pendingMocks()).toEqual([]);

      const login = mockPasswordGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
      const api = mockApi("access-token-2");
      expect(await client.getMessagesCount()).toBe(7);
      expect(login.scope.isDone()).toBe(true);
      expect(api.isDone()).toBe(true);
      expect(provider.sets).toEqual(["refresh-token-2"]);
    });

    it("returns the same promise to concurrent callers and a new one afterwards", async () => {
      const client = new Client(USERNAME, PASSWORD);
      mockPasswordGrant();

      const first = (client as any).updateTokens();
      const second = (client as any).updateTokens();
      expect(second).toBe(first);
      await first;
      expect((client as any)._tokenUpdate).toBeUndefined();

      mockRefreshGrant({ access_token: "access-token-2" });
      const third = (client as any).updateTokens();
      expect(third).not.toBe(first);
      await third;
      expect((client as any)._accessToken).toBe("access-token-2");
    });
  });

  it("keeps the previous access token when re-authentication fails", async () => {
    const client = await authenticatedClient();
    mockGrant("refresh_token", (i) => i.reply(500));
    mockGrant("password", (i) => i.reply(500));

    await rejection((client as any).updateTokens());

    expect((client as any)._accessToken).toBe("access-token-1");
  });

  it("skips the refresh without a username, keeps the token and uses it once credentials are set", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(undefined, undefined, provider);
    const unusedKeyFetch = mockPublicKey();

    const first = await rejection(client.getMessagesCount());
    expect(first).toBeInstanceOf(AuthenticationError);
    expect(first.message).toBe("No credentials set");
    expect(first.code).toBeUndefined();
    expect(first.status).toBeUndefined();
    expect(unusedKeyFetch.isDone()).toBe(false);
    expect(provider.sets).toEqual([]);
    expect(console.log).not.toHaveBeenCalledWith("[Sunsynk Client] Attempting token refresh with refresh token...");
    expect(vi.mocked(console.error).mock.calls.map((call) => call[0])).toEqual(["[Sunsynk Client] API Error on unknown:"]);
    nock.cleanAll();

    client.setCredentials(USERNAME, PASSWORD);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    const api = mockApi("access-token-2");

    expect(await client.getMessagesCount()).toBe(7);
    expect(refresh.body.grant_type).toBe("refresh_token");
    expect(refresh.body.username).toBe(USERNAME);
    expect(refresh.body.refresh_token).toBe("stored-refresh-token");
    expect(api.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-2"]);
  });

  it("keeps a stored refresh token and makes no HTTP call when the client has no credentials", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(undefined, undefined, provider);
    const keyFetch = mockPublicKey();

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
    expect(provider.sets).toEqual([]);
    expect(provider.peek()).toBe("stored-refresh-token");
    expect(keyFetch.isDone()).toBe(false);
  });

  it("does not attempt a refresh with a password but no username, and reports incomplete credentials", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(undefined, PASSWORD, provider);
    const keyFetch = mockPublicKey();

    const error = await rejection((client as any).updateTokens());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.name).toBe("AuthenticationError");
    expect(error.message).toBe("No credentials set");
    expect(error.code).toBeUndefined();
    expect(keyFetch.isDone()).toBe(false);
    expect(provider.sets).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalledWith("[Sunsynk Client] Attempting token refresh with refresh token...");
  });

  it("keeps the refresh token on a malformed refresh response and logs in with credentials", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client(USERNAME, PASSWORD, provider);
    const { expires_in: _expiresIn, ...withoutExpiresIn } = tokenResponse({
      access_token: "access-token-3",
      refresh_token: "refresh-token-3",
    }).data;
    const refresh = mockGrant("refresh_token", (i) => i.reply(200, { ...tokenResponse(), data: withoutExpiresIn }));
    const login = mockPasswordGrant({ access_token: "access-token-4", refresh_token: "refresh-token-4" });

    await (client as any).updateTokens();

    expect(refresh.scope.isDone()).toBe(true);
    expect(login.scope.isDone()).toBe(true);
    expect((client as any)._accessToken).toBe("access-token-4");
    expect(provider.sets).toEqual(["refresh-token-4"]);
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] Failed to refresh token with refresh token:",
      "Malformed token response"
    );
  });

  it("treats an empty-string username like a missing one", async () => {
    const provider = new RecordingProvider("stored-refresh-token");
    const client = new Client("", PASSWORD, provider);
    const keyFetch = mockPublicKey();

    const error = await rejection((client as any).updateTokens());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
    expect(provider.sets).toEqual([]);
    expect(provider.peek()).toBe("stored-refresh-token");
    expect(keyFetch.isDone()).toBe(false);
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

  it("shares one refresh between concurrent 401s and replays each call once with the new token", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    const updates = countTokenUpdates(client);

    // The token update is held in flight (at its public key fetch) until both 401s have been
    // answered, so the second 401 is handled while the first one's update is still running.
    let unauthorized = 0;
    let releaseKey: () => void = () => {};
    const both401sAnswered = new Promise<void>((resolve) => {
      releaseKey = resolve;
    });
    const rejected = nock(BASE, { reqheaders: { authorization: "Bearer access-token-1" } })
      .get(API_PATH)
      .times(2)
      .reply(401, () => {
        if (++unauthorized === 2) {
          releaseKey();
        }
        return { code: 401, msg: "Unauthorized" };
      });
    const endpoint = mockRotatingTokenEndpoint(both401sAnswered);
    const retried = nock(BASE, { reqheaders: { authorization: "Bearer access-token-r1" } })
      .get(API_PATH)
      .times(2)
      .reply(200, ok(9));

    expect(await Promise.all([client.getMessagesCount(), client.getMessagesCount()])).toEqual([9, 9]);

    expect(rejected.isDone()).toBe(true);
    expect(retried.isDone()).toBe(true);
    expect(updates.calls).toBe(2);
    expect(endpoint.keyFetches).toBe(1);
    expect(endpoint.grants).toEqual(["refresh_token:refresh-token-1"]);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-r1"]);
  });

  it("replays with the current token, without a second refresh, when another call already replaced it", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    const refresh = mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });

    // While the request sent with access-token-1 is in flight, something else completes a token
    // update. Only then does the 401 for the stale token come back.
    const rejected = nock(BASE, { reqheaders: { authorization: "Bearer access-token-1" } })
      .get(API_PATH)
      .reply(401, async () => {
        await (client as any).updateTokens();
        return { code: 401, msg: "Unauthorized" };
      });
    const updates = countTokenUpdates(client);
    const unusedKeyFetch = mockPublicKey();
    const unusedSecondRefresh = mockTokenPost("refresh_token", succeedWith({ access_token: "access-token-3" }));
    const retried = mockApi("access-token-2", 200, ok(21));

    expect(await client.getMessagesCount()).toBe(21);

    expect(rejected.isDone()).toBe(true);
    expect(refresh.body.refresh_token).toBe("refresh-token-1");
    expect(retried.isDone()).toBe(true);
    // The only update is the one made on the other call's behalf inside the mock above.
    expect(updates.calls).toBe(1);
    expect(unusedKeyFetch.isDone()).toBe(false);
    expect(unusedSecondRefresh.scope.isDone()).toBe(false);
    expect((client as any)._accessToken).toBe("access-token-2");
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-2"]);
    expect(console.log).toHaveBeenCalledWith("[Sunsynk Client] Received 401 Unauthorized, attempting token refresh...");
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
    expect(error.status).toBe(401);
  });

  it("refreshes and replays exactly once, then rejects with the second 401", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    const updates = countTokenUpdates(client);

    const first = mockApi("access-token-1", 401, { code: 401, msg: "Unauthorized" });
    const replay = mockApi("access-token-r1", 401, { code: 401, msg: "Still unauthorized" });
    let furtherApiCalls = 0;
    nock(BASE)
      .persist()
      .get(API_PATH)
      .reply(401, () => {
        furtherApiCalls++;
        return { code: 401, msg: "Unexpected extra attempt" };
      });
    const endpoint = mockRotatingTokenEndpoint();

    const error = await rejection(client.getMessagesCount());

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.isAxiosError).toBe(true);
    expect(error.response.status).toBe(401);
    expect(error.response.data).toEqual({ code: 401, msg: "Still unauthorized" });
    expect(error.config.url).toBe(API_PATH);
    expect(first.isDone()).toBe(true);
    expect(replay.isDone()).toBe(true);
    expect(furtherApiCalls).toBe(0);
    expect(updates.calls).toBe(1);
    expect(endpoint.keyFetches).toBe(1);
    expect(endpoint.grants).toEqual(["refresh_token:refresh-token-1"]);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-r1"]);
    expect((client as any)._accessToken).toBe("access-token-r1");
  });

  it("gives every new call its own single retry after an earlier call exhausted its own", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    mockApi("access-token-1", 401);
    mockRefreshGrant({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockApi("access-token-2", 401);

    const first = await rejection(client.getMessagesCount());
    expect(first.response.status).toBe(401);
    expect(nock.pendingMocks()).toEqual([]);

    mockApi("access-token-2", 401);
    const refresh = mockRefreshGrant({ access_token: "access-token-3", refresh_token: "refresh-token-3" });
    const retried = mockApi("access-token-3", 200, ok(13));

    expect(await client.getMessagesCount()).toBe(13);
    expect(refresh.body.refresh_token).toBe("refresh-token-2");
    expect(retried.isDone()).toBe(true);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-2", "refresh-token-3"]);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("bounds the retry for concurrent calls too: one refresh, one replay each, both reject with 401", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    let apiCalls = 0;
    nock(BASE)
      .persist()
      .get(API_PATH)
      .reply(401, () => {
        apiCalls++;
        return { code: 401, msg: "Unauthorized" };
      });
    const endpoint = mockRotatingTokenEndpoint();

    const errors = await Promise.all([rejection(client.getMessagesCount()), rejection(client.getMessagesCount())]);

    expect(errors.map((error) => error.response?.status)).toEqual([401, 401]);
    expect(apiCalls).toBe(4);
    expect(endpoint.keyFetches).toBe(1);
    expect(endpoint.grants).toEqual(["refresh_token:refresh-token-1"]);
    expect(provider.sets).toEqual(["refresh-token-1", "refresh-token-r1"]);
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

  it("throws ApiError for a success:false body without re-authenticating", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    const api = mockApi("access-token-1", 200, { code: 401, msg: "Token invalid", success: false });
    const unusedKeyFetch = mockPublicKey();

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe("Token invalid");
    expect(error.code).toBe(401);
    expect(api.isDone()).toBe(true);
    expect(unusedKeyFetch.isDone()).toBe(false);
    expect((client as any)._accessToken).toBe("access-token-1");
    expect(provider.sets).toEqual(["refresh-token-1"]);
  });

  it("rejects with AuthenticationError, without retrying or replaying, when the login key fetch answers 401", async () => {
    const client = new Client(USERNAME, PASSWORD);
    const updates = countTokenUpdates(client);
    const failedKeyFetch = nock(BASE).get("/anonymous/publicKey").query(true).reply(401, { code: 401, msg: "Unauthorized" });
    const unusedKeyFetch = mockPublicKey();
    const unusedLogin = mockTokenPost("password", succeedWith({}));
    const api = nock(BASE).get(API_PATH).reply(200, ok(7));

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Unauthorized");
    expect(error.code).toBe(401);
    expect(error.status).toBe(401);
    expect(failedKeyFetch.isDone()).toBe(true);
    expect(updates.calls).toBe(1);
    expect(unusedKeyFetch.isDone()).toBe(false);
    expect(unusedLogin.scope.isDone()).toBe(false);
    expect(api.isDone()).toBe(false);
    expect(console.log).not.toHaveBeenCalledWith("[Sunsynk Client] Received 401 Unauthorized, attempting token refresh...");
  });

  it("does not retry when a 401 from the token endpoint fails the update triggered by an API 401", async () => {
    const provider = new RecordingProvider();
    const client = await authenticatedClient(provider);
    const updates = countTokenUpdates(client);
    let apiCalls = 0;
    nock(BASE)
      .persist()
      .get(API_PATH)
      .reply(401, () => {
        apiCalls++;
        return { code: 401, msg: "Unauthorized" };
      });
    mockGrant("refresh_token", (i) => i.reply(401, { code: 1001, msg: "Refresh token expired" }));
    mockGrant("password", (i) => i.reply(401, { code: 1002, msg: "Password changed" }));
    const unusedKeyFetch = mockPublicKey();

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Password changed");
    expect(error.status).toBe(401);
    expect(apiCalls).toBe(1);
    expect(updates.calls).toBe(1);
    expect(unusedKeyFetch.isDone()).toBe(false);
    expect(provider.sets).toEqual(["refresh-token-1", ""]);
  });
});
