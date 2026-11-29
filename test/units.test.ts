import axios from "axios";
import nock from "nock";
import { inspect } from "util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/client";
import { AuthenticationError } from "../src/errors";
import * as index from "../src/index";
import { SunsynkApiClient } from "../src/index";
import { DefaultRefreshTokenProvider, RefreshTokenProvider } from "../src/RefreshTokenProvider";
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

const EXTRA_CONSOLE_METHODS = ["warn", "info", "debug"] as const;

// setupHttpMocks only spies on log and error; a secret written through another level must not go unseen.
beforeEach(() => {
  for (const method of EXTRA_CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

const BROWSER_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  accept: "application/json, text/plain, */*",
  "accept-language": "en-US,en;q=0.9",
};

const CUSTOM_HOST = "https://sunsynk.example.test";
const NOW = new Date("2026-01-15T12:00:00.000Z");

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, unknown>;
  body: any;
}

/**
 * Answers every GET/POST on a host (public key, token and data calls alike) and
 * records exactly what was requested, so URLs can be asserted rather than matched.
 */
function recordHost(host: string): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  const reply = async (request: Request): Promise<nock.ReplyFnResult> => {
    const url = new URL(request.url);
    // URL normalises nothing in the path, so "//" would survive into the recorded value.
    const uri = url.pathname + url.search;
    const text = await request.text();
    requests.push({
      method: request.method,
      path: uri,
      headers: Object.fromEntries(request.headers.entries()),
      body: text ? JSON.parse(text) : undefined,
    });
    if (uri.includes("anonymous/publicKey")) {
      return [200, ok(PUBLIC_KEY)];
    }
    if (uri.includes("oauth/token")) {
      return [200, tokenResponse()];
    }
    return [200, ok(7)];
  };
  nock(host).persist().get(/.*/).reply(reply);
  nock(host).persist().post(/.*/).reply(reply);
  return requests;
}

function expectedPublicKeyQuery(nonce: number): string {
  return `source=sunsynk&nonce=${nonce}&sign=${md5(`nonce=${nonce}&source=sunsynkPOWER_VIEW`)}`;
}

/**
 * Everything the client wrote to the console at any level, as one string. Non-string arguments
 * are rendered both as JSON and with util.inspect, so a secret nested in a logged object or
 * error (for example an AxiosError carrying request headers) is still visible.
 */
function loggedText(): string {
  const calls: unknown[][] = [
    ...vi.mocked(console.log).mock.calls,
    ...vi.mocked(console.error).mock.calls,
    ...EXTRA_CONSOLE_METHODS.flatMap((method) => vi.mocked(console[method]).mock.calls),
  ];
  return calls
    .map((args) =>
      args
        .map((arg) => (typeof arg === "string" ? arg : `${JSON.stringify(arg)} ${inspect(arg, { depth: 10 })}`))
        .join(" ")
    )
    .join("\n");
}

function freezeTime(at: Date = NOW) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
}

function mockMessagesCount(accessToken: string, value: number = 7, base: string = BASE): nock.Scope {
  return nock(base, { reqheaders: { authorization: `Bearer ${accessToken}` } })
    .get("/api/v1/message/count")
    .reply(200, ok(value));
}

describe("AuthenticationError", () => {
  it("is an Error and an AuthenticationError", () => {
    const error = new AuthenticationError("nope");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(Object.getPrototypeOf(error)).toBe(AuthenticationError.prototype);
  });

  it("sets name and message", () => {
    const error = new AuthenticationError("bad credentials");
    expect(error.name).toBe("AuthenticationError");
    expect(error.message).toBe("bad credentials");
    expect(String(error)).toBe("AuthenticationError: bad credentials");
  });

  it("leaves code undefined when omitted", () => {
    expect(new AuthenticationError("nope").code).toBeUndefined();
  });

  it("keeps the code it is given, including 0", () => {
    expect(new AuthenticationError("nope", 102).code).toBe(102);
    expect(new AuthenticationError("nope", 0).code).toBe(0);
  });

  it("has a stack trace pointing at the throw site", () => {
    const error = new AuthenticationError("nope");
    expect(typeof error.stack).toBe("string");
    expect(error.stack).toContain("units.test.ts");
  });

  it("can be caught and told apart from a plain Error", () => {
    const thrower = () => {
      throw new AuthenticationError("nope", 401);
    };
    expect(thrower).toThrow(AuthenticationError);
    expect(new Error("nope")).not.toBeInstanceOf(AuthenticationError);
  });
});

describe("DefaultRefreshTokenProvider", () => {
  it("returns an empty string before anything is set", () => {
    expect(new DefaultRefreshTokenProvider().getRefreshToken()).toBe("");
  });

  it("round-trips a value", () => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("refresh-abc");
    expect(provider.getRefreshToken()).toBe("refresh-abc");
  });

  it("overwrites the previous value", () => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("first");
    provider.setRefreshToken("second");
    expect(provider.getRefreshToken()).toBe("second");
  });

  it("is cleared by setting an empty string", () => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("refresh-abc");
    provider.setRefreshToken("");
    expect(provider.getRefreshToken()).toBe("");
  });

  it("keeps instances independent", () => {
    const first = new DefaultRefreshTokenProvider();
    const second = new DefaultRefreshTokenProvider();
    first.setRefreshToken("only-first");
    expect(first.getRefreshToken()).toBe("only-first");
    expect(second.getRefreshToken()).toBe("");
  });
});

describe("index exports", () => {
  it("exports SunsynkApiClient as the Client class", () => {
    expect(SunsynkApiClient).toBe(Client);
  });

  // Concern: AuthenticationError and DefaultRefreshTokenProvider are not re-exported, so package
  // consumers cannot use `instanceof AuthenticationError` without a deep import.
  it("exports nothing else at runtime", () => {
    expect(Object.keys(index)).toEqual(["SunsynkApiClient"]);
  });

  it("is constructible the same way and works end to end", async () => {
    const auth = mockAuth();
    const api = mockMessagesCount("access-token-1", 3);

    const client = new SunsynkApiClient(USERNAME, PASSWORD);
    expect(client).toBeInstanceOf(Client);
    expect(await client.getMessagesCount()).toBe(3);
    expect(auth.body.username).toBe(USERNAME);
    expect(api.isDone()).toBe(true);
  });
});

describe("constructor", () => {
  it("accepts no arguments", () => {
    expect(new Client()).toBeInstanceOf(Client);
  });

  it("makes no network calls and logs nothing at construction time", async () => {
    const unmatched = vi.fn();
    nock.emitter.on("no match", unmatched);
    const get = vi.spyOn(axios, "get");
    const post = vi.spyOn(axios, "post");
    const authScope = mockAuth();
    try {
      new Client(USERNAME, PASSWORD);
      new Client();
      await new Promise((resolve) => setImmediate(resolve));

      expect(get).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(unmatched).not.toHaveBeenCalled();
      expect(authScope.scope.isDone()).toBe(false);
      expect(nock.pendingMocks()).toHaveLength(2);
      expect(console.log).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
    } finally {
      nock.emitter.off("no match", unmatched);
    }
  });

  it("creates its axios instance with the default base URL and browser-like headers", () => {
    const create = vi.spyOn(axios, "create");
    new Client();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      baseURL: "https://api.sunsynk.net/",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Content-Type": "application/json",
      },
    });
  });

  it("starts with no tokens and a fresh DefaultRefreshTokenProvider", () => {
    const client = new Client(USERNAME, PASSWORD) as any;
    expect(client._accessToken).toBeUndefined();
    expect(client._accessTokenExpiresAt).toBeUndefined();
    expect(client._refreshTokenProvider).toBeInstanceOf(DefaultRefreshTokenProvider);
    expect(client._refreshTokenProvider.getRefreshToken()).toBe("");
  });

  it("falls back to the default provider when undefined is passed explicitly", () => {
    const client = new Client(USERNAME, PASSWORD, undefined) as any;
    expect(client._refreshTokenProvider).toBeInstanceOf(DefaultRefreshTokenProvider);
  });

  it("uses a refresh token provider passed to the constructor", async () => {
    const provider: RefreshTokenProvider = {
      getRefreshToken: vi.fn(() => ""),
      setRefreshToken: vi.fn(),
    };
    mockAuth({ refresh_token: "refresh-from-server" });
    mockMessagesCount("access-token-1");

    await new Client(USERNAME, PASSWORD, provider).getMessagesCount();

    expect(provider.getRefreshToken).toHaveBeenCalled();
    expect(provider.setRefreshToken).toHaveBeenCalledTimes(1);
    expect(provider.setRefreshToken).toHaveBeenCalledWith("refresh-from-server");
  });

  it("rejects with 'No credentials set' and makes no request when built without credentials", async () => {
    const unmatched = vi.fn();
    nock.emitter.on("no match", unmatched);
    try {
      const error = await new Client().getMessagesCount().catch((e) => e);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toBe("No credentials set");
      expect(error.code).toBeUndefined();
      expect(unmatched).not.toHaveBeenCalled();
    } finally {
      nock.emitter.off("no match", unmatched);
    }
  });

  it.each([
    ["username only", USERNAME, undefined],
    ["password only", undefined, PASSWORD],
    ["empty strings", "", ""],
  ])("rejects with 'No credentials set' when given %s", async (_label, username, password) => {
    const error = await new Client(username, password).getMessagesCount().catch((e) => e);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("No credentials set");
  });
});

describe("custom base URL", () => {
  it.each([
    ["with a trailing slash", `${CUSTOM_HOST}/`],
    ["without a trailing slash", CUSTOM_HOST],
  ])("%s sends auth and data calls to the custom host with single slashes", async (_label, baseUrl) => {
    freezeTime();
    const requests = recordHost(CUSTOM_HOST);

    const client = new Client(USERNAME, PASSWORD, undefined, baseUrl);
    expect(await client.getMessagesCount()).toBe(7);

    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /anonymous/publicKey?${expectedPublicKeyQuery(NOW.getTime())}`,
      "POST /oauth/token/new",
      "GET /api/v1/message/count",
    ]);
    for (const request of requests) {
      expect(request.headers.host).toBe("sunsynk.example.test");
    }
    expect(requests[2].headers.authorization).toBe("Bearer access-token-1");
    expect(requests[0].headers).not.toHaveProperty("authorization");
    expect(requests[1].headers).not.toHaveProperty("authorization");
    expect(requests[1].headers).toMatchObject({ ...BROWSER_HEADERS, "content-type": "application/json" });
    expect(requests[2].headers).toMatchObject(BROWSER_HEADERS);
    expect(requests[1].body).toEqual({
      sign: md5(`nonce=${NOW.getTime()}&source=sunsynk${PUBLIC_KEY.substring(0, 10)}`),
      nonce: NOW.getTime(),
      username: USERNAME,
      password: expect.any(String),
      grant_type: "password",
      client_id: "csp-web",
      source: "sunsynk",
    });
    expect(decryptPassword(requests[1].body.password)).toBe(PASSWORD);
  });

  it.each([
    ["with a trailing slash", `${CUSTOM_HOST}/`],
    ["without a trailing slash", CUSTOM_HOST],
  ])("%s keeps the query string of data endpoints intact", async (_label, baseUrl) => {
    const requests = recordHost(CUSTOM_HOST);

    const client = new Client(USERNAME, PASSWORD, undefined, baseUrl);
    await client.getPlants(2, 5);
    await client.getUser();

    expect(requests.slice(2).map((r) => r.path)).toEqual([
      "/api/v1/plants?page=2&limit=5",
      "/api/v1/user?lan=en",
    ]);
  });

  it.each([
    ["with a trailing slash", `${CUSTOM_HOST}/proxy/`],
    ["without a trailing slash", `${CUSTOM_HOST}/proxy`],
  ])("with a path prefix %s prefixes auth and data calls alike", async (_label, baseUrl) => {
    freezeTime();
    const requests = recordHost(CUSTOM_HOST);

    await new Client(USERNAME, PASSWORD, undefined, baseUrl).getMessagesCount();

    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /proxy/anonymous/publicKey?${expectedPublicKeyQuery(NOW.getTime())}`,
      "POST /proxy/oauth/token/new",
      "GET /proxy/api/v1/message/count",
    ]);
  });

  it("only strips one trailing slash for auth calls, while axios collapses two for data calls", async () => {
    const requests = recordHost(CUSTOM_HOST);

    await new Client(USERNAME, PASSWORD, undefined, `${CUSTOM_HOST}//`).getMessagesCount();

    expect(requests.map((r) => r.path.split("?")[0])).toEqual([
      "//anonymous/publicKey",
      "//oauth/token/new",
      "/api/v1/message/count",
    ]);
  });

  it("does not touch the default host", async () => {
    const defaultHost = recordHost(BASE);
    recordHost(CUSTOM_HOST);

    await new Client(USERNAME, PASSWORD, undefined, CUSTOM_HOST).getMessagesCount();

    expect(defaultHost).toEqual([]);
  });

  it("uses the same base URL for a refresh-token exchange", async () => {
    freezeTime();
    const requests = recordHost(CUSTOM_HOST);
    const client = new Client(USERNAME, PASSWORD, undefined, `${CUSTOM_HOST}/`);
    await client.getMessagesCount();

    const later = new Date(NOW.getTime() + 2 * 3600 * 1000);
    vi.setSystemTime(later);
    await client.getMessagesCount();

    expect(requests.slice(3).map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /anonymous/publicKey?${expectedPublicKeyQuery(later.getTime())}`,
      "POST /oauth/token/new",
      "GET /api/v1/message/count",
    ]);
    expect(requests[4].body.grant_type).toBe("refresh_token");
  });
});

describe("custom clientId", () => {
  const CLIENT_ID = "my-custom-client-id";

  it("is stored on the instance and defaults to 'api'", () => {
    expect((new Client() as any)._clientId).toBe("api");
    expect((new Client(USERNAME, PASSWORD, undefined, undefined, CLIENT_ID) as any)._clientId).toBe(CLIENT_ID);
  });

  // Concern: the clientId constructor argument is never read. Token requests always send the
  // hard-coded client_id "csp-web", so passing a clientId has no effect on any request.
  it("is not sent in any request; token requests always use client_id 'csp-web'", async () => {
    freezeTime();
    const requests = recordHost(BASE);
    const client = new Client(USERNAME, PASSWORD, undefined, undefined, CLIENT_ID);

    await client.getMessagesCount();
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 3600 * 1000));
    await client.getMessagesCount();

    const tokenRequests = requests.filter((r) => r.path === "/oauth/token/new");
    expect(tokenRequests.map((r) => r.body.grant_type)).toEqual(["password", "refresh_token"]);
    expect(tokenRequests.map((r) => r.body.client_id)).toEqual(["csp-web", "csp-web"]);
    expect(requests).toHaveLength(6);
    expect(JSON.stringify(requests)).not.toContain(CLIENT_ID);
  });
});

describe("setCredentials", () => {
  it("supplies credentials to a client built without any", async () => {
    const auth = mockAuth();
    mockMessagesCount("access-token-1");

    const client = new Client();
    client.setCredentials(USERNAME, PASSWORD);
    await client.getMessagesCount();

    expect(auth.body.username).toBe(USERNAME);
    expect(decryptPassword(auth.body.password)).toBe(PASSWORD);
  });

  it("replaces constructor credentials for the next password grant", async () => {
    const auth = mockAuth();
    mockMessagesCount("access-token-1");

    const client = new Client("old@example.com", "old password");
    client.setCredentials("new@example.com", "new password");
    await client.getMessagesCount();

    expect(auth.body.grant_type).toBe("password");
    expect(auth.body.username).toBe("new@example.com");
    expect(decryptPassword(auth.body.password)).toBe("new password");
  });

  it("does not discard the current access token", async () => {
    mockAuth();
    mockMessagesCount("access-token-1", 1);
    const second = mockMessagesCount("access-token-1", 2);

    const client = new Client(USERNAME, PASSWORD);
    await client.getMessagesCount();
    client.setCredentials("new@example.com", "new password");

    expect(await client.getMessagesCount()).toBe(2);
    expect(second.isDone()).toBe(true);
  });

  it("puts the new username in the next refresh-token request", async () => {
    freezeTime();
    mockAuth();
    mockMessagesCount("access-token-1");
    const client = new Client("old@example.com", "old password");
    await client.getMessagesCount();

    client.setCredentials("new@example.com", "new password");
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 3600 * 1000));
    const refresh = mockAuth({ access_token: "access-token-2", refresh_token: "refresh-token-2" });
    mockMessagesCount("access-token-2");
    await client.getMessagesCount();

    expect(refresh.body.grant_type).toBe("refresh_token");
    expect(refresh.body.username).toBe("new@example.com");
    expect(refresh.body.refresh_token).toBe("refresh-token-1");
    expect(refresh.body).not.toHaveProperty("password");
  });
});

describe("setRefreshTokenProvider", () => {
  it("replaces the provider used for the next token exchange", async () => {
    const original = new DefaultRefreshTokenProvider();
    const replacement = new DefaultRefreshTokenProvider();
    replacement.setRefreshToken("refresh-from-replacement");
    const client = new Client(USERNAME, PASSWORD, original);
    client.setRefreshTokenProvider(replacement);

    const auth = mockAuth({ refresh_token: "refresh-token-2" });
    const api = mockMessagesCount("access-token-1");
    await client.getMessagesCount();

    expect(auth.body.grant_type).toBe("refresh_token");
    expect(auth.body.refresh_token).toBe("refresh-from-replacement");
    expect(replacement.getRefreshToken()).toBe("refresh-token-2");
    expect(original.getRefreshToken()).toBe("");
    expect(api.isDone()).toBe(true);
  });
});

describe("instance isolation", () => {
  it("gives each client its own refresh token provider", () => {
    const first = new Client(USERNAME, PASSWORD) as any;
    const second = new Client(USERNAME, PASSWORD) as any;
    expect(first._refreshTokenProvider).not.toBe(second._refreshTokenProvider);
    expect(first._client).not.toBe(second._client);
  });

  it("does not share access or refresh tokens between clients", async () => {
    const first = new Client("first@example.com", "first password");
    const second = new Client("second@example.com", "second password");

    const firstAuth = mockAuth({ access_token: "access-first", refresh_token: "refresh-first" });
    const firstApi = mockMessagesCount("access-first", 1);
    expect(await first.getMessagesCount()).toBe(1);

    expect((second as any)._accessToken).toBeUndefined();
    expect((second as any)._refreshTokenProvider.getRefreshToken()).toBe("");

    const secondAuth = mockAuth({ access_token: "access-second", refresh_token: "refresh-second" });
    const secondApi = mockMessagesCount("access-second", 2);
    expect(await second.getMessagesCount()).toBe(2);

    expect(firstAuth.body.username).toBe("first@example.com");
    expect(secondAuth.body.grant_type).toBe("password");
    expect(secondAuth.body.username).toBe("second@example.com");
    expect(firstApi.isDone()).toBe(true);
    expect(secondApi.isDone()).toBe(true);

    expect((first as any)._accessToken).toBe("access-first");
    expect((first as any)._refreshTokenProvider.getRefreshToken()).toBe("refresh-first");
    expect((second as any)._accessToken).toBe("access-second");
    expect((second as any)._refreshTokenProvider.getRefreshToken()).toBe("refresh-second");
  });

  it("keeps using its own access token after another client authenticates", async () => {
    const first = new Client(USERNAME, PASSWORD);
    const second = new Client(USERNAME, PASSWORD);
    mockAuth({ access_token: "access-first" });
    mockMessagesCount("access-first");
    await first.getMessagesCount();
    mockAuth({ access_token: "access-second" });
    mockMessagesCount("access-second");
    await second.getMessagesCount();

    const again = mockMessagesCount("access-first", 9);
    expect(await first.getMessagesCount()).toBe(9);
    expect(again.isDone()).toBe(true);
  });

  it("shares a refresh token only when the same provider is passed to both clients", async () => {
    const shared = new DefaultRefreshTokenProvider();
    const first = new Client(USERNAME, PASSWORD, shared);
    const second = new Client(USERNAME, PASSWORD, shared);
    mockAuth({ access_token: "access-first", refresh_token: "refresh-shared" });
    mockMessagesCount("access-first");
    await first.getMessagesCount();

    const secondAuth = mockAuth({ access_token: "access-second", refresh_token: "refresh-shared-2" });
    mockMessagesCount("access-second");
    await second.getMessagesCount();

    expect(secondAuth.body.grant_type).toBe("refresh_token");
    expect(secondAuth.body.refresh_token).toBe("refresh-shared");
    expect(shared.getRefreshToken()).toBe("refresh-shared-2");
    expect((first as any)._accessToken).toBe("access-first");
  });
});

describe("console logging does not leak secrets", () => {
  const SECRET_PASSWORD = "s3cret-Pa55word!";

  function expectNoSecrets(text: string, secrets: string[]) {
    for (const secret of secrets) {
      expect(secret).toEqual(expect.any(String));
      expect(secret.length).toBeGreaterThan(0);
      expect(text).not.toContain(secret);
    }
  }

  it("would see a secret nested in a logged object or written at another level", () => {
    console.warn("token", { headers: { Authorization: "Bearer NESTED-SECRET" } });
    console.debug(new Error("DEBUG-SECRET"));
    expect(loggedText()).toContain("NESTED-SECRET");
    expect(loggedText()).toContain("DEBUG-SECRET");
  });

  it("logs no password or token values through a successful authentication", async () => {
    const auth = mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    mockMessagesCount("ACCESS-SECRET-1");

    await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount();

    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] No access token, obtaining new token...");
    expect(text).toContain("[Sunsynk Client] Attempting authentication with credentials...");
    expect(text).toContain("[Sunsynk Client] New access token obtained, expires in 3600s at ");
    expect(text).toContain("[Sunsynk Client] Successfully authenticated with credentials");
    expect(console.error).not.toHaveBeenCalled();
    expectNoSecrets(text, [SECRET_PASSWORD, "ACCESS-SECRET-1", "REFRESH-SECRET-1", auth.body.password, PUBLIC_KEY]);
  });

  it("logs no password through an authentication the API rejects", async () => {
    mockPublicKey();
    let tokenBody: any;
    nock(BASE)
      .post("/oauth/token/new", (body: any) => {
        tokenBody = body;
        return true;
      })
      .reply(200, { code: 102, msg: "Invalid username or password", success: false });

    const error = await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Invalid username or password");
    expect(error.code).toBe(102);
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Attempting authentication with credentials...");
    expect(text).toContain("[Sunsynk Client] API Error on unknown: Invalid username or password");
    expect(text).not.toContain("Successfully authenticated");
    expect(decryptPassword(tokenBody.password)).toBe(SECRET_PASSWORD);
    expectNoSecrets(text, [SECRET_PASSWORD, tokenBody.password]);
  });

  it("logs no password through an authentication that fails with an HTTP error", async () => {
    mockPublicKey();
    let tokenBody: any;
    nock(BASE)
      .post("/oauth/token/new", (body: any) => {
        tokenBody = body;
        return true;
      })
      .reply(403, { code: 403, msg: "Forbidden", success: false });

    const error = await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Forbidden");
    expect(error.code).toBe(403);
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] API Error on unknown: Forbidden");
    expect(decryptPassword(tokenBody.password)).toBe(SECRET_PASSWORD);
    expectNoSecrets(text, [SECRET_PASSWORD, tokenBody.password]);
  });

  it("logs no token values through a refresh", async () => {
    freezeTime();
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    mockMessagesCount("ACCESS-SECRET-1");
    const client = new Client(USERNAME, SECRET_PASSWORD);
    await client.getMessagesCount();

    vi.setSystemTime(new Date(NOW.getTime() + 2 * 3600 * 1000));
    const refresh = mockAuth({ access_token: "ACCESS-SECRET-2", refresh_token: "REFRESH-SECRET-2" });
    mockMessagesCount("ACCESS-SECRET-2");
    await client.getMessagesCount();

    expect(refresh.body.refresh_token).toBe("REFRESH-SECRET-1");
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Token expired at 2026-01-15T13:00:00.000Z");
    expect(text).toContain("[Sunsynk Client] Access token expired, refreshing...");
    expect(text).toContain("[Sunsynk Client] Attempting token refresh with refresh token...");
    expect(text).toContain("[Sunsynk Client] Token refreshed successfully, expires in 3600s at 2026-01-15T15:00:00.000Z");
    expect(text).toContain("[Sunsynk Client] Successfully refreshed token using refresh token");
    expect(console.error).not.toHaveBeenCalled();
    expectNoSecrets(text, [
      SECRET_PASSWORD,
      "ACCESS-SECRET-1",
      "REFRESH-SECRET-1",
      "ACCESS-SECRET-2",
      "REFRESH-SECRET-2",
    ]);
  });

  it("logs no secrets when a refresh fails and it falls back to credentials", async () => {
    freezeTime();
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    mockMessagesCount("ACCESS-SECRET-1");
    const client = new Client(USERNAME, SECRET_PASSWORD);
    await client.getMessagesCount();

    vi.setSystemTime(new Date(NOW.getTime() + 2 * 3600 * 1000));
    mockPublicKey();
    nock(BASE)
      .post("/oauth/token/new", (body: any) => body.grant_type === "refresh_token")
      .reply(200, { code: 103, msg: "Refresh token expired", success: false });
    const fallback = mockAuth({ access_token: "ACCESS-SECRET-3", refresh_token: "REFRESH-SECRET-3" });
    mockMessagesCount("ACCESS-SECRET-3");
    await client.getMessagesCount();

    expect(fallback.body.grant_type).toBe("password");
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Token refresh failed: Refresh token expired (code: 103)");
    expect(text).toContain("[Sunsynk Client] Failed to refresh token with refresh token: Refresh token expired");
    expect(text).toContain("[Sunsynk Client] Falling back to credential-based authentication...");
    expect(text).toContain("[Sunsynk Client] Successfully authenticated with credentials");
    expectNoSecrets(text, [
      SECRET_PASSWORD,
      "ACCESS-SECRET-1",
      "REFRESH-SECRET-1",
      "ACCESS-SECRET-3",
      "REFRESH-SECRET-3",
      fallback.body.password,
    ]);
  });

  it("logs no secrets when the refresh exchange fails with an HTTP error", async () => {
    freezeTime();
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    mockMessagesCount("ACCESS-SECRET-1");
    const client = new Client(USERNAME, SECRET_PASSWORD);
    await client.getMessagesCount();

    vi.setSystemTime(new Date(NOW.getTime() + 2 * 3600 * 1000));
    mockPublicKey();
    const rejected = nock(BASE)
      .post("/oauth/token/new", (body: any) => body.refresh_token === "REFRESH-SECRET-1")
      .reply(401, { code: 401, msg: "Token invalid", success: false });
    const fallback = mockAuth({ access_token: "ACCESS-SECRET-3", refresh_token: "REFRESH-SECRET-3" });
    mockMessagesCount("ACCESS-SECRET-3");
    await client.getMessagesCount();

    expect(rejected.isDone()).toBe(true);
    expect(fallback.body.grant_type).toBe("password");
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Token refresh HTTP error: Token invalid (status: 401)");
    expect(text).toContain("[Sunsynk Client] Failed to refresh token with refresh token: Token invalid");
    expectNoSecrets(text, [
      SECRET_PASSWORD,
      "ACCESS-SECRET-1",
      "REFRESH-SECRET-1",
      "ACCESS-SECRET-3",
      "REFRESH-SECRET-3",
      fallback.body.password,
    ]);
  });

  it("logs no secrets when a data endpoint answers 401 and the request is retried", async () => {
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    const unauthorized = nock(BASE, { reqheaders: { authorization: "Bearer ACCESS-SECRET-1" } })
      .get("/api/v1/message/count")
      .reply(401, { code: 401, msg: "Unauthorized", success: false });
    const refresh = mockAuth({ access_token: "ACCESS-SECRET-2", refresh_token: "REFRESH-SECRET-2" });
    const retried = mockMessagesCount("ACCESS-SECRET-2", 4);

    expect(await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount()).toBe(4);

    expect(unauthorized.isDone()).toBe(true);
    expect(retried.isDone()).toBe(true);
    expect(refresh.body.refresh_token).toBe("REFRESH-SECRET-1");
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] API Error on /api/v1/message/count: Request failed with status code 401 401");
    expect(text).toContain("[Sunsynk Client] Received 401 Unauthorized, attempting token refresh...");
    expectNoSecrets(text, [
      SECRET_PASSWORD,
      "ACCESS-SECRET-1",
      "REFRESH-SECRET-1",
      "ACCESS-SECRET-2",
      "REFRESH-SECRET-2",
    ]);
  });

  it("logs no token values when a data endpoint fails", async () => {
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    nock(BASE).get("/api/v1/message/count").reply(500, { code: 500, msg: "boom", success: false });

    await expect(new Client(USERNAME, SECRET_PASSWORD).getMessagesCount()).rejects.toThrow(
      "Request failed with status code 500"
    );

    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] API Error on /api/v1/message/count:");
    expectNoSecrets(text, [SECRET_PASSWORD, "ACCESS-SECRET-1", "REFRESH-SECRET-1"]);
  });
});

describe("error interceptor logging", () => {
  it("logs and rethrows a network error that has no response", async () => {
    mockAuth();
    nock(BASE).get("/api/v1/message/count").replyWithError("socket hang up");

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(axios.isAxiosError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error.response).toBeUndefined();
    expect(error.message).toContain("socket hang up");
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] API Error on /api/v1/message/count:",
      error.message,
      undefined,
      undefined
    );
  });

  it("does not attempt a token refresh after a network error", async () => {
    const auth = mockAuth();
    nock(BASE).get("/api/v1/message/count").replyWithError("socket hang up");
    const client = new Client(USERNAME, PASSWORD);

    await expect(client.getMessagesCount()).rejects.toThrow("socket hang up");

    expect(auth.scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
    expect(loggedText()).not.toContain("Received 401 Unauthorized");
    expect((client as any)._accessToken).toBe("access-token-1");
  });

  it("logs 'unknown' as the URL when the error carries no request config", async () => {
    await expect(new Client().getMessagesCount()).rejects.toThrow("No credentials set");

    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] API Error on unknown:",
      "No credentials set",
      undefined,
      undefined
    );
  });

  it("logs status and pretty-printed body for a non-401 API error and rethrows it", async () => {
    mockAuth();
    const body = { code: 500, msg: "Internal error", success: false };
    nock(BASE).get("/api/v1/message/count").reply(500, body);

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(axios.isAxiosError(error)).toBe(true);
    expect(error.response.status).toBe(500);
    expect(error.response.data).toEqual(body);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] API Error on /api/v1/message/count:",
      "Request failed with status code 500",
      500,
      JSON.stringify(body, null, 2)
    );
  });

  it("logs the public key URL when the public key fetch fails on the network", async () => {
    freezeTime();
    nock(BASE).get("/anonymous/publicKey").query(true).replyWithError("getaddrinfo ENOTFOUND");

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(axios.isAxiosError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.response).toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[Sunsynk Client] API Error on https://api.sunsynk.net/anonymous/publicKey:",
      error.message,
      undefined,
      undefined
    );
  });
});

describe("error interceptor edge cases", () => {
  // Concern: getPublicKey() runs outside the try/catch in getTokenWithCredentials, so an HTTP
  // failure of the public key endpoint is not wrapped in an AuthenticationError.
  it("surfaces a public key HTTP error as a raw AxiosError, not an AuthenticationError", async () => {
    const publicKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(500, { msg: "down" });

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(publicKey.isDone()).toBe(true);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(axios.isAxiosError(error)).toBe(true);
    expect(error.response.status).toBe(500);
    expect(error.config.url).toBe(`${BASE}/anonymous/publicKey`);
  });

  // Concern: a 401 from the public key endpoint reaches the 401 handler, which re-authenticates
  // and then replays the *public key* request instead of the caller's request. The data endpoint
  // is never called and the caller receives the public key as if it were the endpoint's data.
  it("returns the public key to the caller when the first public key fetch answers 401", async () => {
    const unauthorized = nock(BASE).get("/anonymous/publicKey").query(true).reply(401, { msg: "nope" });
    const auth = mockAuth();
    const replayedPublicKey = mockPublicKey();
    const dataEndpoint = nock(BASE).get("/api/v1/message/count").reply(200, ok(7));

    const result = await new Client(USERNAME, PASSWORD).getMessagesCount();

    expect(result).toBe(PUBLIC_KEY);
    expect(unauthorized.isDone()).toBe(true);
    expect(auth.scope.isDone()).toBe(true);
    expect(replayedPublicKey.isDone()).toBe(true);
    expect(dataEndpoint.isDone()).toBe(false);
  });

  // Concern: the 401 handler has no retry limit. Each 401 triggers another token exchange and
  // another attempt, so an endpoint that always answers 401 would loop forever. Bounded here.
  it("re-authenticates and retries again for every consecutive 401", async () => {
    const unauthorized = (accessToken: string) =>
      nock(BASE, { reqheaders: { authorization: `Bearer ${accessToken}` } })
        .get("/api/v1/message/count")
        .reply(401, { code: 401, msg: "Unauthorized", success: false });

    mockAuth({ access_token: "access-1", refresh_token: "refresh-1" });
    const first = unauthorized("access-1");
    const secondAuth = mockAuth({ access_token: "access-2", refresh_token: "refresh-2" });
    const second = unauthorized("access-2");
    const thirdAuth = mockAuth({ access_token: "access-3", refresh_token: "refresh-3" });
    const third = unauthorized("access-3");
    const fourthAuth = mockAuth({ access_token: "access-4", refresh_token: "refresh-4" });
    const success = mockMessagesCount("access-4", 11);

    expect(await new Client(USERNAME, PASSWORD).getMessagesCount()).toBe(11);

    for (const scope of [first, second, third, success]) {
      expect(scope.isDone()).toBe(true);
    }
    expect([secondAuth, thirdAuth, fourthAuth].map((a) => a.body.refresh_token)).toEqual([
      "refresh-1",
      "refresh-2",
      "refresh-3",
    ]);
    expect(nock.pendingMocks()).toEqual([]);
  });
});
