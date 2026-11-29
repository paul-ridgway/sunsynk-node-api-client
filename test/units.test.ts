import axios from "axios";
import nock from "nock";
import { inspect } from "util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/client";
import { ApiError, AuthenticationError } from "../src/errors";
import * as index from "../src/index";
import { SunsynkApiClient } from "../src/index";
import type { ApiResponse, RefreshTokenProvider as IndexRefreshTokenProvider, TokenResponsePayload } from "../src/index";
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

  it("leaves status undefined when omitted, with or without a code", () => {
    expect(new AuthenticationError("nope").status).toBeUndefined();
    expect(new AuthenticationError("nope", 102).status).toBeUndefined();
    expect("status" in new AuthenticationError("nope")).toBe(true);
  });

  it("keeps the status it is given independently of the code", () => {
    const error = new AuthenticationError("nope", 102, 403);
    expect(error.code).toBe(102);
    expect(error.status).toBe(403);
    expect(error.message).toBe("nope");

    const statusOnly = new AuthenticationError("nope", undefined, 500);
    expect(statusOnly.code).toBeUndefined();
    expect(statusOnly.status).toBe(500);
  });

  it("is not an ApiError", () => {
    expect(new AuthenticationError("nope", 401, 401)).not.toBeInstanceOf(ApiError);
  });
});

describe("ApiError", () => {
  it("is an Error and an ApiError", () => {
    const error = new ApiError("nope");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ApiError);
    expect(Object.getPrototypeOf(error)).toBe(ApiError.prototype);
  });

  it("is not an AuthenticationError, and an AuthenticationError is not an ApiError", () => {
    expect(new ApiError("nope", 401)).not.toBeInstanceOf(AuthenticationError);
    expect(new AuthenticationError("nope", 401)).not.toBeInstanceOf(ApiError);
    expect(new Error("nope")).not.toBeInstanceOf(ApiError);
  });

  it("sets name and message", () => {
    const error = new ApiError("Plant not found");
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe("Plant not found");
    expect(String(error)).toBe("ApiError: Plant not found");
  });

  it("leaves code undefined when omitted", () => {
    expect(new ApiError("nope").code).toBeUndefined();
  });

  it("keeps the code it is given, including 0", () => {
    expect(new ApiError("nope", 500).code).toBe(500);
    expect(new ApiError("nope", 0).code).toBe(0);
  });

  it("has no status field", () => {
    expect(new ApiError("nope", 500)).not.toHaveProperty("status");
  });

  it("has a stack trace pointing at the throw site", () => {
    const error = new ApiError("nope");
    expect(typeof error.stack).toBe("string");
    expect(error.stack).toContain("units.test.ts");
  });

  it("can be caught by class", () => {
    const thrower = () => {
      throw new ApiError("nope", 7);
    };
    expect(thrower).toThrow(ApiError);
    expect(thrower).toThrow("nope");
  });

  it("is what a data method throws for a success:false envelope, without re-authenticating", async () => {
    const auth = mockAuth();
    const api = nock(BASE, { reqheaders: { authorization: "Bearer access-token-1" } })
      .get("/api/v1/message/count")
      .reply(200, { code: 1234, msg: "No permission", data: 5, success: false });
    const client = new Client(USERNAME, PASSWORD);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(axios.isAxiosError(error)).toBe(false);
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe("No permission");
    expect(error.code).toBe(1234);
    expect(auth.scope.isDone()).toBe(true);
    expect(api.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
    expect((client as any)._accessToken).toBe("access-token-1");
    expect((client as any)._refreshTokenProvider.getRefreshToken()).toBe("refresh-token-1");
  });

  it("falls back to the message 'Request failed' when the envelope has no msg", async () => {
    mockAuth();
    nock(BASE).get("/api/v1/message/count").reply(200, { code: 0, success: false });

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("Request failed");
    expect(error.code).toBe(0);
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
    expect(index.SunsynkApiClient).toBe(index.Client);
    expect(index.Client).toBe(Client);
  });

  // RefreshTokenProvider is an interface, so it must not show up as a runtime export, whichever
  // transpiler built the module (tsc drops it; a per-file transpiler only can if it is a type export).
  it("exports exactly the client, the error classes and the default provider at runtime", () => {
    expect(Object.keys(index).sort()).toEqual([
      "ApiError",
      "AuthenticationError",
      "Client",
      "DefaultRefreshTokenProvider",
      "SunsynkApiClient",
    ]);
  });

  it("exports the same classes as the modules that define them", () => {
    expect(index.ApiError).toBe(ApiError);
    expect(index.AuthenticationError).toBe(AuthenticationError);
    expect(index.DefaultRefreshTokenProvider).toBe(DefaultRefreshTokenProvider);
    expect(new index.ApiError("nope", 1)).toBeInstanceOf(ApiError);
    expect(new index.AuthenticationError("nope", 1, 401)).toBeInstanceOf(AuthenticationError);
    expect(new index.DefaultRefreshTokenProvider().getRefreshToken()).toBe("");
  });

  // The annotations below are the assertion: tsc (npm run typecheck:test) rejects this file if
  // SunsynkApiClient stops being usable as a type or the index stops exporting these types.
  it("exports SunsynkApiClient as a type as well as a value, alongside the API types", () => {
    const client: SunsynkApiClient = new SunsynkApiClient(USERNAME, PASSWORD);
    const asClient: Client = client;
    const viaNamespace: index.SunsynkApiClient = new index.Client();
    const count = (c: SunsynkApiClient): Promise<number> => c.getMessagesCount();
    const provider: IndexRefreshTokenProvider = new index.DefaultRefreshTokenProvider();
    const sameProviderType: RefreshTokenProvider = provider;
    const envelope: ApiResponse<TokenResponsePayload> = tokenResponse();

    expect(asClient).toBe(client);
    expect(viaNamespace).toBeInstanceOf(SunsynkApiClient);
    expect(typeof count).toBe("function");
    expect(sameProviderType).toBe(provider);
    expect(envelope.data.access_token).toBe("access-token-1");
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
      baseURL: "https://api.sunsynk.net",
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
    ["without a trailing slash", CUSTOM_HOST],
    ["with one trailing slash", `${CUSTOM_HOST}/`],
    ["with two trailing slashes", `${CUSTOM_HOST}//`],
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

  it.each([
    ["none", ""],
    ["one", "/"],
    ["two", "//"],
    ["three", "///"],
    ["seven", "///////"],
  ])("strips all trailing slashes (%s) from the base URL for auth calls", async (_label, slashes) => {
    freezeTime();
    const requests = recordHost(CUSTOM_HOST);
    const client = new Client(USERNAME, PASSWORD, undefined, `${CUSTOM_HOST}${slashes}`);

    await client.getMessagesCount();
    const later = new Date(NOW.getTime() + 2 * 3600 * 1000);
    vi.setSystemTime(later);
    await client.getMessagesCount();

    const authRequests = requests.filter((r) => !r.path.includes("message/count"));
    expect(authRequests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /anonymous/publicKey?${expectedPublicKeyQuery(NOW.getTime())}`,
      "POST /oauth/token/new",
      `GET /anonymous/publicKey?${expectedPublicKeyQuery(later.getTime())}`,
      "POST /oauth/token/new",
    ]);
    expect(authRequests.filter((r) => r.method === "POST").map((r) => r.body.grant_type)).toEqual([
      "password",
      "refresh_token",
    ]);
    expect(requests).toHaveLength(6);
  });

  it.each([
    ["one", "/"],
    ["three", "///"],
  ])("strips all trailing slashes (%s) after a path prefix for auth calls", async (_label, slashes) => {
    const requests = recordHost(CUSTOM_HOST);

    await new Client(USERNAME, PASSWORD, undefined, `${CUSTOM_HOST}/proxy${slashes}`).getMessagesCount();

    expect(requests.slice(0, 2).map((r) => `${r.method} ${r.path.split("?")[0]}`)).toEqual([
      "GET /proxy/anonymous/publicKey",
      "POST /proxy/oauth/token/new",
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

  async function tokenRequestsFor(client: Client): Promise<RecordedRequest[]> {
    freezeTime();
    const requests = recordHost(BASE);

    await client.getMessagesCount();
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 3600 * 1000));
    await client.getMessagesCount();

    expect(requests).toHaveLength(6);
    const tokenRequests = requests.filter((r) => r.path === "/oauth/token/new");
    expect(tokenRequests.map((r) => r.body.grant_type)).toEqual(["password", "refresh_token"]);
    return tokenRequests;
  }

  it("is stored on the instance and defaults to 'csp-web'", () => {
    expect((new Client() as any)._clientId).toBe("csp-web");
    expect((new Client(USERNAME, PASSWORD, undefined, undefined, undefined) as any)._clientId).toBe("csp-web");
    expect((new Client(USERNAME, PASSWORD, undefined, undefined, CLIENT_ID) as any)._clientId).toBe(CLIENT_ID);
  });

  it("is sent as client_id in both the password grant and the refresh grant", async () => {
    const client = new Client(USERNAME, PASSWORD, undefined, undefined, CLIENT_ID);

    const [passwordGrant, refreshGrant] = await tokenRequestsFor(client);

    expect(passwordGrant.body).toEqual({
      sign: md5(`nonce=${NOW.getTime()}&source=sunsynk${PUBLIC_KEY.substring(0, 10)}`),
      nonce: NOW.getTime(),
      username: USERNAME,
      password: expect.any(String),
      grant_type: "password",
      client_id: CLIENT_ID,
      source: "sunsynk",
    });
    const later = NOW.getTime() + 2 * 3600 * 1000;
    expect(refreshGrant.body).toEqual({
      sign: md5(`nonce=${later}&source=sunsynk${PUBLIC_KEY.substring(0, 10)}`),
      nonce: later,
      username: USERNAME,
      grant_type: "refresh_token",
      refresh_token: "refresh-token-1",
      client_id: CLIENT_ID,
      source: "sunsynk",
    });
  });

  it("defaults to client_id 'csp-web' in both grants", async () => {
    const tokenRequests = await tokenRequestsFor(new Client(USERNAME, PASSWORD));

    expect(tokenRequests.map((r) => r.body.client_id)).toEqual(["csp-web", "csp-web"]);
  });

  it("is sent as given by the SunsynkApiClient alias, on a custom base URL too", async () => {
    freezeTime();
    const defaultHost = recordHost(BASE);
    const requests = recordHost(CUSTOM_HOST);

    await new SunsynkApiClient(USERNAME, PASSWORD, undefined, `${CUSTOM_HOST}/`, CLIENT_ID).getMessagesCount();

    expect(defaultHost).toEqual([]);
    expect(requests[1].path).toBe("/oauth/token/new");
    expect(requests[1].body.client_id).toBe(CLIENT_ID);
  });

  it("appears only in the token request bodies, never in a URL, a header or the public key call", async () => {
    freezeTime();
    const requests = recordHost(BASE);

    await new Client(USERNAME, PASSWORD, undefined, undefined, CLIENT_ID).getMessagesCount();

    expect(requests.map((r) => r.path.split("?")[0])).toEqual([
      "/anonymous/publicKey",
      "/oauth/token/new",
      "/api/v1/message/count",
    ]);
    for (const request of requests) {
      expect(request.path).not.toContain(CLIENT_ID);
      expect(JSON.stringify(request.headers)).not.toContain(CLIENT_ID);
    }
    expect(requests[0].body).toBeUndefined();
    expect(requests[2].body).toBeUndefined();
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
    expect(error.status).toBeUndefined();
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
    expect(error.status).toBe(403);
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

  it("logs no secrets when the public key fetch fails with an HTTP error", async () => {
    const publicKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(503, { code: 9, msg: "Key service down" });

    const error = await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount().catch((e) => e);

    expect(publicKey.isDone()).toBe(true);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Key service down");
    expect(error.code).toBe(9);
    expect(error.status).toBe(503);
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Attempting authentication with credentials...");
    expect(text).toContain("[Sunsynk Client] API Error on unknown: Key service down");
    expect(text).not.toContain("Successfully authenticated");
    expectNoSecrets(text, [SECRET_PASSWORD, USERNAME]);
    expectNoSecrets(`${JSON.stringify(error)} ${inspect(error, { depth: 10 })}`, [SECRET_PASSWORD, USERNAME]);
  });

  it("logs no secrets when the public key fetch is rejected during a refresh and during the fallback", async () => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("REFRESH-SECRET-0");
    const refreshKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(403, { msg: "Forbidden" });
    const fallbackKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(500, { msg: "down" });
    const client = new Client(USERNAME, SECRET_PASSWORD, provider);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(refreshKey.isDone()).toBe(true);
    expect(fallbackKey.isDone()).toBe(true);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("down");
    expect(error.code).toBe(500);
    expect(error.status).toBe(500);
    // The refresh token was never sent, so a key fetch failure does not discard it.
    expect(provider.getRefreshToken()).toBe("REFRESH-SECRET-0");
    expect((client as any)._accessToken).toBeUndefined();
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Failed to refresh token with refresh token: Forbidden");
    expect(text).toContain("[Sunsynk Client] Falling back to credential-based authentication...");
    expect(text).toContain("[Sunsynk Client] API Error on unknown: down");
    expect(text).not.toContain("Token refresh network error");
    expectNoSecrets(text, [SECRET_PASSWORD, "REFRESH-SECRET-0"]);
    expectNoSecrets(`${JSON.stringify(error)} ${inspect(error, { depth: 10 })}`, [SECRET_PASSWORD, "REFRESH-SECRET-0"]);
  });

  it("logs no secrets when the public key fetch fails on the network during a refresh and the fallback", async () => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("REFRESH-SECRET-0");
    const keyFetches = nock(BASE).get("/anonymous/publicKey").query(true).times(2).replyWithError("connect ECONNREFUSED");
    const client = new Client(USERNAME, SECRET_PASSWORD, provider);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(keyFetches.isDone()).toBe(true);
    expect(axios.isAxiosError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.response).toBeUndefined();
    // A network error says nothing about the refresh token, so it is kept.
    expect(provider.getRefreshToken()).toBe("REFRESH-SECRET-0");
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Token refresh network error: ");
    expect(text).toContain("[Sunsynk Client] Failed to refresh token with refresh token: ");
    expect(text).toContain("[Sunsynk Client] API Error on https://api.sunsynk.net/anonymous/publicKey:");
    expectNoSecrets(text, [SECRET_PASSWORD, "REFRESH-SECRET-0"]);
  });

  it("logs no secrets when the public key response carries no key", async () => {
    nock(BASE).get("/anonymous/publicKey").query(true).reply(200, { code: 0, msg: "Success", data: null, success: true });

    const error = await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Public key missing from response");
    expect(error.code).toBeUndefined();
    expect(error.status).toBeUndefined();
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] API Error on unknown: Public key missing from response");
    expectNoSecrets(text, [SECRET_PASSWORD, USERNAME]);
  });

  it("logs no secrets when the password cannot be encrypted with the key it was given", async () => {
    const publicKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(200, ok("bm90LWEta2V5"));
    const client = new Client(USERNAME, SECRET_PASSWORD);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(publicKey.isDone()).toBe(true);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message.startsWith("Unable to encrypt password: ")).toBe(true);
    expect(error.status).toBeUndefined();
    expect(nock.pendingMocks()).toEqual([]);
    expectNoSecrets(loggedText(), [SECRET_PASSWORD]);
    expectNoSecrets(`${JSON.stringify(error)} ${inspect(error, { depth: 10 })}`, [SECRET_PASSWORD]);
  });

  it("logs no secrets and stores nothing when the token response is malformed", async () => {
    mockPublicKey();
    let tokenBody: any;
    nock(BASE)
      .post("/oauth/token/new", (body: any) => {
        tokenBody = body;
        return true;
      })
      .reply(200, ok({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1", expires_in: "3600" }));
    const client = new Client(USERNAME, SECRET_PASSWORD);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Malformed token response");
    expect(error.code).toBeUndefined();
    expect(error.status).toBeUndefined();
    expect((client as any)._accessToken).toBeUndefined();
    expect((client as any)._accessTokenExpiresAt).toBeUndefined();
    expect((client as any)._refreshTokenProvider.getRefreshToken()).toBe("");
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] API Error on unknown: Malformed token response");
    expect(text).not.toContain("New access token obtained");
    expect(text).not.toContain("Successfully authenticated");
    expectNoSecrets(text, [SECRET_PASSWORD, "ACCESS-SECRET-1", "REFRESH-SECRET-1", tokenBody.password]);
    expectNoSecrets(`${JSON.stringify(error)} ${inspect(error, { depth: 10 })}`, [
      SECRET_PASSWORD,
      "ACCESS-SECRET-1",
      "REFRESH-SECRET-1",
      tokenBody.password,
    ]);
  });

  it("logs no secrets when a refresh and its credential fallback both get malformed token responses", async () => {
    const provider = new DefaultRefreshTokenProvider();
    provider.setRefreshToken("REFRESH-SECRET-0");
    mockPublicKey();
    const refresh = nock(BASE)
      .post("/oauth/token/new", (body: any) => body.grant_type === "refresh_token" && body.refresh_token === "REFRESH-SECRET-0")
      .reply(200, ok({ refresh_token: "REFRESH-SECRET-1", expires_in: 3600 }));
    mockPublicKey();
    let fallbackBody: any;
    const fallback = nock(BASE)
      .post("/oauth/token/new", (body: any) => {
        fallbackBody = body;
        return body.grant_type === "password";
      })
      .reply(200, { code: 0, msg: "Success", success: true });
    const client = new Client(USERNAME, SECRET_PASSWORD, provider);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(refresh.isDone()).toBe(true);
    expect(fallback.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Malformed token response");
    // A malformed response says nothing about the refresh token, so it is kept.
    expect(provider.getRefreshToken()).toBe("REFRESH-SECRET-0");
    expect((client as any)._accessToken).toBeUndefined();
    const text = loggedText();
    expect(text).toContain("[Sunsynk Client] Failed to refresh token with refresh token: Malformed token response");
    expect(text).toContain("[Sunsynk Client] Falling back to credential-based authentication...");
    expect(text).not.toContain("Token refreshed successfully");
    expect(text).not.toContain("Token refresh network error");
    expectNoSecrets(text, [SECRET_PASSWORD, "REFRESH-SECRET-0", "REFRESH-SECRET-1", fallbackBody.password]);
  });

  it("logs nothing at error level and no secrets when a data endpoint answers success:false", async () => {
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    const api = nock(BASE, { reqheaders: { authorization: "Bearer ACCESS-SECRET-1" } })
      .get("/api/v1/message/count")
      .reply(200, { code: 1234, msg: "No permission", data: null, success: false });

    const error = await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount().catch((e) => e);

    expect(api.isDone()).toBe(true);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("No permission");
    expect(error.code).toBe(1234);
    expect(Object.keys(error).sort()).toEqual(["code", "name"]);
    expect(console.error).not.toHaveBeenCalled();
    const text = loggedText();
    expect(text).not.toContain("Received 401 Unauthorized");
    const secrets = [SECRET_PASSWORD, "ACCESS-SECRET-1", "REFRESH-SECRET-1"];
    expectNoSecrets(text, secrets);
    expectNoSecrets(`${JSON.stringify(error)} ${inspect(error, { depth: 10 })}`, secrets);
  });

  it("logs no secrets when a data endpoint keeps answering 401 after the one retry", async () => {
    mockAuth({ access_token: "ACCESS-SECRET-1", refresh_token: "REFRESH-SECRET-1" });
    mockAuth({ access_token: "ACCESS-SECRET-2", refresh_token: "REFRESH-SECRET-2" });
    const unauthorized = nock(BASE)
      .get("/api/v1/message/count")
      .times(2)
      .reply(401, { code: 401, msg: "Unauthorized", success: false });

    const error = await new Client(USERNAME, SECRET_PASSWORD).getMessagesCount().catch((e) => e);

    expect(unauthorized.isDone()).toBe(true);
    expect(axios.isAxiosError(error)).toBe(true);
    expect(error.response.status).toBe(401);
    expect(error.config.headers.Authorization).toBe("Bearer ACCESS-SECRET-2");
    // The rejected AxiosError itself carries the bearer token; only the console output is checked.
    expectNoSecrets(loggedText(), [
      SECRET_PASSWORD,
      "ACCESS-SECRET-1",
      "REFRESH-SECRET-1",
      "ACCESS-SECRET-2",
      "REFRESH-SECRET-2",
    ]);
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

describe("public key fetch failures", () => {
  it("surfaces a public key HTTP error as an AuthenticationError carrying the body msg and the status", async () => {
    const publicKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(500, { msg: "down" });
    const client = new Client(USERNAME, PASSWORD);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(publicKey.isDone()).toBe(true);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(axios.isAxiosError(error)).toBe(false);
    expect(error.message).toBe("down");
    expect(error.code).toBe(500);
    expect(error.status).toBe(500);
    expect((client as any)._accessToken).toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("[Sunsynk Client] API Error on unknown:", "down", undefined, undefined);
  });

  it("prefers the body code over the HTTP status, keeping a body code of 0", async () => {
    nock(BASE).get("/anonymous/publicKey").query(true).reply(400, { code: 0, msg: "Bad sign" });

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Bad sign");
    expect(error.code).toBe(0);
    expect(error.status).toBe(400);
  });

  it("falls back to the axios message when the error body has no msg", async () => {
    nock(BASE).get("/anonymous/publicKey").query(true).reply(502, "Bad Gateway");

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Request failed with status code 502");
    expect(error.code).toBe(502);
    expect(error.status).toBe(502);
  });

  it("rejects with an AuthenticationError and replays nothing when the public key fetch answers 401", async () => {
    const unauthorized = nock(BASE).get("/anonymous/publicKey").query(true).reply(401, { msg: "nope" });
    // Everything the old replay would have consumed; all of it must stay unused.
    const auth = mockAuth();
    const dataEndpoint = nock(BASE).get("/api/v1/message/count").reply(200, ok(7));
    const client = new Client(USERNAME, PASSWORD);

    const result = await client.getMessagesCount().then(
      (value) => ({ value }),
      (error) => ({ error })
    );

    expect(result).not.toHaveProperty("value");
    const { error } = result as { error: any };
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("nope");
    expect(error.code).toBe(401);
    expect(error.status).toBe(401);
    expect(unauthorized.isDone()).toBe(true);
    expect(auth.scope.isDone()).toBe(false);
    expect(auth.body).toBeUndefined();
    expect(dataEndpoint.isDone()).toBe(false);
    expect(nock.pendingMocks()).toHaveLength(3);
    expect((client as any)._accessToken).toBeUndefined();
    expect(loggedText()).not.toContain("Received 401 Unauthorized");
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("[Sunsynk Client] API Error on unknown:", "nope", undefined, undefined);
  });

  it("recovers on the next call after a public key 401, sending the caller's own request", async () => {
    nock(BASE).get("/anonymous/publicKey").query(true).reply(401, { msg: "nope" });
    const client = new Client(USERNAME, PASSWORD);
    await expect(client.getMessagesCount()).rejects.toBeInstanceOf(AuthenticationError);

    const auth = mockAuth();
    const api = mockMessagesCount("access-token-1", 7);

    expect(await client.getMessagesCount()).toBe(7);
    expect(auth.body.grant_type).toBe("password");
    expect(api.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("rejects with an AuthenticationError when the re-authentication after a data 401 gets a public key 401", async () => {
    mockAuth({ access_token: "access-1", refresh_token: "refresh-1" });
    const unauthorized = nock(BASE, { reqheaders: { authorization: "Bearer access-1" } })
      .get("/api/v1/message/count")
      .reply(401, { code: 401, msg: "Unauthorized", success: false });
    // One key fetch for the refresh grant and one for the credential fallback, both rejected.
    const keyFetches = nock(BASE).get("/anonymous/publicKey").query(true).times(2).reply(401, { msg: "nope" });
    const provider = new DefaultRefreshTokenProvider();
    const client = new Client(USERNAME, PASSWORD, provider);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(unauthorized.isDone()).toBe(true);
    expect(keyFetches.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("nope");
    expect(error.code).toBe(401);
    expect(error.status).toBe(401);
    expect(provider.getRefreshToken()).toBe("refresh-1");
    expect(
      vi.mocked(console.log).mock.calls.filter(
        ([message]) => message === "[Sunsynk Client] Received 401 Unauthorized, attempting token refresh..."
      )
    ).toHaveLength(1);
  });
});

describe("bounded 401 retry", () => {
  const RETRY_LOG = "[Sunsynk Client] Received 401 Unauthorized, attempting token refresh...";

  function unauthorized(accessToken: string): nock.Scope {
    return nock(BASE, { reqheaders: { authorization: `Bearer ${accessToken}` } })
      .get("/api/v1/message/count")
      .reply(401, { code: 401, msg: "Unauthorized", success: false });
  }

  function retryLogCount(): number {
    return vi.mocked(console.log).mock.calls.filter(([message]) => message === RETRY_LOG).length;
  }

  it("updates the token once and replays once after a single 401", async () => {
    mockAuth({ access_token: "access-1", refresh_token: "refresh-1" });
    const first = unauthorized("access-1");
    const refresh = mockAuth({ access_token: "access-2", refresh_token: "refresh-2" });
    const replay = mockMessagesCount("access-2", 11);
    const client = new Client(USERNAME, PASSWORD);

    expect(await client.getMessagesCount()).toBe(11);

    expect(first.isDone()).toBe(true);
    expect(replay.isDone()).toBe(true);
    expect(refresh.body.grant_type).toBe("refresh_token");
    expect(refresh.body.refresh_token).toBe("refresh-1");
    expect(nock.pendingMocks()).toEqual([]);
    expect(retryLogCount()).toBe(1);
    expect((client as any)._accessToken).toBe("access-2");
  });

  it("rejects with the second 401 after one token update and one replay, without looping", async () => {
    mockAuth({ access_token: "access-1", refresh_token: "refresh-1" });
    const first = unauthorized("access-1");
    const refresh = mockAuth({ access_token: "access-2", refresh_token: "refresh-2" });
    const second = unauthorized("access-2");
    // A third round, which the old unbounded handler would have consumed.
    const thirdAuth = mockAuth({ access_token: "access-3", refresh_token: "refresh-3" });
    const third = mockMessagesCount("access-3", 11);
    const client = new Client(USERNAME, PASSWORD);

    const error = await client.getMessagesCount().catch((e) => e);

    expect(axios.isAxiosError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe("Request failed with status code 401");
    expect(error.response.status).toBe(401);
    expect(error.response.data).toEqual({ code: 401, msg: "Unauthorized", success: false });
    expect(error.config.url).toBe("/api/v1/message/count");
    expect(error.config.headers.Authorization).toBe("Bearer access-2");
    expect(first.isDone()).toBe(true);
    expect(second.isDone()).toBe(true);
    expect(refresh.body.refresh_token).toBe("refresh-1");
    expect(thirdAuth.body).toBeUndefined();
    expect(thirdAuth.scope.isDone()).toBe(false);
    expect(third.isDone()).toBe(false);
    expect(nock.pendingMocks()).toHaveLength(3);
    expect(retryLogCount()).toBe(1);
    expect(console.error).toHaveBeenCalledTimes(2);
    expect((client as any)._accessToken).toBe("access-2");
    expect((client as any)._refreshTokenProvider.getRefreshToken()).toBe("refresh-2");
  });

  it("gives each new request its own single retry", async () => {
    mockAuth({ access_token: "access-1", refresh_token: "refresh-1" });
    unauthorized("access-1");
    mockAuth({ access_token: "access-2", refresh_token: "refresh-2" });
    unauthorized("access-2");
    const client = new Client(USERNAME, PASSWORD);
    await expect(client.getMessagesCount()).rejects.toMatchObject({ response: { status: 401 } });
    expect(nock.pendingMocks()).toEqual([]);

    // The next call is a fresh request: it may refresh and replay once again.
    const again = unauthorized("access-2");
    const refresh = mockAuth({ access_token: "access-3", refresh_token: "refresh-3" });
    const replay = mockMessagesCount("access-3", 5);

    expect(await client.getMessagesCount()).toBe(5);
    expect(again.isDone()).toBe(true);
    expect(replay.isDone()).toBe(true);
    expect(refresh.body.refresh_token).toBe("refresh-2");
    expect(nock.pendingMocks()).toEqual([]);
    expect(retryLogCount()).toBe(2);
  });

  it("does not retry a 401 replay that then fails with another status", async () => {
    mockAuth({ access_token: "access-1", refresh_token: "refresh-1" });
    unauthorized("access-1");
    mockAuth({ access_token: "access-2", refresh_token: "refresh-2" });
    const failing = nock(BASE, { reqheaders: { authorization: "Bearer access-2" } })
      .get("/api/v1/message/count")
      .reply(500, { code: 500, msg: "boom", success: false });

    const error = await new Client(USERNAME, PASSWORD).getMessagesCount().catch((e) => e);

    expect(failing.isDone()).toBe(true);
    expect(axios.isAxiosError(error)).toBe(true);
    expect(error.response.status).toBe(500);
    expect(nock.pendingMocks()).toEqual([]);
    expect(retryLogCount()).toBe(1);
  });
});
