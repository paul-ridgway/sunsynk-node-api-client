import crypto from "crypto";
import nock from "nock";
import { afterEach, beforeEach, vi } from "vitest";

/** Default base URL of the client, without the trailing slash (as nock wants it). */
export const BASE = "https://api.sunsynk.net";

export const USERNAME = "user@example.com";
export const PASSWORD = "correct horse battery staple";

const keyPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

/**
 * The public key in the shape the API returns it from /anonymous/publicKey:
 * the base64 body of an SPKI PEM, with no header, footer or line breaks.
 */
export const PUBLIC_KEY: string = keyPair.publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64");

/**
 * Decrypts a base64 RSA PKCS#1 v1.5 ciphertext produced with PUBLIC_KEY.
 * Node refuses privateDecrypt with RSA_PKCS1_PADDING (CVE-2023-46809), so this
 * does a raw RSA operation and strips the 00 02 <padding> 00 prefix by hand.
 */
export function decryptPassword(encryptedBase64: string): string {
  const block = crypto.privateDecrypt(
    { key: keyPair.privateKey, padding: crypto.constants.RSA_NO_PADDING },
    Buffer.from(encryptedBase64, "base64")
  );
  if (block[0] !== 0x00 || block[1] !== 0x02) {
    throw new Error("Not a PKCS#1 v1.5 encryption block");
  }
  const separator = block.indexOf(0x00, 2);
  if (separator < 10) {
    throw new Error("Malformed PKCS#1 v1.5 padding");
  }
  return block.subarray(separator + 1).toString("utf8");
}

export function md5(input: string): string {
  return crypto.createHash("md5").update(input).digest("hex");
}

/** Wraps a payload in the API's standard success envelope. */
export function ok<T>(data: T) {
  return { code: 0, msg: "Success", data, success: true };
}

export interface TokenOverrides {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export function tokenResponse(overrides: TokenOverrides = {}) {
  return ok({
    access_token: "access-token-1",
    token_type: "bearer",
    refresh_token: "refresh-token-1",
    expires_in: 3600,
    scope: "all",
    ...overrides,
  });
}

/** Mocks one GET /anonymous/publicKey call. Returns the nock scope. */
export function mockPublicKey(base: string = BASE): nock.Scope {
  return nock(base)
    .get("/anonymous/publicKey")
    .query(true)
    .reply(200, ok(PUBLIC_KEY));
}

/**
 * Mocks one full successful token exchange: the public key fetch followed by
 * POST /oauth/token/new. The request body of the token call is captured in
 * the returned object's `body` once the request has been made.
 */
export function mockAuth(overrides: TokenOverrides = {}, base: string = BASE) {
  const captured: { body?: any; scope: nock.Scope } = { scope: mockPublicKey(base) };
  captured.scope = nock(base)
    .post("/oauth/token/new", (body: any) => {
      captured.body = body;
      return true;
    })
    .reply(200, tokenResponse(overrides));
  return captured;
}

/**
 * Call at the top of a test file (or describe block). Blocks all real network
 * access, silences the client's console logging, and after each test cleans
 * all nock interceptors and restores timers.
 */
export function setupHttpMocks() {
  beforeEach(() => {
    nock.disableNetConnect();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
    vi.useRealTimers();
  });
}
