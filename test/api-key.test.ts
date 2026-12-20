// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, Idyl, TransportError } from "../src/index.js";
import { json } from "./fakes/control-plane.js";
import { FetchQueue, accountId, subnetSlug } from "./fakes/fetch-queue.js";
import { testCredential } from "./fakes/keys.js";
import {
  FakeNetwork,
  computerRecord,
  computersPath,
  endpoints,
} from "./fakes/network.js";
import { checkedProof } from "./fakes/proof.js";

const apiKey = "opaque-proxy-placeholder";
const keyRecord = {
  id: "01954e20-7540-7ec4-93ec-14f783e6ab1a",
  name: "build",
  bearer: true,
  keyThumbprint: "",
};
function token() {
  return {
    accountId,
    accessToken: "session-only",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
}
function client(queue: FetchQueue) {
  return new Idyl({ apiKey, endpoints, fetch: queue.fetch });
}
afterEach(() => {
  vi.useRealTimers();
});

describe("bearer API keys", () => {
  it("creates a child with one exchange, proof-bound requests and a Secret reference", async () => {
    let create: unknown;
    const network = new FakeNetwork((request, body) => {
      if (request.url.pathname === computersPath && request.method === "POST") {
        create = body;
        return json({ computer: computerRecord({ name: "child" }) }, 201);
      }
      return undefined;
    });
    const exchange = new FetchQueue();
    exchange.respondJson(token());
    const idyl = new Idyl({
      apiKey,
      endpoints,
      fetch: async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        if (url.pathname === "/token/access-key")
          return await exchange.fetch(input, init);
        return await network.plane.fetch(input, init);
      },
    });
    expect(exchange.requests).toHaveLength(0);
    await idyl.computers.create({
      name: "child",
      cpuAllocationPolicy: "spread-cores",
      noDefaultSecrets: true,
      secrets: { IDYL_API_KEY: "agent-key" },
    });
    expect(create).toEqual({
      name: "child",
      subnet: subnetSlug,
      client: "sdk",
      noDefaultSecrets: true,
      spec: {
        execution: {
          cpuAllocationPolicy: "spread-cores",
          secrets: [{ env: "IDYL_API_KEY", secret: { name: "agent-key" } }],
        },
      },
    });
    expect(JSON.stringify(create)).not.toContain(apiKey);
    expect(exchange.requests).toHaveLength(1);
    const first = exchange.requests[0];
    if (!first) throw new Error("missing exchange");
    expect(first.url.href).toBe(endpoints.identity + "/token/access-key");
    expect(first.headers.get("authorization")).toBe("Bearer " + apiKey);
    expect(first.body).toBe("{}");
    const proof = await checkedProof(first, "bearer");
    for (const request of network.plane.requests) {
      expect(request.url.pathname).not.toBe("/account");
      if (request.url.origin === endpoints.meta) {
        expect(request.headers.has("authorization")).toBe(false);
        continue;
      }
      expect(request.headers.get("authorization")).toBe("DPoP session-only");
      expect((await checkedProof(request, "access")).header.jwk).toEqual(
        proof.header.jwk,
      );
    }
  });
  it("shares a lazy exchange, even when a waiter cancels", async () => {
    const queue = new FetchQueue();
    const controller = new AbortController();
    queue.respond(() => {
      controller.abort(new Error("cancelled"));
      return json(token());
    });
    for (let i = 0; i < 8; i++) queue.respondJson({ accessKeys: [] });
    const idyl = client(queue);
    const cancelled = expect(
      idyl.accessKeys.list({ signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    await Promise.all([
      cancelled,
      ...Array.from({ length: 8 }, () => idyl.accessKeys.list()),
    ]);
    expect(
      queue.requests.filter((req) => req.url.pathname === "/token/access-key"),
    ).toHaveLength(1);
    expect(queue.requests).toHaveLength(9);
  });
  it("refuses an Account change during automatic renewal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const queue = new FetchQueue();
    queue.respondJson(token());
    queue.respondJson({ accessKeys: [] });
    const idyl = client(queue);
    await idyl.accessKeys.list();
    vi.setSystemTime(Date.now() + 3600_000);
    queue.respondJson({ ...token(), accountId: "550000000002" });
    await expect(idyl.accessKeys.list()).rejects.toThrow("changed Account");
    queue.respondJson({ ...token(), accessToken: "new-session" });
    queue.respondJson({ accessKeys: [] });
    await idyl.accessKeys.list();
    expect(queue.requests[4]?.headers.get("authorization")).toBe(
      "DPoP new-session",
    );
  });
  it("accepts exactly one usable credential", () => {
    for (const value of [
      undefined,
      "",
      "two parts",
      "line\n",
      "x".repeat(4097),
    ]) {
      expect(() => new Idyl({ apiKey: value })).toThrow(TypeError);
    }
    expect(() => new Idyl({ apiKey, credential: testCredential })).toThrow(
      TypeError,
    );
    expect(() => new Idyl({ apiKey, accessKey: "file" })).toThrow(TypeError);
  });
  it("discards proxy error text, codes and nested causes", async () => {
    const queue = new FetchQueue();
    queue.respondJson(
      { message: apiKey, code: apiKey, details: { key: apiKey } },
      401,
      { "x-request-id": apiKey },
    );
    queue.respond(() => {
      throw new Error(apiKey);
    });
    const idyl = client(queue);
    for (const kind of [ApiError, TransportError]) {
      const error: unknown = await idyl.accessKeys
        .list()
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(kind);
      expect(JSON.stringify(error)).not.toContain(apiKey);
      expect((error as Error).message).not.toContain(apiKey);
      expect((error as Error).cause).toBeUndefined();
    }
    expect(queue.requests).toHaveLength(2);
  });
  it("does not use an invalid or unexpected exchange response", async () => {
    for (const value of [
      null,
      { ...token(), accountId: "bad" },
      { ...token(), expiresAt: "bad" },
      { ...token(), refreshToken: "other" },
      { ...token(), accessToken: apiKey },
    ]) {
      const queue = new FetchQueue();
      queue.respondJson(value);
      await expect(client(queue).accessKeys.list()).rejects.toBeInstanceOf(
        TransportError,
      );
      expect(queue.requests).toHaveLength(1);
    }
  });
  it("returns a key once, omits secret values from lists and refuses ambiguous issuance", async () => {
    const queue = new FetchQueue();
    queue.respondJson({ accessKey: keyRecord, apiKey: "single-value" }, 201);
    queue.respondJson({
      accessKeys: [{ ...keyRecord, apiKey: "do-not-return" }],
    });
    queue.respondJson({ accessKey: keyRecord }, 201);
    queue.respondJson(
      {
        accessKey: { ...keyRecord, keyThumbprint: "mixed" },
        apiKey: "single-value",
      },
      201,
    );
    const idyl = new Idyl({
      credential: testCredential,
      endpoints,
      fetch: queue.fetch,
    });
    const issued = await idyl.accessKeys.createApiKey({ name: "build" });
    expect(issued).toEqual({ accessKey: keyRecord, apiKey: "single-value" });
    expect(await idyl.accessKeys.list()).toEqual([keyRecord]);
    for (let i = 0; i < 2; i++)
      await expect(
        idyl.accessKeys.createApiKey({ name: "build" }),
      ).rejects.toBeInstanceOf(TransportError);
  });
});
