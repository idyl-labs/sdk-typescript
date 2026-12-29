// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { EventEmitter, once } from "node:events";
import {
  type ClientHttp2Session,
  type connect as Connect,
  constants,
  type ServerHttp2Stream,
} from "node:http2";
import {
  connect as connectNet,
  createServer as createNetServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TransportError } from "../src/errors.js";
import { isNodeJs } from "../src/internal/browser.js";
import { defaultFetch } from "../src/internal/default-fetch.js";
import {
  environmentProxy,
  installedDispatcher,
  sharedConnectionFetch,
  type NodeHost,
} from "../src/internal/shared-connection.js";
import {
  MAX_SUCCESS_BODY_BYTES,
  Transport,
} from "../src/internal/transport.js";
import {
  testCertificates,
  type TestCertificates,
} from "./fakes/certificate.js";
import { testCredential } from "./fakes/keys.js";
import {
  answerPath,
  Http1Origin,
  Http2Origin,
  type ReceivedStream,
} from "./fakes/http2-origin.js";

let certificates: TestCertificates;
const closing: { close(): Promise<void> }[] = [];

beforeAll(() => {
  certificates = testCertificates();
});

afterEach(async () => {
  for (const origin of closing.splice(0)) await origin.close();
});

/** A process with no proxy settings, whatever the test runner's are. */
function host(env: Readonly<Record<string, string>> = {}): NodeHost {
  return {
    getBuiltinModule: (id: string): unknown => process.getBuiltinModule(id),
    env,
    execArgv: [],
  };
}

/** The same process, which hands `seen` each HTTP/2 connection as it is made. */
function watched(seen: (connection: ClientHttp2Session) => void): NodeHost {
  const own = host();
  return {
    ...own,
    getBuiltinModule: (id: string): unknown => {
      const found = own.getBuiltinModule(id);
      if (id !== "node:http2") return found;
      const { connect } = found as { readonly connect: typeof Connect };
      return {
        connect: (...to: Parameters<typeof Connect>) => {
          const connection = connect(...to);
          seen(connection);
          return connection;
        },
      };
    },
  };
}

/** A stand-in for the runtime's `fetch` that records what it is given. */
function runtime(): {
  readonly calls: string[];
  readonly fetch: typeof globalThis.fetch;
} {
  const calls: string[] = [];
  return {
    calls,
    fetch: (input) => {
      calls.push(input instanceof Request ? input.url : String(input));
      return Promise.resolve(new Response("runtime"));
    },
  };
}

/**
 * A shared-connection fetch that trusts the test authority, called as the
 * transport calls it, with `redirect: "manual"`.
 */
function shared(
  runtimeFetch: typeof globalThis.fetch = runtime().fetch,
  env?: Readonly<Record<string, string>>,
): typeof globalThis.fetch {
  const send = sharedConnectionFetch(runtimeFetch, {
    host: host(env),
    tls: { ca: certificates.ca },
  });
  return async (input, init) =>
    await send(input, { redirect: "manual", ...init });
}

async function http2Origin(
  options: Parameters<typeof Http2Origin.start>[1] = {},
): Promise<Http2Origin> {
  const origin = await Http2Origin.start(certificates, options);
  closing.push(origin);
  return origin;
}

/** Resolves once `count` streams have arrived at `origin`. */
async function arrived(origin: Http2Origin, count: number): Promise<void> {
  await until(() => origin.streams.length >= count, `${String(count)} streams`);
}

/** Resolves once `condition` holds; fails, naming `what`, after 3 s. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`no ${what} within 3 s`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Lets the events of a stream that has ended, its close among them, run. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("the default fetch", () => {
  // Contract: Node.js is recognised by its navigator, and no other runtime
  // is taken for Node.js.
  it("recognises Node.js", () => {
    expect(isNodeJs()).toBe(true);
    expect(isNodeJs({ navigator: { userAgent: "Bun/1.2.0" } })).toBe(false);
    expect(isNodeJs({ navigator: { userAgent: "Cloudflare-Workers" } })).toBe(
      false,
    );
    expect(isNodeJs({})).toBe(false);
  });

  // Contract: in Node.js the default is the shared-connection fetch;
  // elsewhere it is the runtime's own; with no runtime fetch there is none.
  it("is chosen by runtime", () => {
    const own = runtime().fetch;
    const node = defaultFetch();
    expect(typeof node).toBe("function");
    expect(node).not.toBe(globalThis.fetch);
    expect(
      defaultFetch({ fetch: own, navigator: { userAgent: "Deno/2.0.0" } }),
    ).toBe(own);
    expect(
      defaultFetch({ navigator: { userAgent: "Node.js/22" }, process }),
    ).toBeUndefined();
  });
});

describe("the default fetch's module", () => {
  // Contract: in Node.js the shared-connection module is loaded by the
  // first request, once for every request made while it loads, and then
  // carries them: here, two requests make one connection attempt, and
  // neither reaches the runtime's fetch.
  it("is loaded by the first request and shared", async () => {
    const connects: unknown[] = [];
    const tls = {
      connect: (options: unknown) => {
        connects.push(options);
        const socket = Object.assign(new EventEmitter(), {
          destroy: () => undefined,
        });
        queueMicrotask(() => socket.emit("error", new Error("refused")));
        return socket;
      },
    };
    const fallback = runtime();
    const send = defaultFetch({
      fetch: fallback.fetch,
      navigator: { userAgent: "Node.js/22" },
      process: {
        getBuiltinModule: (id: string) => (id === "node:tls" ? tls : {}),
        env: {},
        execArgv: [],
      },
    });
    if (send === undefined) throw new Error("no default fetch in Node.js");
    const failures = await Promise.all(
      ["/one", "/two"].map((path) =>
        send(`https://origin.example.test${path}`, {
          redirect: "manual",
        }).catch((error: unknown) => error),
      ),
    );
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(TypeError);
      expect((failure as TypeError).message).toBe("fetch failed");
    }
    expect(connects).toHaveLength(1);
    expect(fallback.calls).toEqual([]);
  });
});

describe("one connection an origin", () => {
  // Contract: concurrent requests to one origin travel as streams of one
  // connection, made once, and the runtime's fetch is never called.
  it("carries 100 concurrent requests as 100 streams of one connection", async () => {
    const origin = await http2Origin();
    const fallback = runtime();
    const send = shared(fallback.fetch);
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        send(`${origin.url}/item/${String(index)}`),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(
      Array.from({ length: 100 }, () => 200),
    );
    expect(await responses[42]?.text()).toBe("/item/42");
    expect(origin.sessions).toHaveLength(1);
    expect(origin.streams).toHaveLength(100);
    expect(fallback.calls).toEqual([]);
  });

  // Contract: the peer's limit on concurrent streams is honoured once the
  // peer states it, requests beyond it wait in the order they were made,
  // and no second connection is opened. A stream the peer refused before
  // its limit was known is sent again.
  it("honours a limit of 10 streams and keeps the order of sending", async () => {
    const answered: string[] = [];
    const origin = await http2Origin({
      maxConcurrentStreams: 10,
      handler: ({ stream, path }) => {
        setImmediate(() => {
          if (stream.closed) return;
          answered.push(path);
          stream.respond({ ":status": 200 });
          stream.end();
        });
      },
    });
    const send = shared();
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        send(`${origin.url}/${String(index)}`),
      ),
    );
    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(answered).toEqual(
      Array.from({ length: 100 }, (_, index) => `/${String(index)}`),
    );
    expect(origin.maxOpen).toBeLessThanOrEqual(10);
    expect(origin.sessions).toHaveLength(1);
  });

  // Contract: an origin whose handshake selects HTTP/1.1 is reached through
  // the runtime's fetch from then on; its one handshake is never repeated
  // and no request is sent on that connection.
  it("falls back to the runtime's fetch for an HTTP/1.1 origin, for good", async () => {
    const origin = await Http1Origin.start(certificates);
    closing.push(origin);
    const fallback = runtime();
    const send = shared(fallback.fetch);
    const first = await Promise.all([
      send(`${origin.url}/a`),
      send(`${origin.url}/b`),
    ]);
    const later = await send(`${origin.url}/c`);
    expect([...first, later].map((response) => response.status)).toEqual([
      200, 200, 200,
    ]);
    expect(fallback.calls).toEqual([
      `${origin.url}/a`,
      `${origin.url}/b`,
      `${origin.url}/c`,
    ]);
    expect(origin.connections).toBe(1);
    expect(origin.requests).toBe(0);
  });

  // Contract: after a GOAWAY, the requests above its last stream are sent
  // again once, on a new connection; the requests the peer processed and
  // then reset fail as a failed fetch does.
  it("sends again only what a GOAWAY says was not processed", async () => {
    const held: ReceivedStream[] = [];
    const origin = await http2Origin({
      handler: (received) => {
        if (received.session === 0) {
          held.push(received);
          return;
        }
        received.stream.respond({ ":status": 200 });
        received.stream.end(received.path);
      },
    });
    const send = shared();
    const outcomes = Array.from({ length: 100 }, (_, index) =>
      send(`${origin.url}/${String(index)}`).then(
        (response) => response.status,
        (error: unknown) => error,
      ),
    );
    await arrived(origin, 100);
    const last = held[49]?.stream.id ?? 0;
    origin.sessions[0]?.goaway(constants.NGHTTP2_NO_ERROR, last);
    for (const { stream } of held) {
      if ((stream.id ?? 0) <= last) {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      }
    }
    const results = await Promise.all(outcomes);
    const failed = results.slice(0, 50);
    for (const result of failed) {
      expect(result).toBeInstanceOf(TypeError);
      expect((result as TypeError).message).toBe("fetch failed");
    }
    expect(results.slice(50)).toEqual(Array.from({ length: 50 }, () => 200));
    expect(origin.sessions).toHaveLength(2);
    const resent = origin.streams
      .filter((received) => received.session === 1)
      .map((received) => received.path);
    expect(resent).toEqual(
      Array.from({ length: 50 }, (_, index) => `/${String(index + 50)}`),
    );
  });

  // Contract: a connection with no open stream, idle for longer than 4 s,
  // is ended by the next request, which makes a new one; one idle for
  // less carries the request; a connection never idle is never replaced,
  // whatever the time.
  it("replaces a connection idle past the bound, and only that", async () => {
    const origin = await http2Origin();
    let now = 1_000;
    const plain = sharedConnectionFetch(runtime().fetch, {
      host: host(),
      tls: { ca: certificates.ca },
      now: () => now,
    });
    const send = (path: string): Promise<Response> =>
      plain(`${origin.url}${path}`, { redirect: "manual" });
    await (await send("/first")).text();
    await settled();
    now += 3_999;
    await (await send("/within")).text();
    await settled();
    expect(origin.sessions).toHaveLength(1);
    now += 4_001;
    await (await send("/past")).text();
    await settled();
    expect(origin.sessions).toHaveLength(2);
    const held = send("/held");
    const burst = Array.from({ length: 10 }, (_, index) => {
      now += 1_000;
      return send(`/burst/${String(index)}`);
    });
    await Promise.all([held, ...burst].map(async (r) => (await r).text()));
    expect(origin.sessions).toHaveLength(2);
  });

  // Contract: a connection closes once it has had no stream for 4 s, so a
  // client that is no longer used holds none. A stream that is silent for
  // longer keeps it, and the 4 s start again when that stream ends. Node.js
  // measures the time; the test shortens it and waits for Node.js's report.
  it("closes a connection idle for 4 s, and none in use", async () => {
    const origin = await http2Origin({
      handler: (received) => {
        if (received.path !== "/silent") answerPath(received);
      },
    });
    const made: ClientHttp2Session[] = [];
    const plain = sharedConnectionFetch(runtime().fetch, {
      host: watched((connection) => made.push(connection)),
      tls: { ca: certificates.ca },
    });
    const send = async (path: string, init?: RequestInit): Promise<string> => {
      const asked = { redirect: "manual" as const, ...init };
      return await (await plain(`${origin.url}${path}`, asked)).text();
    };
    await send("/first");
    const [connection] = made;
    if (connection === undefined) throw new Error("no connection was made");
    const givenUp = new AbortController();
    const silent = send("/silent", { signal: givenUp.signal });
    connection.setTimeout(1);
    await once(connection, "timeout");
    await send("/beside");
    expect(origin.sessions).toHaveLength(1);

    const time = vi.spyOn(connection, "setTimeout");
    givenUp.abort();
    await expect(silent).rejects.toThrow();
    await until(() => time.mock.calls.length > 0, "time set again");
    expect(time.mock.calls).toEqual([[4_000]]);
    connection.setTimeout(1);
    await until(
      () => origin.sessions[0]?.destroyed === true,
      "closed connection",
    );
    await send("/next");
    expect(origin.streams.map(({ path, session }) => [path, session])).toEqual([
      ["/first", 0],
      ["/silent", 0],
      ["/beside", 0],
      ["/next", 1],
    ]);
  });

  // Contract: an idle connection's socket closes at once, without waiting for
  // the far end to close its half, which one that is gone never does.
  it("holds no socket for a far end that never closes", async () => {
    const origin = await http2Origin();
    const { port } = new URL(origin.url);
    const sockets: Socket[] = [];
    const relay = createNetServer({ allowHalfOpen: true }, (near) => {
      const far = connectNet(Number(port), "127.0.0.1");
      near.pipe(far, { end: false });
      far.pipe(near, { end: false });
      for (const socket of [near, far]) {
        socket.on("error", () => undefined);
        sockets.push(socket);
      }
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    closing.push({
      close: async () => {
        for (const socket of sockets) socket.destroy();
        relay.close();
        await once(relay, "close");
      },
    });
    const made: ClientHttp2Session[] = [];
    let closed = false;
    const send = sharedConnectionFetch(runtime().fetch, {
      host: watched((connection) => {
        made.push(connection);
        connection.socket.on("close", () => {
          closed = true;
        });
      }),
      tls: { ca: certificates.ca },
    });
    const through = (relay.address() as AddressInfo).port;
    const url = `https://127.0.0.1:${String(through)}/only`;
    const response = await send(url, { redirect: "manual" });
    expect(await response.text()).toBe("/only");
    await settled();
    expect(closed).toBe(false);
    made[0]?.setTimeout(1);
    await until(() => closed, "closed socket");
  });

  // Contract: a request that waits while its connection's peer takes no more
  // streams is sent on a new connection once that one closes as idle.
  it("serves what waits on a connection that closes idle", async () => {
    const origin = await http2Origin();
    const made: ClientHttp2Session[] = [];
    const plain = sharedConnectionFetch(runtime().fetch, {
      host: watched((connection) => made.push(connection)),
      tls: { ca: certificates.ca },
    });
    const send = async (path: string): Promise<string> =>
      await (
        await plain(`${origin.url}${path}`, { redirect: "manual" })
      ).text();
    await send("/first");
    await settled();
    const [connection] = made;
    if (connection === undefined) throw new Error("no connection was made");
    origin.sessions[0]?.settings({ maxConcurrentStreams: 0 });
    await until(
      () => connection.remoteSettings.maxConcurrentStreams === 0,
      "limit of no streams",
    );
    const waiting = send("/waiting");
    connection.setTimeout(1);
    expect(await waiting).toBe("/waiting");
    expect(origin.streams.map(({ path, session }) => [path, session])).toEqual([
      ["/first", 0],
      ["/waiting", 1],
    ]);
  });

  // Contract: when every request waiting for a connection being made is
  // withdrawn, that connect is closed, and the next request starts a
  // connect of its own rather than waiting on one that may hang.
  it("closes a connect no request waits for", async () => {
    const accepted: Socket[] = [];
    const closed: Socket[] = [];
    // Accepts TCP and never answers the TLS handshake.
    const silent = createNetServer((socket) => {
      accepted.push(socket);
      // Read and drop what arrives, so the client's close is seen.
      socket.resume();
      socket.on("close", () => closed.push(socket));
    });
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    const { port } = silent.address() as AddressInfo;
    try {
      const send = shared();
      const url = `https://127.0.0.1:${String(port)}/`;
      const controllers = [new AbortController(), new AbortController()];
      const waiting = controllers.map((controller) =>
        send(url, { signal: controller.signal }).catch(
          (error: unknown) => error,
        ),
      );
      await until(() => accepted.length >= 1, "first connect");
      const reason = new Error("caller stopped");
      controllers[0]?.abort(reason);
      expect(await waiting[0]).toBe(reason);
      expect(closed).toHaveLength(0);
      controllers[1]?.abort(reason);
      expect(await waiting[1]).toBe(reason);
      await until(() => closed.length >= 1, "closed connect");
      const next = new AbortController();
      const third = send(url, { signal: next.signal }).catch(
        (error: unknown) => error,
      );
      await until(() => accepted.length >= 2, "second connect");
      next.abort(reason);
      expect(await third).toBe(reason);
      expect(accepted).toHaveLength(2);
    } finally {
      for (const socket of accepted) socket.destroy();
      silent.close();
    }
  });

  // Contract: an abort ends its own stream alone and rejects with the
  // signal's reason; the connection and its other streams carry on.
  it("ends one stream on abort", async () => {
    const held: ReceivedStream[] = [];
    const origin = await http2Origin({
      handler: (received) => {
        held.push(received);
      },
    });
    const send = shared();
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    const aborted = send(`${origin.url}/aborted`, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const others = [send(`${origin.url}/one`), send(`${origin.url}/two`)];
    await arrived(origin, 3);
    const target = held.find((received) => received.path === "/aborted");
    if (target === undefined)
      throw new Error("the aborted request never arrived");
    const closed = new Promise((resolve) => {
      target.stream.on("close", () => {
        resolve(target.stream.rstCode);
      });
    });
    controller.abort(reason);
    expect(await aborted).toBe(reason);
    expect(await closed).toBe(constants.NGHTTP2_CANCEL);
    for (const received of held) {
      if (received === target) continue;
      received.stream.respond({ ":status": 200 });
      received.stream.end();
    }
    const statuses = await Promise.all(
      others.map(async (response) => (await response).status),
    );
    expect(statuses).toEqual([200, 200]);
    expect(origin.sessions).toHaveLength(1);
  });

  // Contract: a request its caller gave up says nothing of its connection,
  // which carries the next one.
  it("keeps a connection whose request was given up", async () => {
    const origin = await http2Origin({
      handler: (received) => {
        if (received.path !== "/given-up") answerPath(received);
      },
    });
    const send = shared();
    const controller = new AbortController();
    const givenUp = send(`${origin.url}/given-up`, {
      signal: controller.signal,
    }).catch(() => undefined);
    await arrived(origin, 1);
    controller.abort(new Error("caller stopped"));
    await givenUp;
    expect((await send(`${origin.url}/next`)).status).toBe(200);
    expect(origin.sessions).toHaveLength(1);
  });

  // Contract: a connection that lost an answer takes no request any more.
  // What is under way on it goes on, and the next request makes a connection
  // of its own, a request sent again after its answer was lost among them.
  it.each<[string, (stream: ServerHttp2Stream) => void]>([
    [
      "before its response",
      (stream) => {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      },
    ],
    [
      "in the middle of its body",
      (stream) => {
        // The stream ends before the length its response states.
        stream.respond({ ":status": 200, "content-length": "9" });
        stream.end("part");
      },
    ],
  ])("leaves a connection that lost an answer %s", async (_when, lose) => {
    const held: ReceivedStream[] = [];
    const origin = await http2Origin({
      handler: (received) => {
        if (received.path === "/lost") lose(received.stream);
        else if (received.path === "/under-way") held.push(received);
        else answerPath(received);
      },
    });
    const send = shared();
    const underWay = send(`${origin.url}/under-way`);
    await arrived(origin, 1);
    await expect(
      send(`${origin.url}/lost`).then((response) => response.text()),
    ).rejects.toThrow(TypeError);
    expect(await (await send(`${origin.url}/next`)).text()).toBe("/next");
    expect(origin.streams.map(({ path, session }) => [path, session])).toEqual([
      ["/under-way", 0],
      ["/lost", 0],
      ["/next", 1],
    ]);
    const [first] = held;
    if (first === undefined) throw new Error("the request never arrived");
    answerPath(first);
    expect(await (await underWay).text()).toBe("/under-way");
    await until(() => origin.sessions[0]?.destroyed === true, "end of it");
  });

  // Contract: a body cut off by the end of its connection is a lost answer,
  // whether its length was stated or not, and is never read as a whole one.
  it.each([
    ["its length stated", { "content-length": "9" }],
    ["no length stated", {}],
  ])("reports a body its connection cut off, %s", async (_what, stated) => {
    const origin = await http2Origin({
      handler: ({ stream }) => {
        stream.respond({ ":status": 200, ...stated });
        stream.write("part", () => {
          origin.sockets[0]?.end();
        });
      },
    });
    const response = await shared()(`${origin.url}/cut`);
    await expect(response.text()).rejects.toThrow(TypeError);
  });

  // Contract: requests that waited go to the next connection within the
  // limit the peer stated on the last one, so none is refused for being one
  // too many.
  it("keeps to the peer's limit as its next connection begins", async () => {
    const origin = await http2Origin({
      maxConcurrentStreams: 2,
      handler: (received) => {
        setTimeout(() => {
          if (received.path !== "/0") answerPath(received);
          else received.stream.close(constants.NGHTTP2_INTERNAL_ERROR);
        }, 20);
      },
    });
    const send = shared();
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, async (_, n) => {
        const response = await send(`${origin.url}/${String(n)}`);
        return await response.text();
      }),
    );
    expect(outcomes.map(({ status }) => status)).toEqual([
      "rejected",
      ...Array.from({ length: 7 }, () => "fulfilled"),
    ]);
    expect(origin.sessions).toHaveLength(2);
    expect(origin.maxOpen).toBeLessThanOrEqual(4);
  });

  // Contract: a request the peer refuses each time was never processed, so
  // no answer was lost: it is sent twice, and its connection stays in use.
  it("keeps a connection whose peer refused a request", async () => {
    const origin = await http2Origin({
      handler: (received) => {
        if (received.path !== "/refused") answerPath(received);
        else received.stream.close(constants.NGHTTP2_REFUSED_STREAM);
      },
    });
    const send = shared();
    await expect(send(`${origin.url}/refused`)).rejects.toThrow(TypeError);
    expect((await send(`${origin.url}/next`)).status).toBe(200);
    expect(origin.streams.map(({ path, session }) => [path, session])).toEqual([
      ["/refused", 0],
      ["/refused", 0],
      ["/next", 0],
    ]);
  });

  // Contract: a body the caller could not finish says nothing of the
  // connection, which carries the next request.
  it("keeps a connection whose caller's body failed", async () => {
    const origin = await http2Origin({
      handler: (received) => {
        if (received.path !== "/upload") answerPath(received);
      },
    });
    const send = shared();
    const reason = new Error("the caller's file could not be read");
    let read = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        read += 1;
        if (read === 1) controller.enqueue(new Uint8Array([1, 2, 3]));
        else controller.error(reason);
      },
    });
    await expect(
      send(`${origin.url}/upload`, {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    ).rejects.toMatchObject({ cause: reason });
    expect((await send(`${origin.url}/next`)).status).toBe(200);
    expect(origin.sessions).toHaveLength(1);
  });

  // Contract: a body still being read is ended by an abort with the
  // signal's reason, as a body from fetch is.
  it("ends a body being read on abort", async () => {
    const origin = await http2Origin({
      handler: ({ stream }) => {
        stream.respond({ ":status": 200 });
        stream.write("partial");
      },
    });
    const controller = new AbortController();
    const response = await shared()(`${origin.url}/slow`, {
      signal: controller.signal,
    });
    const reader = response.body?.getReader();
    await reader?.read();
    const reason = new Error("caller stopped");
    controller.abort(reason);
    await expect(reader?.read()).rejects.toBe(reason);
  });
});

describe("the request and response, as fetch has them", () => {
  // Contract: the headers the transport sets arrive as they were set, a
  // string body arrives as its UTF-8 bytes with its length, and the
  // response's headers read as Headers reads them.
  it("carries headers and bodies unchanged", async () => {
    const origin = await http2Origin({
      handler: ({ stream }) => {
        stream.respond({
          ":status": 201,
          "content-type": "application/json",
          "x-request-id": "request-1",
          "x-listed": ["first", "second"],
        });
        stream.end("{}");
      },
    });
    const headers = new Headers({
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "example-app/1.0",
      "idyl-client": "idyl-sdk-typescript/0.0.0",
      authorization: "DPoP example-token",
      dpop: "example.proof.value",
      "content-digest": "sha-256=:AAAA:",
    });
    const body = '{"name":"é"}';
    const response = await shared()(`${origin.url}/v1/things?limit=1`, {
      method: "post",
      headers,
      body,
      redirect: "manual",
    });
    const received = origin.streams[0];
    expect(received?.headers[":method"]).toBe("POST");
    expect(received?.path).toBe("/v1/things?limit=1");
    expect(received?.headers[":authority"]).toBe(new URL(origin.url).host);
    for (const [name, value] of headers) {
      expect(received?.headers[name]).toBe(value);
    }
    expect(received?.headers["content-length"]).toBe(
      String(new TextEncoder().encode(body).byteLength),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("x-request-id")).toBe("request-1");
    expect(response.headers.get("x-listed")).toBe("first, second");
    expect(await response.text()).toBe("{}");
  });

  // Contract: an answer is whole whatever Node.js reports first. Some
  // versions report the first bytes of a body before the response they
  // belong to, when both arrive together.
  it("keeps the bytes that Node.js reports before their response", async () => {
    const origin = await http2Origin();
    const late = (connection: ClientHttp2Session): void => {
      const request = connection.request.bind(connection);
      connection.request = (...asked) => {
        const stream = request(...asked);
        const emit = stream.emit.bind(stream) as (
          event: string,
          ...values: unknown[]
        ) => boolean;
        stream.emit = (event: string, ...values: unknown[]) => {
          if (event !== "response") return emit(event, ...values);
          setTimeout(() => emit(event, ...values), 20);
          return true;
        };
        return stream;
      };
    };
    const send = sharedConnectionFetch(runtime().fetch, {
      host: watched(late),
      tls: { ca: certificates.ca },
    });
    const response = await send(`${origin.url}/whole`, { redirect: "manual" });
    expect(await response.text()).toBe("/whole");
  });

  // Contract: a redirect is handed back as it is and never followed; the
  // transport then refuses the redirect.
  it("returns a 3xx without following the redirect", async () => {
    const origin = await http2Origin({
      handler: ({ stream }) => {
        stream.respond({ ":status": 302, location: "/elsewhere" });
        stream.end();
      },
    });
    const send = shared();
    const response = await send(`${origin.url}/moved`, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/elsewhere");
    const error = await new Transport({ fetch: send })
      .anonymousJson("GET", origin.url, "/moved")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TransportError);
    expect((error as TransportError).code).toBe("redirect_refused");
    expect(origin.streams.map((received) => received.path)).toEqual([
      "/moved",
      "/moved",
    ]);
  });

  // Contract: the transport's body bound applies to a body this fetch
  // delivers, whether declared or streamed.
  it("is held to the body bound", async () => {
    const origin = await http2Origin({
      handler: ({ stream, path }) => {
        if (path === "/declared") {
          stream.respond({
            ":status": 200,
            "content-length": String(MAX_SUCCESS_BODY_BYTES + 1),
          });
          stream.write("{");
          return;
        }
        stream.respond({ ":status": 200 });
        stream.end(new Uint8Array(MAX_SUCCESS_BODY_BYTES + 1).fill(0x20));
      },
    });
    const transport = new Transport({ fetch: shared() });
    for (const path of ["/declared", "/streamed"]) {
      const error = await transport
        .anonymousJson("GET", origin.url, path)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TransportError);
      expect((error as TransportError).code).toBe("response_too_large");
    }
  });

  // Contract: a connection that cannot be made fails the request as a
  // failed fetch does, and the transport reports it as a network error.
  it("fails as fetch does when the origin cannot be reached", async () => {
    const origin = await http2Origin();
    const { url } = origin;
    await origin.close();
    closing.splice(0);
    const error = await new Transport({ fetch: shared() })
      .anonymousJson("GET", url, "/")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TransportError);
    expect((error as TransportError).code).toBe("network_error");
  });
});

describe("what keeps the runtime's fetch", () => {
  // Contract: a caller's own fetch performs every request, and no
  // connection of the SDK's is made.
  it("leaves every request to a caller's fetch", async () => {
    const origin = await http2Origin();
    const caller = runtime();
    const transport = new Transport({ fetch: caller.fetch });
    await transport.anonymousJson("GET", origin.url, "/one").catch(() => 0);
    await transport.anonymousJson("GET", origin.url, "/two").catch(() => 0);
    expect(caller.calls).toEqual([`${origin.url}/one`, `${origin.url}/two`]);
    expect(origin.sessions).toHaveLength(0);
  });

  // Contract: while Node.js is told to use a proxy from the environment,
  // every request goes through the runtime's fetch, so none goes around
  // the proxy.
  it("leaves every request to the runtime's fetch under an environment proxy", async () => {
    const origin = await http2Origin();
    const fallback = runtime();
    const send = shared(fallback.fetch, {
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://proxy.example.test:3128",
    });
    await send(`${origin.url}/one`);
    expect(fallback.calls).toEqual([`${origin.url}/one`]);
    expect(origin.sessions).toHaveLength(0);
  });

  // Contract: the proxy setting is read as Node.js reads the setting: the
  // switch in the environment, on the command line or in NODE_OPTIONS,
  // with a proxy named.
  it("reads the environment proxy setting", () => {
    const of = (
      env: Readonly<Record<string, string>>,
      execArgv: readonly string[] = [],
    ): boolean =>
      environmentProxy({ getBuiltinModule: () => undefined, env, execArgv });
    const proxy = { https_proxy: "http://proxy.example.test:3128" };
    expect(of({})).toBe(false);
    expect(of(proxy)).toBe(false);
    expect(of({ NODE_USE_ENV_PROXY: "1" })).toBe(false);
    expect(of({ NODE_USE_ENV_PROXY: "0", ...proxy })).toBe(false);
    expect(of({ NODE_USE_ENV_PROXY: "1", ...proxy })).toBe(true);
    expect(
      of({ HTTP_PROXY: "http://proxy.example.test:3128" }, ["--use-env-proxy"]),
    ).toBe(true);
    expect(
      of({
        NODE_OPTIONS: "--max-old-space-size=512 --use-env-proxy",
        ...proxy,
      }),
    ).toBe(true);
  });

  // Contract: Node.js's own dispatcher is none the application installed,
  // however a Node.js version keeps it: under the first key, under both, or
  // under the second with a wrapper of it under the first. Anything else
  // under either key is the application's, a wrapper with nothing of
  // Node.js's own behind it too.
  it.each([
    ["nothing used yet", undefined, undefined, false],
    ["Node.js 22's own", "Agent", undefined, false],
    ["Node.js 24's own", "Agent", "Agent", false],
    ["Node.js 26's own", "Dispatcher1Wrapper", "Agent", false],
    ["a proxy under the first key", "ProxyAgent", undefined, true],
    ["a proxy beside Node.js's own", "ProxyAgent", "Agent", true],
    ["a proxy under both", "ProxyAgent", "ProxyAgent", true],
    ["a wrapped proxy", "Dispatcher1Wrapper", "ProxyAgent", true],
    ["a wrapper alone", "Dispatcher1Wrapper", undefined, true],
    ["a mock", "MockAgent", undefined, true],
    ["a retry wrapper", "RetryAgent", "RetryAgent", true],
    ["a class without a name", "", undefined, true],
  ])("reads %s", (_what, first, second, installed) => {
    const made = (name: string | undefined): object | undefined => {
      if (name === undefined) return undefined;
      const type = class {
        readonly role = "dispatcher";
      };
      Object.defineProperty(type, "name", { value: name });
      return new type();
    };
    expect(
      installedDispatcher({
        [Symbol.for("undici.globalDispatcher.1")]: made(first),
        [Symbol.for("undici.globalDispatcher.2")]: made(second),
      }),
    ).toBe(installed);
  });

  // Contract: a dispatcher composed with interceptors is the application's.
  // It answers to the name of the class it was made from, and dispatches by
  // a function of its own.
  it("reads a composed dispatcher as the application's", () => {
    class Own {
      dispatch(): string {
        return "Node.js's own";
      }
    }
    class Wrapper extends Own {}
    Object.defineProperty(Own, "name", { value: "Agent" });
    Object.defineProperty(Wrapper, "name", { value: "Dispatcher1Wrapper" });
    const composed = new Proxy(new Own(), {
      get: (target, key, receiver): unknown =>
        key === "dispatch"
          ? () => "with a retry"
          : Reflect.get(target, key, receiver),
    });
    const first = Symbol.for("undici.globalDispatcher.1");
    const second = Symbol.for("undici.globalDispatcher.2");
    expect(installedDispatcher({ [first]: new Own() })).toBe(false);
    expect(installedDispatcher({ [first]: composed })).toBe(true);
    const wrapper = new Wrapper();
    expect(installedDispatcher({ [first]: wrapper, [second]: new Own() })).toBe(
      false,
    );
    expect(installedDispatcher({ [first]: wrapper, [second]: composed })).toBe(
      true,
    );
  });

  // Contract: a value under a key that is no object is no dispatcher of
  // Node.js's own.
  it("reads a value that is no object as the application's", () => {
    for (const held of [null, 1, "Agent"]) {
      expect(
        installedDispatcher({
          [Symbol.for("undici.globalDispatcher.1")]: held,
        }),
      ).toBe(true);
    }
  });

  // Contract: while a dispatcher of the application's is installed, every
  // request goes to the runtime's fetch, whichever key holds it.
  it.each([
    Symbol.for("undici.globalDispatcher.1"),
    Symbol.for("undici.globalDispatcher.2"),
  ])(
    "leaves every request to the runtime's fetch under an installed dispatcher",
    async (key) => {
      class RetryingDispatcher {
        readonly role = "retry";
      }
      const origin = await http2Origin();
      const fallback = runtime();
      const send = shared(fallback.fetch);
      const scope = globalThis as unknown as Record<symbol, unknown>;
      const before = scope[key];
      scope[key] = new RetryingDispatcher();
      try {
        await send(`${origin.url}/one`);
      } finally {
        scope[key] = before;
      }
      expect(fallback.calls).toEqual([`${origin.url}/one`]);
      expect(origin.sessions).toHaveLength(0);
    },
  );

  // Contract: a request whose init holds a member this path does not act
  // on, with a value that changes what Node.js's fetch sends or returns,
  // goes to the runtime's fetch; members that change nothing leave the
  // request on the shared connection.
  it("leaves requests with other fetch options to the runtime's fetch", async () => {
    const origin = await http2Origin();
    const fallback = runtime();
    const send = sharedConnectionFetch(fallback.fetch, {
      host: host(),
      tls: { ca: certificates.ca },
    });
    const diverted: RequestInit[] = [
      {},
      { redirect: "follow" },
      { redirect: "error" },
      { redirect: "manual", cache: "no-store" },
      { redirect: "manual", cache: "no-cache" },
      { redirect: "manual", integrity: "sha256-AAAA" },
      { redirect: "manual", keepalive: true },
      { redirect: "manual", referrer: "https://referrer.example.test/" },
      { redirect: "manual", mode: "no-cors" },
      {
        redirect: "manual",
        method: "POST",
        body: new ReadableStream<Uint8Array>(),
      },
      { redirect: "manual", dispatcher: {} } as RequestInit,
    ];
    for (const init of diverted) await send(`${origin.url}/diverted`, init);
    expect(fallback.calls).toHaveLength(diverted.length);
    expect(origin.sessions).toHaveLength(0);
    const kept: RequestInit[] = [
      { redirect: "manual" },
      { redirect: "manual", cache: "default", mode: "cors" },
      {
        redirect: "manual",
        credentials: "include",
        priority: "high",
        referrerPolicy: "no-referrer",
        referrer: "about:client",
        keepalive: false,
        integrity: "",
        window: null,
      },
    ];
    for (const init of kept) {
      expect((await send(`${origin.url}/kept`, init)).status).toBe(200);
    }
    expect(fallback.calls).toHaveLength(diverted.length);
    expect(origin.streams).toHaveLength(kept.length);
  });

  // Contract: of the requests the transport makes, a JSON request and a
  // streamed upload travel on the shared connection; a request that keeps
  // out of the HTTP cache, as a Secret request does, goes to the runtime's
  // fetch, which adds the cache headers that mode asks for.
  it("carries the transport's requests, except those that bypass the cache", async () => {
    const origin = await http2Origin({
      handler: ({ stream }) => {
        stream.respond({ ":status": 200, "content-type": "application/json" });
        stream.end("{}");
      },
    });
    const fallback = runtime();
    const transport = new Transport({
      credential: testCredential,
      fetch: sharedConnectionFetch(fallback.fetch, {
        host: host(),
        tls: { ca: certificates.ca },
      }),
    });
    await transport.json("POST", origin.url, "/v1/json", { body: { a: 1 } });
    await transport.sendContent(
      origin.url,
      "/v1/upload",
      "application/octet-stream",
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      }),
      undefined,
    );
    expect(origin.streams.map((received) => received.path)).toEqual([
      "/v1/json",
      "/v1/upload",
    ]);
    expect(fallback.calls).toEqual([]);
    await transport
      .json("GET", origin.url, "/v1/secret", { bypassCache: true })
      .catch(() => undefined);
    expect(fallback.calls).toEqual([`${origin.url}/v1/secret`]);
  });

  // Contract: a request the transport sends again after its answer was lost
  // travels on another connection than the one that lost it.
  it("carries a request sent again on a new connection", async () => {
    let asked = 0;
    const origin = await http2Origin({
      handler: ({ stream }) => {
        asked += 1;
        if (asked === 1) {
          stream.close(constants.NGHTTP2_INTERNAL_ERROR);
          return;
        }
        stream.respond({ ":status": 200, "content-type": "application/json" });
        stream.end("{}");
      },
    });
    const transport = new Transport({
      credential: testCredential,
      fetch: sharedConnectionFetch(runtime().fetch, {
        host: host(),
        tls: { ca: certificates.ca },
      }),
    });
    await transport.json("GET", origin.url, "/v1/read");
    expect(origin.streams.map(({ session }) => session)).toEqual([0, 1]);
  });

  // Contract: an http: origin and a body a stream cannot carry as fetch
  // would send it go to the runtime's fetch.
  it("leaves http: origins and other bodies to the runtime's fetch", async () => {
    const fallback = runtime();
    const send = shared(fallback.fetch);
    await send("http://127.0.0.1:9/plain");
    await send("https://127.0.0.1:9/form", {
      method: "POST",
      body: new URLSearchParams({ a: "b" }),
    });
    await send("https://127.0.0.1:9/hop", { headers: { connection: "close" } });
    expect(fallback.calls).toEqual([
      "http://127.0.0.1:9/plain",
      "https://127.0.0.1:9/form",
      "https://127.0.0.1:9/hop",
    ]);
  });
});
