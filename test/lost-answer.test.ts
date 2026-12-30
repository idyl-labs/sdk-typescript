// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * What becomes of a request whose answer is lost: the connection failed
 * before the answer was whole, so nothing says whether IDYL carried the
 * request out. One that has the effect of being sent once when it is sent
 * twice, a read, a wake and the create of a session, is sent once more.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ApiError, TransportError } from "../src/errors.js";
import type { CreateComputerSessionRequest } from "../src/api/computer-session.js";
import type { WakeOptions } from "../src/client/computer.js";
import { Transport } from "../src/internal/transport.js";
import { computerEndpointApi } from "../src/services/computer-endpoint-sessions.js";
import { apiEndpoint, FetchQueue } from "./fakes/fetch-queue.js";
import { FakeControlPlane, json, subnetHost } from "./fakes/control-plane.js";
import { FakeNetwork, computerRecord, computersPath } from "./fakes/network.js";
import { proofsOnFakeTime, testCredential } from "./fakes/keys.js";
import { checkedProof } from "./fakes/proof.js";

const COMPUTER = "01954e20-7540-7ec4-93ec-14f783e6ab04";
const OPERATION = "01954e20-7540-7ec4-93ec-14f783e6ab41";
const REQUEST = "01954e20-7540-7ec4-93ec-14f783e6ab77";
const byId = `${computersPath}/by-id/${COMPUTER}`;

/** A served-object golden, as the platform sends it. */
function golden(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      new URL(
        `./conformance/fixtures/api/testdata/golden/${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;
}

/** The failure of a `fetch` whose connection broke, numbered. */
function broken(n: number): TypeError {
  return new TypeError("fetch failed", {
    cause: new Error(`connection ${String(n)} was reset`),
  });
}

function transport(queue: FetchQueue, requestTimeoutMs?: number): Transport {
  return new Transport({
    credential: testCredential,
    fetch: queue.fetch,
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  });
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (error: unknown) => error,
  );
}

/** Answers only when the request is aborted, with the abort's reason. */
function silent(request: {
  readonly signal: AbortSignal | undefined;
}): Promise<Response> {
  return new Promise((_resolve, reject) => {
    request.signal?.addEventListener("abort", () => {
      const reason: unknown = request.signal?.reason;
      reject(reason instanceof Error ? reason : new Error("aborted"));
    });
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a request whose answer is lost", () => {
  // Contract: a read, and a request its caller states may be sent twice, is
  // sent once more as it was, with a proof of its own, and its answer is the
  // request's.
  it.each([
    ["GET", {}],
    ["POST", { body: { client: "sdk" }, repeatable: true }],
  ])("is sent once more when it may be: %s", async (method, options) => {
    const queue = new FetchQueue();
    queue.respond(() => Promise.reject(broken(1)));
    queue.respondJson({ state: "awake" });
    await expect(
      transport(queue).json(method, apiEndpoint, "/v1/example?a=1", options),
    ).resolves.toEqual({ state: "awake" });
    const [first, second] = queue.requests;
    if (first === undefined || second === undefined)
      throw new Error("the request was not sent twice");
    expect(queue.requests).toHaveLength(2);
    expect(second.method).toBe(first.method);
    expect(second.url.href).toBe(first.url.href);
    expect(second.body).toBe(first.body);
    const proofs = await Promise.all(
      [first, second].map((request) => checkedProof(request, "access")),
    );
    expect(proofs[0]?.claims["jti"]).not.toBe(proofs[1]?.claims["jti"]);
  });

  // Contract: any other request is sent once, since nothing says that a
  // second one would not do its work twice.
  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "is sent once when it may not be: %s",
    async (method) => {
      const queue = new FetchQueue();
      queue.respond(() => Promise.reject(broken(1)));
      const error = await failure(
        transport(queue).json(method, apiEndpoint, "/v1/example"),
      );
      expect(error).toMatchObject({
        name: "TransportError",
        code: "network_error",
        message: `${method} request failed`,
      });
      expect(queue.requests).toHaveLength(1);
    },
  );

  // Contract: a request is sent twice at most, and the second loss is
  // reported as the loss of a request sent once is.
  it("is sent twice at most", async () => {
    const once = new FetchQueue();
    once.respond(() => Promise.reject(broken(1)));
    const reported = await failure(
      transport(once).json("GET", apiEndpoint, "/v1/example", {
        repeatable: false,
      }),
    );
    expect(once.requests).toHaveLength(1);

    const queue = new FetchQueue();
    const second = broken(2);
    queue.respond(() => Promise.reject(broken(1)));
    queue.respond(() => Promise.reject(second));
    queue.respondJson({ state: "awake" });
    const error = await failure(
      transport(queue).json("GET", apiEndpoint, "/v1/example"),
    );
    expect(queue.requests).toHaveLength(2);
    expect(error).toBeInstanceOf(TransportError);
    const shape = (e: unknown): unknown => {
      const { name, message, code } = e as TransportError;
      return { name, message, code, keys: Object.keys(e as object) };
    };
    expect(shape(error)).toEqual(shape(reported));
    expect((error as Error).cause).toBe(second);
  });

  // Contract: an answer whose body broke off on its way is a lost one.
  it("counts a body that broke off as lost", async () => {
    const queue = new FetchQueue();
    queue.respond(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"state":'));
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    queue.respondJson({ state: "awake" });
    await expect(
      transport(queue).json("GET", apiEndpoint, "/v1/example"),
    ).resolves.toEqual({ state: "awake" });
    expect(queue.requests).toHaveLength(2);
  });

  // Contract: a refusal, a server's error among them, is an answer, and one
  // the package cannot use is one too: neither is asked for again.
  it("does not ask again for an answer that arrived", async () => {
    for (const status of [401, 404, 409, 429, 500, 503]) {
      const queue = new FetchQueue();
      queue.respondJson({ error: "refused", code: "REFUSED" }, status);
      const error = await failure(
        transport(queue).json("GET", apiEndpoint, "/v1/example"),
      );
      expect(error).toBeInstanceOf(ApiError);
      expect(queue.requests).toHaveLength(1);
    }
    const queue = new FetchQueue();
    queue.respondText("not JSON");
    expect(
      await failure(transport(queue).json("GET", apiEndpoint, "/v1/example")),
    ).toMatchObject({ code: "invalid_response" });
    expect(queue.requests).toHaveLength(1);
  });

  // Contract: both tries share the one request timeout: the second has what
  // the first left, and a request whose time ran out is not sent again.
  it("has what is left of its time", async () => {
    vi.useFakeTimers();
    await proofsOnFakeTime();
    const queue = new FetchQueue();
    queue.respond(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => {
            reject(broken(1));
          }, 20_000);
        }),
    );
    queue.respond(silent);
    let error: unknown;
    void transport(queue, 30_000)
      .json("GET", apiEndpoint, "/v1/example")
      .catch((caught: unknown) => {
        error = caught;
      });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(queue.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(error).toMatchObject({
      code: "timeout",
      message: "request exceeded 30000 ms",
    });
    expect(queue.requests).toHaveLength(2);
  });

  // Contract: a request that ran out of time is not sent again.
  it("is not sent again once its time has run out", async () => {
    vi.useFakeTimers();
    await proofsOnFakeTime();
    const queue = new FetchQueue();
    queue.respond(silent);
    const settled = failure(
      transport(queue, 30_000).json("GET", apiEndpoint, "/v1/example"),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled).toMatchObject({ code: "timeout" });
    expect(queue.requests).toHaveLength(1);
  });

  // Contract: a request its caller gave up is not sent again, and rejects
  // with the caller's reason.
  it("is not sent again once its caller gave it up", async () => {
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    const queue = new FetchQueue();
    queue.respond(() => {
      controller.abort(reason);
      return Promise.reject(broken(1));
    });
    expect(
      await failure(
        transport(queue).json("GET", apiEndpoint, "/v1/example", {
          signal: controller.signal,
        }),
      ),
    ).toBe(reason);
    expect(queue.requests).toHaveLength(1);
  });

  // Contract: a request that is answered is sent once, and arms the one
  // timer it always had, whether it may be sent twice or not.
  it("costs an answered request nothing", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const armed: number[] = [];
    for (const repeatable of [false, true]) {
      const queue = new FetchQueue();
      queue.respondJson({ state: "awake" });
      timers.mockClear();
      await transport(queue).json("POST", apiEndpoint, "/v1/example", {
        body: {},
        repeatable,
      });
      armed.push(timers.mock.calls.length);
      expect(queue.requests).toHaveLength(1);
    }
    expect(armed).toEqual([1, 1]);
  });
});

describe("a wake whose answer is lost", () => {
  /** A network whose first `lost` wakes get no answer. */
  function network(
    lost: number,
    answer: () => Response = () => json(golden("computer-wake.awake")),
  ): { readonly network: FakeNetwork; readonly bodies: () => unknown[] } {
    let asked = 0;
    const fake = new FakeNetwork((request) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.method === "POST") {
        asked += 1;
        return asked > lost ? answer() : Promise.reject(broken(asked));
      }
      return undefined;
    });
    return {
      network: fake,
      bodies: () =>
        fake
          .computerRequests()
          .filter((request) => request.method === "POST")
          .map((request) => JSON.parse(request.body ?? "null") as unknown),
    };
  }

  // Contract: two wakes start a Computer once, so a wake is asked once more,
  // as it was asked: under the caller's key when there is one, and without
  // one when there is none. A rescue wake without a key is asked once, as a
  // second one would be refused for the Computer the first started.
  it.each<[string, WakeOptions, number]>([
    ["without a key", {}, 2],
    ["with a key", { idempotencyKey: "wake-1" }, 2],
    ["in rescue mode with a key", { rescue: true, idempotencyKey: "r-1" }, 2],
    ["in rescue mode without a key", { rescue: true }, 1],
    [
      "in rescue mode with an empty key",
      { rescue: true, idempotencyKey: "" },
      1,
    ],
  ])("is asked %s", async (_what, options, times) => {
    const { network: fake, bodies } = network(1);
    const computer = await fake.client().computers.get("api-dev");
    const outcome = await computer.wake(options).catch((e: unknown) => e);
    const { idempotencyKey, ...rest } = options;
    const asked = {
      client: "sdk",
      ...rest,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    expect(bodies()).toEqual(Array.from({ length: times }, () => asked));
    if (times === 2) expect(outcome).toEqual({ state: "awake" });
    else expect(outcome).toMatchObject({ code: "network_error" });
  });

  // Contract: a wake whose second answer is lost too rejects as one whose
  // only answer was lost does, and is not asked a third time.
  it("rejects when the second answer is lost too", async () => {
    const { network: fake, bodies } = network(2);
    const computer = await fake.client().computers.get("api-dev");
    const error = await failure(computer.wake());
    expect(error).toBeInstanceOf(TransportError);
    expect(error).toMatchObject({
      code: "network_error",
      message: "POST request failed",
    });
    expect(bodies()).toHaveLength(2);
  });

  // Contract: the reads that wait for a wake are reads: one whose answer is
  // lost does not end the wait.
  it("goes on waiting when a read of the wake is lost", async () => {
    let reads = 0;
    const fake = new FakeNetwork((request) => {
      const { pathname } = request.url;
      if (pathname === `${computersPath}/api-dev`) {
        return json({ computer: computerRecord() });
      }
      if (request.method === "POST")
        return json(golden("computer-wake.pending"), 202);
      if (pathname !== `${byId}/wakes/${OPERATION}`) return undefined;
      reads += 1;
      return reads === 1
        ? Promise.reject(broken(1))
        : json(golden("computer-wake.awake"));
    });
    const computer = await fake.client().computers.get("api-dev");
    await expect(computer.wake()).resolves.toEqual({ state: "awake" });
    expect(reads).toBe(2);
  });

  // Contract: a sleep is sent once. It can discard unsaved changes, and it
  // is the caller's to ask again.
  it("is unlike a sleep, which is asked once", async () => {
    const { network: fake, bodies } = network(1);
    const computer = await fake.client().computers.get("api-dev");
    expect(await failure(computer.sleep())).toMatchObject({
      code: "network_error",
    });
    expect(bodies()).toHaveLength(1);
  });
});

describe("the create of a session whose answer is lost", () => {
  const request: CreateComputerSessionRequest = {
    operation: "shell",
    attachment: "endpoint",
    endpoint: { mode: "exec" },
    idempotencyKey: REQUEST,
    client: "sdk",
  };

  /** A platform whose first create gets no answer, and what it was sent. */
  function platform(): {
    readonly api: ReturnType<typeof computerEndpointApi>;
    readonly bodies: () => unknown[];
  } {
    let creates = 0;
    const plane = new FakeControlPlane({
      routes: (sent) => {
        if (sent.url.host !== subnetHost) return undefined;
        creates += 1;
        return creates === 1
          ? Promise.reject(broken(1))
          : json({
              ...golden("computer-session.endpoint-ready"),
              computer: COMPUTER,
            });
      },
    });
    const { context } = plane.client();
    return {
      api: computerEndpointApi(() => Promise.resolve(context)),
      bodies: () =>
        plane.requests
          .filter((sent) => sent.url.host === subnetHost)
          .map((sent) => JSON.parse(sent.body ?? "null") as unknown),
    };
  }

  // Contract: a create names its session by its key, so the second answers
  // the session the first made: a command or a terminal that already runs in
  // it goes on.
  it("is sent once more under the same key", async () => {
    const { api, bodies } = platform();
    const session = await api.createSession(COMPUTER, request, () => true);
    expect(session.computer).toBe(COMPUTER);
    expect(bodies()).toHaveLength(2);
    expect(bodies()[1]).toEqual(bodies()[0]);
    expect(bodies()[0]).toMatchObject({ idempotencyKey: REQUEST });
  });

  // Contract: a create nobody waits for any longer is not sent again: if the
  // first never arrived, the second would start a Computer for nobody.
  it("is sent once when nobody waits for it any longer", async () => {
    const { api, bodies } = platform();
    expect(
      await failure(api.createSession(COMPUTER, request, () => false)),
    ).toMatchObject({ code: "network_error" });
    expect(bodies()).toHaveLength(1);
  });
});
