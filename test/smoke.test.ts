import nock from "nock";
import { describe, expect, it } from "vitest";
import { Client } from "../src/client";
import { BASE, PASSWORD, USERNAME, decryptPassword, mockAuth, ok, setupHttpMocks } from "./helpers";

setupHttpMocks();

describe("smoke", () => {
  it("authenticates and calls an endpoint through mocked HTTP", async () => {
    const auth = mockAuth();
    const api = nock(BASE, { reqheaders: { authorization: "Bearer access-token-1" } })
      .get("/api/v1/message/count")
      .reply(200, ok(7));

    const client = new Client(USERNAME, PASSWORD);
    expect(await client.getMessagesCount()).toBe(7);
    expect(decryptPassword(auth.body.password)).toBe(PASSWORD);
    expect(api.isDone()).toBe(true);
  });
});
