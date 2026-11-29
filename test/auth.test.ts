import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { Client } from "../src/client";
import { AuthenticationError } from "../src/errors";
import { RefreshTokenProvider } from "../src/RefreshTokenProvider";
import {
  BASE,
  PASSWORD,
  PUBLIC_KEY,
  USERNAME,
  decryptPassword,
  md5,
  mockAuth,
  mockPublicKey,
  ok,
  setupHttpMocks,
  tokenResponse,
} from "./helpers";

setupHttpMocks();

const NOW = new Date("2026-01-15T12:00:00.000Z");
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

type Headers = Record<string, string>;

function headersOf(req: Request): Headers {
  const headers: Headers = {};
  req.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return headers;
}

interface Exchange {
  order: string[];
  publicKeyQuery?: Record<string, unknown>;
  publicKeyHeaders?: Headers;
  tokenBody?: any;
  tokenRawBody?: string;
  tokenHeaders?: Headers;
  apiHeaders?: Headers;
}

/** Mocks public key + token + GET /api/v1/message/count, recording everything sent. */
function mockFullExchange(base: string = BASE): Exchange {
  const seen: Exchange = { order: [] };

  nock(base)
    .get("/anonymous/publicKey")
    .query((query: Record<string, unknown>) => {
      seen.publicKeyQuery = query;
      return true;
    })
    .reply(200, (req: Request) => {
      seen.order.push("publicKey");
      seen.publicKeyHeaders = headersOf(req);
      return ok(PUBLIC_KEY);
    });

  nock(base)
    .post("/oauth/token/new")
    .reply(200, async (req: Request) => {
      seen.order.push("token");
      seen.tokenHeaders = headersOf(req);
      seen.tokenRawBody = await req.text();
      seen.tokenBody = JSON.parse(seen.tokenRawBody);
      return tokenResponse();
    });

  nock(base)
    .get("/api/v1/message/count")
    .reply(200, (req: Request) => {
      seen.order.push("api");
      seen.apiHeaders = headersOf(req);
      return ok(3);
    });

  return seen;
}

function mockTokenReply(status: number, body?: nock.Body): nock.Scope {
  mockPublicKey();
  return nock(BASE).post("/oauth/token/new").reply(status, body);
}

function mockApi(times: number = 1): nock.Scope {
  return nock(BASE).get("/api/v1/message/count").times(times).reply(200, ok(3));
}

async function failure(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject");
}

function recordingProvider(initial: string = "") {
  const calls: string[] = [];
  let token = initial;
  const provider: RefreshTokenProvider = {
    getRefreshToken: () => token,
    setRefreshToken: (value: string) => {
      calls.push(value);
      token = value;
    },
  };
  return { provider, calls };
}

/** Never retains a refresh token, so every authentication uses credentials. */
function forgetfulProvider(): RefreshTokenProvider {
  return { getRefreshToken: () => "", setRefreshToken: () => {} };
}

function freezeTime(at: Date = NOW) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
}

describe("credential authentication flow", () => {
  it("fetches the public key, then the token, then calls the API", async () => {
    const seen = mockFullExchange();

    const result = await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(result).toBe(3);
    expect(seen.order).toEqual(["publicKey", "token", "api"]);
    expect(nock.isDone()).toBe(true);
  });

  it("sends the access token as a Bearer header on the API call that follows", async () => {
    mockAuth({ access_token: "tok-abc" });
    const api = nock(BASE, { reqheaders: { authorization: "Bearer tok-abc" } })
      .get("/api/v1/message/count")
      .reply(200, ok(3));

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(api.isDone()).toBe(true);
  });

  it("reuses the token on a second call without re-authenticating", async () => {
    mockAuth({ access_token: "tok-abc" });
    const api = nock(BASE, { reqheaders: { authorization: "Bearer tok-abc" } })
      .get("/api/v1/message/count")
      .times(2)
      .reply(200, ok(3));
    const client = new Client(USERNAME, PASSWORD);

    await client.getMessagesCount();
    // No further auth interceptors exist: a second auth attempt would fail.
    await client.getMessagesCount();

    expect(api.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("uses a custom base URL without a trailing slash for both auth endpoints", async () => {
    const seen = mockFullExchange("https://custom.example.test");

    const client = new Client(USERNAME, PASSWORD, undefined, "https://custom.example.test");

    expect(await client.getMessagesCount()).toBe(3);
    expect(seen.order).toEqual(["publicKey", "token", "api"]);
    expect(nock.isDone()).toBe(true);
  });

  it("strips the trailing slash of a custom base URL for the auth endpoints", async () => {
    const seen = mockFullExchange("https://custom.example.test");

    const client = new Client(USERNAME, PASSWORD, undefined, "https://custom.example.test/");

    expect(await client.getMessagesCount()).toBe(3);
    expect(seen.order).toEqual(["publicKey", "token", "api"]);
    expect(nock.isDone()).toBe(true);
  });

  // Concern: there is no in-flight de-duplication, so parallel first calls each
  // run a complete credential exchange.
  it("authenticates once per concurrent call when no token is held yet", async () => {
    mockAuth({ access_token: "tok-a" });
    mockAuth({ access_token: "tok-b" });
    const api = mockApi(2);
    const client = new Client(USERNAME, PASSWORD);

    const results = await Promise.all([client.getMessagesCount(), client.getMessagesCount()]);

    expect(results).toEqual([3, 3]);
    expect(api.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });
});

describe("public key request", () => {
  it("sends source, a numeric nonce and the POWER_VIEW signature as query params", async () => {
    freezeTime();
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    const nonce = String(NOW.getTime());
    expect(seen.publicKeyQuery).toEqual({
      source: "sunsynk",
      nonce,
      sign: md5(`nonce=${nonce}&source=sunsynkPOWER_VIEW`),
    });
  });

  it("signs whatever nonce it sends", async () => {
    const seen = mockFullExchange();
    const before = Date.now();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    const nonce = seen.publicKeyQuery?.nonce as string;
    expect(nonce).toMatch(/^\d+$/);
    expect(Number(nonce)).toBeGreaterThanOrEqual(before);
    expect(Number(nonce)).toBeLessThanOrEqual(Date.now());
    expect(seen.publicKeyQuery?.sign).toBe(md5(`nonce=${nonce}&source=sunsynkPOWER_VIEW`));
  });

  it("carries no Authorization header", async () => {
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(seen.publicKeyHeaders).toBeDefined();
    expect(seen.publicKeyHeaders).not.toHaveProperty("authorization");
  });
});

describe("token request", () => {
  it("posts the expected body fields in the SPA's order", async () => {
    freezeTime();
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    const nonce = NOW.getTime();
    expect(Object.keys(seen.tokenBody)).toEqual([
      "sign",
      "nonce",
      "username",
      "password",
      "grant_type",
      "client_id",
      "source",
    ]);
    expect(seen.tokenBody).toEqual({
      sign: md5(`nonce=${nonce}&source=sunsynk${PUBLIC_KEY.substring(0, 10)}`),
      nonce,
      username: USERNAME,
      password: expect.any(String),
      grant_type: "password",
      client_id: "csp-web",
      source: "sunsynk",
    });
  });

  it("signs with the nonce it sends and the first 10 characters of the public key", async () => {
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    const { nonce, sign } = seen.tokenBody;
    expect(typeof nonce).toBe("number");
    expect(sign).toBe(md5(`nonce=${nonce}&source=sunsynk${PUBLIC_KEY.substring(0, 10)}`));
    expect(sign).not.toBe(md5(`nonce=${nonce}&source=sunsynkPOWER_VIEW`));
  });

  it("always sends client_id csp-web, ignoring the constructor's clientId", async () => {
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD, undefined, undefined, "my-client").getMessagesCount();

    expect(seen.tokenBody.client_id).toBe("csp-web");
  });

  it("sends browser-like JSON headers and no Authorization header", async () => {
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(seen.tokenHeaders).toMatchObject({
      "user-agent": USER_AGENT,
      accept: "application/json, text/plain, */*",
      "accept-language": "en-US,en;q=0.9",
      "content-type": "application/json",
    });
    expect(seen.tokenHeaders).not.toHaveProperty("authorization");
  });
});

describe("password encryption", () => {
  it("sends a base64 RSA ciphertext that decrypts to the password", async () => {
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    const encrypted: string = seen.tokenBody.password;
    expect(encrypted).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(encrypted, "base64")).toHaveLength(256);
    expect(decryptPassword(encrypted)).toBe(PASSWORD);
  });

  it("never sends the plaintext password", async () => {
    const seen = mockFullExchange();

    await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(seen.tokenBody.password).not.toBe(PASSWORD);
    expect(seen.tokenRawBody).not.toContain(PASSWORD);
    expect(JSON.stringify(seen.publicKeyQuery)).not.toContain(PASSWORD);
  });

  it.each([
    ["accented", "pässwörd-ñ-é"],
    ["CJK and emoji", "密码🔐パスワード"],
    ["JSON-special characters", 'p"a\\ss\n{word}'],
  ])("round-trips a password with %s", async (_label, password) => {
    const seen = mockFullExchange();

    await new Client(USERNAME, password).getMessagesCount();

    expect(decryptPassword(seen.tokenBody.password)).toBe(password);
    expect(seen.tokenRawBody).not.toContain(JSON.stringify(password).slice(1, -1));
  });

  it("produces a different ciphertext on each authentication", async () => {
    const first = mockFullExchange();
    await new Client(USERNAME, PASSWORD).getMessagesCount();
    const second = mockFullExchange();
    await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(first.tokenBody.password).not.toBe(second.tokenBody.password);
    expect(decryptPassword(second.tokenBody.password)).toBe(PASSWORD);
  });

  it("encryptPassword wraps the bare key in a PEM envelope", () => {
    const client = new Client(USERNAME, PASSWORD);

    const encrypted: string = (client as any).encryptPassword(PUBLIC_KEY, "direct");

    expect(decryptPassword(encrypted)).toBe("direct");
  });

  // Concern: a password longer than the RSA block allows (245 bytes for a
  // 2048-bit key) surfaces a raw OpenSSL error instead of an AuthenticationError.
  it("throws a non-AuthenticationError and sends no token request for an over-long password", async () => {
    const publicKey = mockPublicKey();
    const token = nock(BASE).post("/oauth/token/new").reply(200, tokenResponse());

    const error = await failure(new Client(USERNAME, "x".repeat(300)).getMessagesCount());

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(publicKey.isDone()).toBe(true);
    expect(token.isDone()).toBe(false);
  });
});

describe("token storage", () => {
  it("hands the refresh token to the RefreshTokenProvider", async () => {
    mockAuth({ refresh_token: "refresh-xyz" });
    mockApi();
    const { provider, calls } = recordingProvider();

    await new Client(USERNAME, PASSWORD, provider).getMessagesCount();

    expect(calls).toEqual(["refresh-xyz"]);
    expect(provider.getRefreshToken()).toBe("refresh-xyz");
  });

  it("hands the refresh token to a provider set via setRefreshTokenProvider", async () => {
    mockAuth({ refresh_token: "refresh-xyz" });
    mockApi();
    const original = recordingProvider();
    const replacement = recordingProvider();
    const client = new Client(USERNAME, PASSWORD, original.provider);
    client.setRefreshTokenProvider(replacement.provider);

    await client.getMessagesCount();

    expect(original.calls).toEqual([]);
    expect(replacement.calls).toEqual(["refresh-xyz"]);
  });

  it("stores the refresh token in the default provider", async () => {
    mockAuth({ refresh_token: "refresh-xyz" });
    mockApi();
    const client = new Client(USERNAME, PASSWORD);

    await client.getMessagesCount();

    expect((client as any)._refreshTokenProvider.getRefreshToken()).toBe("refresh-xyz");
  });

  it("stores the access token", async () => {
    mockAuth({ access_token: "tok-abc" });
    mockApi();
    const client = new Client(USERNAME, PASSWORD);

    await client.getMessagesCount();

    expect((client as any)._accessToken).toBe("tok-abc");
  });

  it.each([3600, 120, 86400])("computes expiry as now + expires_in (%i s)", async (expiresIn) => {
    freezeTime();
    mockAuth({ expires_in: expiresIn });
    mockApi();
    const client = new Client(USERNAME, PASSWORD);

    await client.getMessagesCount();

    const expiresAt: Date = (client as any)._accessTokenExpiresAt;
    expect(expiresAt).toBeInstanceOf(Date);
    expect(expiresAt.getTime()).toBe(NOW.getTime() + expiresIn * 1000);
  });

  it("keeps using the token until 60 seconds before expiry", async () => {
    freezeTime();
    mockAuth({ expires_in: 3600 });
    const api = mockApi(2);
    const client = new Client(USERNAME, PASSWORD);
    await client.getMessagesCount();

    vi.setSystemTime(NOW.getTime() + (3600 - 60) * 1000 - 1);
    await client.getMessagesCount();

    expect(api.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("re-authenticates with credentials exactly 60 seconds before expiry when no refresh token is held", async () => {
    freezeTime();
    mockAuth({ access_token: "tok-old", expires_in: 3600 });
    nock(BASE, { reqheaders: { authorization: "Bearer tok-old" } })
      .get("/api/v1/message/count")
      .reply(200, ok(1));
    const client = new Client(USERNAME, PASSWORD, forgetfulProvider());
    expect(await client.getMessagesCount()).toBe(1);

    const boundary = NOW.getTime() + (3600 - 60) * 1000;
    vi.setSystemTime(boundary);
    const seen = mockFullExchange();

    expect(await client.getMessagesCount()).toBe(3);
    expect(seen.order).toEqual(["publicKey", "token", "api"]);
    expect(seen.tokenBody.grant_type).toBe("password");
    expect(seen.tokenBody.nonce).toBe(boundary);
    expect(decryptPassword(seen.tokenBody.password)).toBe(PASSWORD);
    expect(seen.apiHeaders?.authorization).toBe("Bearer access-token-1");
    expect((client as any)._accessTokenExpiresAt.getTime()).toBe(boundary + 3600 * 1000);
    expect(nock.isDone()).toBe(true);
  });

  it("sends no Authorization header to the auth endpoints while holding an expired token", async () => {
    freezeTime();
    mockAuth({ access_token: "tok-old", expires_in: 3600 });
    mockApi();
    const client = new Client(USERNAME, PASSWORD, forgetfulProvider());
    await client.getMessagesCount();

    vi.setSystemTime(NOW.getTime() + 3600 * 1000);
    const seen = mockFullExchange();
    await client.getMessagesCount();

    expect(seen.publicKeyHeaders).toBeDefined();
    expect(seen.publicKeyHeaders).not.toHaveProperty("authorization");
    expect(seen.tokenHeaders).toBeDefined();
    expect(seen.tokenHeaders).not.toHaveProperty("authorization");
  });

  it("leaves no token behind when authentication fails", async () => {
    mockTokenReply(200, { code: 102, msg: "Invalid username or password", success: false });
    const { provider, calls } = recordingProvider();
    const client = new Client(USERNAME, PASSWORD, provider);

    await failure(client.getMessagesCount());

    expect((client as any)._accessToken).toBeUndefined();
    expect((client as any)._accessTokenExpiresAt).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("missing credentials", () => {
  it.each<[string, string | undefined, string | undefined]>([
    ["no constructor arguments", undefined, undefined],
    ["a missing password", USERNAME, undefined],
    ["a missing username", undefined, PASSWORD],
    ["an empty username", "", PASSWORD],
    ["an empty password", USERNAME, ""],
  ])("throws AuthenticationError('No credentials set') with %s", async (_label, username, password) => {
    const publicKey = mockPublicKey();

    const error = await failure(new Client(username, password).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.name).toBe("AuthenticationError");
    expect(error.message).toBe("No credentials set");
    expect(error.code).toBeUndefined();
    expect(publicKey.isDone()).toBe(false);
  });

  it("authenticates once setCredentials() is called after construction", async () => {
    const client = new Client();
    expect((await failure(client.getMessagesCount())).message).toBe("No credentials set");

    const seen = mockFullExchange();
    client.setCredentials("late@example.com", "late-password");

    expect(await client.getMessagesCount()).toBe(3);
    expect(seen.tokenBody.username).toBe("late@example.com");
    expect(decryptPassword(seen.tokenBody.password)).toBe("late-password");
  });

  it("uses the credentials from setCredentials() over the constructor's", async () => {
    const seen = mockFullExchange();
    const client = new Client(USERNAME, PASSWORD);
    client.setCredentials("other@example.com", "other-password");

    await client.getMessagesCount();

    expect(seen.tokenBody.username).toBe("other@example.com");
    expect(decryptPassword(seen.tokenBody.password)).toBe("other-password");
  });
});

describe("token endpoint rejects with HTTP 200", () => {
  it("throws AuthenticationError carrying msg and code when success is false", async () => {
    mockTokenReply(200, { code: 102, msg: "Invalid username or password", success: false });
    const api = mockApi();

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Invalid username or password");
    expect(error.code).toBe(102);
    expect(api.isDone()).toBe(false);
  });

  it("throws AuthenticationError when success is true but msg is not 'Success'", async () => {
    mockTokenReply(200, { ...tokenResponse(), msg: "Pending", code: 7 });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Pending");
    expect(error.code).toBe(7);
  });

  it("throws AuthenticationError('Success') when msg is 'Success' but success is false", async () => {
    mockTokenReply(200, { ...tokenResponse(), success: false, code: 9 });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Success");
    expect(error.code).toBe(9);
  });

  it("falls back to 'Authentication failed' when msg is empty", async () => {
    mockTokenReply(200, { code: 5, msg: "", success: false });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Authentication failed");
    expect(error.code).toBe(5);
  });

  it("leaves code undefined when the body has none", async () => {
    mockTokenReply(200, { msg: "Nope", success: false });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Nope");
    expect(error.code).toBeUndefined();
  });
});

describe("token endpoint returns a malformed success", () => {
  // Concern: the token payload is not validated. A success envelope without
  // `data` fails on property access with a TypeError, not an AuthenticationError.
  it("throws a TypeError and stores nothing when a success response has no data", async () => {
    const token = mockTokenReply(200, { code: 0, msg: "Success", success: true });
    const api = mockApi();
    const { provider, calls } = recordingProvider();
    const client = new Client(USERNAME, PASSWORD, provider);

    const error = await failure(client.getMessagesCount());

    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(token.isDone()).toBe(true);
    expect(api.isDone()).toBe(false);
    expect((client as any)._accessToken).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("token endpoint HTTP errors", () => {
  it.each([400, 401, 403, 500, 503])("maps %i with msg and code in the body to AuthenticationError", async (status) => {
    mockTokenReply(status, { code: 4242, msg: "Server says no", success: false });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Server says no");
    expect(error.code).toBe(4242);
  });

  it.each([400, 401, 500])("falls back to the axios message and HTTP status for %i with no body", async (status) => {
    mockTokenReply(status);

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe(`Request failed with status code ${status}`);
    expect(error.code).toBe(status);
  });

  it("falls back to the HTTP status when the body has msg but no code", async () => {
    mockTokenReply(400, { msg: "Bad request body" });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error.message).toBe("Bad request body");
    expect(error.code).toBe(400);
  });

  it("falls back to the axios message when the body has code but no msg", async () => {
    mockTokenReply(500, { code: 9001 });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error.message).toBe("Request failed with status code 500");
    expect(error.code).toBe(9001);
  });

  // Concern: `errorData?.code || status` treats a body code of 0 as absent.
  it("replaces a body code of 0 with the HTTP status", async () => {
    mockTokenReply(400, { code: 0, msg: "Zero code" });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error.message).toBe("Zero code");
    expect(error.code).toBe(400);
  });

  it("handles a non-JSON error body", async () => {
    mockTokenReply(502, "<html>Bad Gateway</html>");

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Request failed with status code 502");
    expect(error.code).toBe(502);
  });

  it("does not retry the token call after a 401", async () => {
    mockPublicKey();
    let tokenCalls = 0;
    nock(BASE)
      .post("/oauth/token/new")
      .times(5)
      .reply(401, () => {
        tokenCalls++;
        return { code: 401, msg: "Unauthorized" };
      });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Unauthorized");
    expect(tokenCalls).toBe(1);
  });

  it("can authenticate on a later call after an earlier failure", async () => {
    mockTokenReply(500, { code: 500, msg: "Temporarily broken" });
    const client = new Client(USERNAME, PASSWORD);
    expect((await failure(client.getMessagesCount())).message).toBe("Temporarily broken");

    mockAuth();
    mockApi();

    expect(await client.getMessagesCount()).toBe(3);
  });
});

describe("network-level failures", () => {
  it("propagates the original error from the token call, not an AuthenticationError", async () => {
    mockPublicKey();
    nock(BASE)
      .post("/oauth/token/new")
      .replyWithError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.isAxiosError).toBe(true);
    expect(error.message).toBe("socket hang up");
    expect(error.code).toBe("ECONNRESET");
    expect(error.response).toBeUndefined();
  });

  it("propagates the original error from the public key call", async () => {
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .replyWithError(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    const token = nock(BASE).post("/oauth/token/new").reply(200, tokenResponse());

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.isAxiosError).toBe(true);
    expect(error.code).toBe("ENOTFOUND");
    expect(token.isDone()).toBe(false);
  });
});

describe("public key fetch failures", () => {
  // Concern: getPublicKey() runs outside the try/catch in getTokenWithCredentials,
  // so its HTTP errors are not mapped to AuthenticationError like token errors are.
  it("surfaces an HTTP 500 as the raw axios error and never calls the token endpoint", async () => {
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .reply(500, { code: 500, msg: "Key service down" });
    const token = nock(BASE).post("/oauth/token/new").reply(200, tokenResponse());

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.isAxiosError).toBe(true);
    expect(error.response.status).toBe(500);
    expect(error.message).toBe("Request failed with status code 500");
    expect(token.isDone()).toBe(false);
  });

  // Concern: the response is not validated, so a missing key becomes the PEM
  // body "undefined" and fails inside OpenSSL with an unrelated-looking error.
  it("throws a non-AuthenticationError when the response carries no key", async () => {
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .reply(200, { code: 1, msg: "Invalid sign", success: false });
    const token = nock(BASE).post("/oauth/token/new").reply(200, tokenResponse());

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(token.isDone()).toBe(false);
  });

  it("throws a non-AuthenticationError when the key is not valid key material", async () => {
    nock(BASE).get("/anonymous/publicKey").query(true).reply(200, ok("not-a-real-key"));
    const token = nock(BASE).post("/oauth/token/new").reply(200, tokenResponse());

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(token.isDone()).toBe(false);
  });

  // Concern: a 401 from the public key fetch reaches the client's response
  // interceptor, which re-authenticates and then replays error.config. That
  // config belongs to the public key request, not the API call, so the caller
  // receives the public key as if it were the API result.
  it("returns the public key as the API result after a 401 on the first key fetch", async () => {
    let keyCalls = 0;
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .reply(401, () => {
        keyCalls++;
        return { code: 401, msg: "Unauthorized" };
      });
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .times(2)
      .reply(200, () => {
        keyCalls++;
        return ok(PUBLIC_KEY);
      });
    const token = nock(BASE).post("/oauth/token/new").reply(200, tokenResponse());
    const api = mockApi();

    const result = await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(result).toBe(PUBLIC_KEY);
    expect(keyCalls).toBe(3);
    expect(token.isDone()).toBe(true);
    expect(api.isDone()).toBe(false);
  });

  it("rejects with the second failure when the key fetch returns 401 twice", async () => {
    let keyCalls = 0;
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .times(5)
      .reply(401, () => {
        keyCalls++;
        return { code: 401, msg: "Unauthorized" };
      });

    const error = await failure(new Client(USERNAME, PASSWORD).getMessagesCount());

    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.response.status).toBe(401);
    expect(keyCalls).toBe(2);
  });
});
