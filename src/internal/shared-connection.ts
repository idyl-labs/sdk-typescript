// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * The transport's `fetch` in Node.js when the caller gave none. Every
 * request to one `https:` origin travels as one stream of one HTTP/2
 * connection (a stream is one request and its response, carried beside
 * the others on the same connection), so concurrent requests share one
 * name lookup, one TCP connection and one TLS handshake. Everything the
 * transport judges about a response, its status, headers, body bound,
 * redirect and abort, is judged on the standard `Response` this resolves,
 * as on a `Response` from the runtime's `fetch`.
 *
 * The connection is made by the first request that needs it, never ahead
 * of one, and is shared by every request made while it is being made. An
 * origin whose TLS handshake does not select `h2` is sent to the runtime's
 * `fetch` for the life of the client, and so is every `http:` origin,
 * every request a stream cannot carry unchanged, and every request made
 * while Node.js is told to reach the network through a proxy or the
 * application installed a dispatcher for Node.js's `fetch`. Node.js's
 * own modules are obtained through `process.getBuiltinModule`, so no
 * bundle for another runtime ever imports them.
 *
 * The module imports nothing, so the build emits it as a chunk of its own,
 * which `internal/default-fetch` loads on a client's first request in
 * Node.js; the client's own module never carries this code.
 */

type Fetch = typeof globalThis.fetch;

/** HTTP/2 error codes this module sends or reads (RFC 9113, section 7). */
const REFUSED_STREAM = 7;
const CANCEL = 8;
/**
 * The receive windows the client grants, per stream and for the whole
 * connection, in bytes. HTTP/2's default of 64 KiB for both would hold a
 * response to 64 KiB a round trip, which a distant origin makes slow.
 */
const STREAM_WINDOW_BYTES = 4 * 1024 * 1024;
const CONNECTION_WINDOW_BYTES = 32 * 1024 * 1024;
/**
 * How long a connection stays open with no stream on it, in milliseconds:
 * about as long as a connection of Node.js's `fetch` does. It closes then,
 * so a client that is no longer used holds none. A NAT or load balancer on
 * the path may drop an idle connection without a word, and a request sent
 * on one waits out its whole timeout. So a connection found idle for longer,
 * as after the host slept, does not carry the next request, which makes a
 * new one.
 */
const IDLE_BOUND_MS = 4_000;
/**
 * Request headers that describe one HTTP/1.1 connection. HTTP/2 forbids
 * them (RFC 9113, section 8.2.2), so a request carrying one is sent by the
 * runtime's `fetch` as it is. The transport sets none of them.
 */
const CONNECTION_HEADERS = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "transfer-encoding",
  "upgrade",
]);
/** The variables Node.js reads a proxy from when it is told to use one. */
const PROXY_VARIABLES = [
  "https_proxy",
  "HTTPS_PROXY",
  "http_proxy",
  "HTTP_PROXY",
];
/**
 * The methods `fetch` writes in upper case when they are given in lower
 * case or upper case; any other spelling is sent as it is given.
 */
const NORMALIZED_METHODS = new Set([
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "POST",
  "PUT",
]);
/** The methods `fetch` refuses to send. */
const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);

/**
 * The global object's keys under which Node.js's `fetch` finds the
 * dispatcher that performs its requests: Node.js 22 and 24 read the first,
 * Node.js 26 the second.
 */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const GLOBAL_DISPATCHER_2 = Symbol.for("undici.globalDispatcher.2");

/** The part of a Node.js `process` this module reads. */
export interface NodeHost {
  getBuiltinModule(id: string): unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execArgv: readonly string[];
}

interface TlsModule {
  connect(options: Readonly<Record<string, unknown>>): TlsSocket;
}

interface TlsSocket {
  readonly alpnProtocol?: string | false | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "secureConnect", listener: () => void): unknown;
  removeAllListeners(event: "error" | "secureConnect"): unknown;
  destroy(): void;
}

interface Http2Module {
  connect(
    authority: string,
    options: {
      readonly createConnection: () => TlsSocket;
      readonly settings: { readonly initialWindowSize: number };
    },
  ): Session;
}

interface Session {
  readonly closed: boolean;
  readonly destroyed: boolean;
  readonly remoteSettings: { readonly maxConcurrentStreams?: number };
  request(
    headers: Readonly<Record<string, string>>,
    options: { readonly endStream: boolean },
  ): Stream;
  setLocalWindowSize(size: number): void;
  setTimeout(ms: number): unknown;
  close(): void;
  destroy(): void;
  on(event: "goaway", listener: (code: number, last: number) => void): unknown;
  on(
    event: "close" | "remoteSettings" | "timeout",
    listener: () => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "connect", listener: () => void): unknown;
  ref(): void;
  unref(): void;
}

type ResponseFields = Readonly<
  Record<string, string | readonly string[] | number | undefined>
>;

interface Stream {
  readonly id?: number;
  readonly rstCode?: number;
  readonly closed: boolean;
  on(event: "response", listener: (fields: ResponseFields) => void): unknown;
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "drain" | "close", listener: () => void): unknown;
  removeListener(event: "drain" | "close", listener: () => void): unknown;
  write(chunk: Uint8Array): boolean;
  end(chunk?: Uint8Array): void;
  pause(): void;
  resume(): void;
  close(code: number): void;
}

/** What builds a {@link sharedConnectionFetch}. */
export interface SharedConnectionOptions {
  /** The process read for its modules and its proxy settings. */
  readonly host: NodeHost;
  /**
   * Options added to every TLS connection. Tests name a certificate
   * authority here; `undefined` trusts exactly what the runtime's `fetch`
   * trusts: Node.js's certificate authorities with `NODE_EXTRA_CA_CERTS`,
   * or the system's when Node.js is told to use them.
   */
  readonly tls?: Readonly<Record<string, unknown>>;
  /**
   * The clock idle time is measured by, in milliseconds. `undefined` reads
   * `Date.now()`, which counts the time the host slept; tests set the time
   * here.
   */
  readonly now?: () => number;
}

/**
 * A `fetch` that sends each request to an `https:` origin as one stream of
 * that origin's one HTTP/2 connection, and every other request through
 * `runtimeFetch`. Each call holds connections of its own.
 */
export function sharedConnectionFetch(
  runtimeFetch: Fetch,
  options: SharedConnectionOptions,
): Fetch {
  const { host } = options;
  const origins = new Map<string, Origin>();
  let modules: Modules | undefined;
  let environment: boolean | undefined;
  const connector: Connector = {
    runtimeFetch,
    tls: options.tls ?? {},
    now: options.now ?? Date.now,
    modules: () =>
      (modules ??= {
        tls: host.getBuiltinModule("node:tls") as TlsModule,
        http2: host.getBuiltinModule("node:http2") as Http2Module,
      }),
  };
  return async (input, init) => {
    const request = prepare(input, init);
    environment ??= environmentProxy(host);
    if (request === undefined || environment || installedDispatcher()) {
      return await runtimeFetch(input, init);
    }
    const key = request.url.origin;
    let origin = origins.get(key);
    if (origin === undefined) {
      origin = new Origin(request.url, connector);
      origins.set(key, origin);
    }
    return await origin.fetch(request, input, init);
  };
}

/**
 * Whether `host` tells Node.js to send its `fetch` through a proxy named in
 * the environment: `NODE_USE_ENV_PROXY` set, or `--use-env-proxy` given on
 * the command line or in `NODE_OPTIONS`, with a proxy variable set. Such a
 * client sends every request through the runtime's `fetch`, so no request
 * goes around the proxy.
 */
export function environmentProxy(host: NodeHost): boolean {
  const { env } = host;
  const flag = env["NODE_USE_ENV_PROXY"] ?? "";
  const nodeOptions = (env["NODE_OPTIONS"] ?? "").split(/\s+/u);
  const enabled =
    (flag !== "" && flag !== "0") ||
    host.execArgv.includes("--use-env-proxy") ||
    nodeOptions.includes("--use-env-proxy");
  return enabled && PROXY_VARIABLES.some((name) => (env[name] ?? "") !== "");
}

/**
 * Whether the application installed a dispatcher for Node.js's `fetch`,
 * as a proxy, a mock or a retry wrapper installs one. `scope` is the global
 * object by default. Node.js installs its own, an instance of the class
 * named "Agent", when a program first uses its `fetch`, and a key is empty
 * until then. Node.js 26 installs its own under the second key and a wrapper
 * of the class "Dispatcher1Wrapper" under the first, and so does undici 8 in
 * a program that loads it on an earlier Node.js. Anything else under either
 * key means one was installed. An instance of the class "Agent" built with
 * options of the application's own, such as TLS settings, cannot be told
 * apart from Node.js's own, and is read as Node.js's own.
 */
export function installedDispatcher(scope: object = globalThis): boolean {
  const first = classAt(scope, GLOBAL_DISPATCHER);
  const second = classAt(scope, GLOBAL_DISPATCHER_2);
  if (second !== undefined && second !== "Agent") return true;
  if (first === "Dispatcher1Wrapper") return second === undefined;
  return first !== undefined && first !== "Agent";
}

/** What a dispatcher and its class show of themselves. */
interface Dispatcher {
  readonly dispatch?: unknown;
  readonly constructor?: {
    readonly name?: unknown;
    readonly prototype?: { readonly dispatch?: unknown };
  };
}

/**
 * The name of the class of the dispatcher `scope` holds under `key`:
 * `undefined` when the key is empty, and an empty string for what is not
 * plainly an instance of a class: a value that names none, and a dispatcher
 * composed with interceptors, which goes by its class's name and dispatches
 * by a function of its own.
 */
function classAt(scope: object, key: symbol): string | undefined {
  const held = (scope as Record<symbol, unknown>)[key];
  if (held === undefined) return undefined;
  if (typeof held !== "object" || held === null) return "";
  const { constructor: type, dispatch } = held as Dispatcher;
  return typeof type?.name === "string" && dispatch === type.prototype?.dispatch
    ? type.name
    : "";
}

/**
 * Whether every member of `init` that changes what Node.js's `fetch` sends
 * or returns is absent or holds the value this module acts on:
 *
 * - `redirect` is `"manual"`: the 3xx is returned as it is. Absent means
 *   `"follow"`, which `fetch` follows, and `"error"` rejects.
 * - `cache` is absent or `"default"`. `fetch` adds `Pragma: no-cache` and
 *   `Cache-Control: no-cache` for `"no-store"` and `"reload"`,
 *   `Cache-Control: max-age=0` for `"no-cache"`, and refuses
 *   `"only-if-cached"`.
 * - `integrity` is absent or empty: `fetch` checks the body against the
 *   stated digest.
 * - `keepalive` is absent or `false`: `fetch` refuses a streamed body when
 *   keepalive is set.
 * - `referrer` is absent, empty or `"about:client"`: a URL is sent as
 *   `Referer`.
 * - `mode` is absent or `"cors"`: another mode limits the request or the
 *   response, or is refused.
 * - `window` is absent or `null`: `fetch` refuses anything else.
 * - `dispatcher`, which Node.js's `fetch` takes as its own extension, is
 *   absent: one given performs the request.
 *
 * `credentials`, `priority` and `referrerPolicy` change nothing Node.js's
 * `fetch` sends or returns, so they are not read. The signal, the method,
 * the headers and the body are read by `prepare`.
 */
function followsDefaults(init: RequestInit | undefined): boolean {
  if (init === undefined) return false;
  const { redirect, cache, integrity, keepalive, referrer, mode } = init;
  // Read as unknown: a caller may pass what the types refuse.
  const { window: scope, dispatcher } = init as {
    readonly window?: unknown;
    readonly dispatcher?: unknown;
  };
  return (
    redirect === "manual" &&
    (cache === undefined || cache === "default") &&
    (integrity === undefined || integrity === "") &&
    keepalive !== true &&
    (referrer === undefined ||
      referrer === "" ||
      referrer === "about:client") &&
    (mode === undefined || mode === "cors") &&
    (scope === undefined || scope === null) &&
    dispatcher === undefined
  );
}

/** A request a stream can carry unchanged. */
interface Prepared {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | ReadableStream<Uint8Array> | undefined;
  readonly signal: AbortSignal | undefined;
}

/**
 * The request `input` and `init` describe, when a stream can carry the
 * request as the runtime's `fetch` would send the request: the method in
 * the spelling `fetch` writes,
 * the headers as given, a string body as its UTF-8 bytes, and the
 * `Content-Type` and `Content-Length` `fetch` adds to a body of known
 * size. `undefined` sends the request through the runtime's `fetch`, which
 * also reports anything malformed about the request.
 */
function prepare(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Prepared | undefined {
  if (typeof input !== "string" && !(input instanceof URL)) return undefined;
  let url: URL;
  let headers: Headers;
  try {
    url = new URL(input);
    headers = new Headers(init?.headers);
  } catch {
    return undefined;
  }
  const stated = init?.method ?? "GET";
  const upper = stated.toUpperCase();
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    FORBIDDEN_METHODS.has(upper) ||
    !followsDefaults(init)
  ) {
    return undefined;
  }
  const method =
    NORMALIZED_METHODS.has(upper) &&
    (stated === upper || stated === stated.toLowerCase())
      ? upper
      : stated;
  const source = init?.body ?? undefined;
  let body: Prepared["body"];
  if (source === undefined) body = undefined;
  else if (typeof source === "string") {
    body = new TextEncoder().encode(source);
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/plain;charset=UTF-8");
    }
  } else if (source instanceof ArrayBuffer) body = new Uint8Array(source);
  else if (ArrayBuffer.isView(source)) {
    body = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  } else if (source instanceof ReadableStream) {
    // `fetch` refuses a streamed body without `duplex: "half"`, and that
    // refusal is the runtime's to give.
    if (
      (init as { readonly duplex?: unknown } | undefined)?.duplex !== "half"
    ) {
      return undefined;
    }
    body = source as ReadableStream<Uint8Array>;
  } else return undefined;
  if (body !== undefined && (method === "GET" || method === "HEAD")) {
    return undefined;
  }
  if (body instanceof Uint8Array && !headers.has("content-length")) {
    headers.set("content-length", String(body.byteLength));
  }
  const fields: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (CONNECTION_HEADERS.has(name)) return undefined;
    fields[name] = value;
  }
  return {
    url,
    method,
    headers: fields,
    body,
    signal: init?.signal ?? undefined,
  };
}

interface Modules {
  readonly tls: TlsModule;
  readonly http2: Http2Module;
}

/** What every origin of one client shares. */
interface Connector {
  readonly runtimeFetch: Fetch;
  readonly tls: Readonly<Record<string, unknown>>;
  readonly now: () => number;
  modules(): Modules;
}

/**
 * One origin's requests: the connection that carries them, the one
 * connection being made, and the requests waiting for a stream, in the
 * order they were made.
 */
class Origin {
  readonly #url: URL;
  readonly #connector: Connector;
  /** Set once the origin's handshake selected another protocol. */
  #fallen = false;
  #current: Connection | undefined;
  #connecting: TlsSocket | undefined;
  readonly #queue: Exchange[] = [];
  #sequence = 0;
  /** The most streams at once that the peer last stated it takes. */
  #limit: number | undefined;

  constructor(url: URL, connector: Connector) {
    this.#url = url;
    this.#connector = connector;
  }

  async fetch(
    request: Prepared,
    input: RequestInfo | URL,
    init: RequestInit | undefined,
  ): Promise<Response> {
    if (this.#fallen) return await this.#connector.runtimeFetch(input, init);
    request.signal?.throwIfAborted();
    // A connection idle past the bound may be gone without a word; the
    // request makes a new one instead, as a first request does.
    if (this.#current?.idlePast(this.#connector.now()) === true) {
      this.#current.retire();
      this.#current = undefined;
    }
    return await new Promise<Response>((resolve, reject) => {
      const exchange: Exchange = new Exchange(
        this.#sequence++,
        request,
        resolve,
        reject,
        {
          fallBack: () => {
            this.#connector.runtimeFetch(input, init).then(resolve, reject);
          },
          withdraw: () => {
            const index = this.#queue.indexOf(exchange);
            if (index < 0) return false;
            this.#queue.splice(index, 1);
            if (this.#queue.length === 0) this.#abandonConnect();
            return true;
          },
        },
      );
      this.#enqueue(exchange);
    });
  }

  /**
   * Queues `exchange` in the order its request was made, so a request sent
   * again keeps its place, and serves the queue.
   */
  #enqueue(exchange: Exchange): void {
    let index = this.#queue.length;
    while (
      index > 0 &&
      (this.#queue[index - 1]?.sequence ?? 0) > exchange.sequence
    ) {
      index -= 1;
    }
    this.#queue.splice(index, 0, exchange);
    this.#pump();
  }

  /**
   * Starts waiting requests while the connection has room for another
   * stream, or makes the connection when there is none and none is being
   * made.
   */
  #pump(): void {
    const connection = this.#current;
    if (connection?.usable() === true) {
      while (this.#queue.length > 0 && connection.hasRoom()) {
        const exchange = this.#queue.shift();
        if (exchange === undefined) break;
        connection.hold();
        exchange.send(connection, (resend) => {
          connection.release();
          if (resend) this.#enqueue(exchange);
          else this.#pump();
        });
      }
      return;
    }
    if (this.#queue.length > 0 && this.#connecting === undefined) {
      this.#connect();
    }
  }

  /**
   * Makes the origin's connection: one TCP connection and one TLS
   * handshake offering `h2` and `http/1.1`. A handshake that selects
   * anything but `h2` closes its socket, and this origin's requests go to
   * the runtime's `fetch` from then on. A connection that cannot be made
   * fails every request waiting for it, as a failed `fetch` does.
   */
  #connect(): void {
    const { hostname, port } = this.#url;
    const address = hostname.replace(/^\[(.*)\]$/u, "$1");
    // Server Name Indication names a host, never an address.
    const named = !/^[\d.]+$/u.test(address) && !address.includes(":");
    let socket: TlsSocket;
    try {
      socket = this.#connector.modules().tls.connect({
        host: address,
        port: port === "" ? 443 : Number(port),
        ...(named ? { servername: address } : {}),
        ALPNProtocols: ["h2", "http/1.1"],
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 60_000,
        ...this.#connector.tls,
      });
    } catch (error) {
      this.#failWaiting(error);
      return;
    }
    this.#connecting = socket;
    socket.on("error", (error) => {
      socket.removeAllListeners("secureConnect");
      this.#connecting = undefined;
      socket.destroy();
      this.#failWaiting(error);
    });
    socket.once("secureConnect", () => {
      socket.removeAllListeners("error");
      this.#connecting = undefined;
      if (socket.alpnProtocol !== "h2") {
        socket.destroy();
        this.#fallen = true;
        for (const exchange of this.#queue.splice(0)) exchange.fallBack();
        return;
      }
      try {
        this.#current = new Connection(
          this.#connector.modules().http2,
          socket,
          this.#url.origin,
          this.#connector.now,
          this.#limit,
          (limit) => {
            this.#limit = limit;
            this.#pump();
          },
          (ended) => {
            if (this.#current === ended) this.#current = undefined;
            this.#pump();
          },
        );
      } catch (error) {
        socket.destroy();
        this.#failWaiting(error);
        return;
      }
      this.#pump();
    });
  }

  /**
   * Closes the connection being made once no request waits for it, as
   * when every waiting request was aborted or timed out. A connect that
   * hung is never inherited: the next request starts one of its own, as
   * each request through Node.js's `fetch` does.
   */
  #abandonConnect(): void {
    const socket = this.#connecting;
    if (socket === undefined) return;
    this.#connecting = undefined;
    socket.removeAllListeners("secureConnect");
    socket.removeAllListeners("error");
    socket.on("error", () => undefined);
    socket.destroy();
  }

  #failWaiting(cause: unknown): void {
    for (const exchange of this.#queue.splice(0)) exchange.fail(cause);
  }
}

/**
 * One HTTP/2 connection. It keeps the process alive only while a stream
 * is open on it, and reports when it can take no new stream.
 */
class Connection {
  readonly #session: Session;
  #open = 0;
  #ended = false;
  /** The last stream identifier the peer's GOAWAY says it processes. */
  #last: number | undefined;
  readonly #now: () => number;
  /** When the last stream closed, or the connection was made. */
  #idle: number;
  /** Reports, once, that the connection takes no new stream. */
  readonly #end: () => void;
  /** The peer's limit on an earlier connection, until this one states its own. */
  #assumed: number | undefined;

  constructor(
    http2: Http2Module,
    socket: TlsSocket,
    authority: string,
    now: () => number,
    assumed: number | undefined,
    changed: (limit: number | undefined) => void,
    ended: (connection: Connection) => void,
  ) {
    const session = http2.connect(authority, {
      createConnection: () => socket,
      settings: { initialWindowSize: STREAM_WINDOW_BYTES },
    });
    this.#session = session;
    this.#now = now;
    this.#idle = now();
    this.#assumed = assumed;
    const end = (): void => {
      if (this.#ended) return;
      this.#ended = true;
      ended(this);
    };
    this.#end = end;
    // A connection's failure reaches every stream open on the connection,
    // and each stream reports the failure; the connection itself only ends.
    session.on("error", () => undefined);
    session.on("goaway", (_code, last) => {
      this.#last = last;
      end();
    });
    session.on("close", end);
    session.on("timeout", () => {
      if (this.#open === 0) this.retire();
    });
    session.on("remoteSettings", () => {
      this.#assumed = undefined;
      changed(session.remoteSettings.maxConcurrentStreams);
    });
    session.once("connect", () => {
      try {
        session.setLocalWindowSize(CONNECTION_WINDOW_BYTES);
      } catch {
        // A connection that ended as it was made keeps the default window.
      }
    });
    session.unref();
  }

  usable(): boolean {
    return !this.#ended && !this.#session.closed && !this.#session.destroyed;
  }

  /**
   * Whether one more stream stays within the peer's limit on concurrent
   * streams. Until the peer states one, the one it stated on an earlier
   * connection holds, and without one there is none (RFC 9113, section
   * 6.5.2). A peer that refuses a stream over its limit has the request sent
   * again.
   */
  hasRoom(): boolean {
    const limit =
      this.#assumed ?? this.#session.remoteSettings.maxConcurrentStreams;
    return limit === undefined || this.#open < limit;
  }

  request(
    fields: Readonly<Record<string, string>>,
    endStream: boolean,
  ): Stream {
    return this.#session.request(fields, { endStream });
  }

  hold(): void {
    if (this.#open++ === 0) this.#session.ref();
  }

  release(): void {
    if (--this.#open > 0) return;
    this.#idle = this.#now();
    // Set again each time the last stream ends. Node.js counts from the last
    // request, response or settings on the connection and reports the timeout
    // once, so after a stream that was silent for longer an earlier setting
    // is used up.
    this.#session.setTimeout(IDLE_BOUND_MS);
    this.#session.unref();
  }

  /**
   * Whether, at `now`, the connection has no open stream and has been idle
   * for longer than {@link IDLE_BOUND_MS}.
   */
  idlePast(now: number): boolean {
    return this.#open === 0 && now - this.#idle > IDLE_BOUND_MS;
  }

  /**
   * Ends the connection at once, without waiting for the peer to close its
   * half: a peer that is gone never does. It carries no request again.
   */
  retire(): void {
    this.#end();
    this.#session.destroy();
  }

  /**
   * Takes no request any more, once an answer was lost on the connection, so
   * that the next one makes a connection of its own. The requests under way
   * go on, and the connection closes after the last of them.
   */
  leave(): void {
    this.#end();
    this.#session.close();
  }

  /**
   * Whether HTTP/2 itself says the peer did not process `stream`: the peer
   * refused it, or it was never sent before the connection ended, or its
   * identifier is above the last one the peer's GOAWAY processes.
   */
  unprocessed(stream: Stream): boolean {
    if (stream.rstCode === REFUSED_STREAM) return true;
    if (stream.id === undefined) return this.#ended;
    return this.#last !== undefined && stream.id > this.#last;
  }
}

/** What an exchange asks of its origin. */
interface Exits {
  /** Sends the request through the runtime's `fetch` instead. */
  readonly fallBack: () => void;
  /** Removes a request still waiting; `false` once it has been started. */
  readonly withdraw: () => boolean;
}

/** One request and the promise its caller holds. */
class Exchange {
  readonly sequence: number;
  readonly #request: Prepared;
  readonly #resolve: (response: Response) => void;
  readonly #reject: (reason: unknown) => void;
  readonly #exits: Exits;
  #attempts = 0;
  #settled = false;
  /** Ends the request wherever it is: waiting, sent, or being read. */
  #abort: () => void;

  constructor(
    sequence: number,
    request: Prepared,
    resolve: (response: Response) => void,
    reject: (reason: unknown) => void,
    exits: Exits,
  ) {
    this.sequence = sequence;
    this.#request = request;
    this.#resolve = resolve;
    this.#reject = reject;
    this.#exits = exits;
    this.#abort = this.#withdraw;
    request.signal?.addEventListener("abort", this.#onAbort);
  }

  readonly #onAbort = (): void => {
    this.#abort();
  };

  /** Withdraws a waiting request, rejecting with the signal's reason. */
  readonly #withdraw = (): void => {
    if (!this.#exits.withdraw()) return;
    this.#done();
    this.#settle(() => {
      this.#reject(this.#request.signal?.reason);
    });
  };

  fallBack(): void {
    this.#done();
    this.#exits.fallBack();
  }

  fail(cause: unknown): void {
    this.#done();
    this.#settle(() => {
      this.#reject(new TypeError("fetch failed", { cause }));
    });
  }

  /** Stops listening to the request's signal: nothing is left to end. */
  #done(): void {
    this.#request.signal?.removeEventListener("abort", this.#onAbort);
  }

  #settle(settle: () => void): void {
    if (this.#settled) return;
    this.#settled = true;
    settle();
  }

  /**
   * Sends the request as one stream of `connection`. `closed` is called
   * once, when the stream has closed, with `true` when the peer did not
   * process the request and it is to be sent again. A request is sent at
   * most twice, and one with a streamed body, which cannot be read twice,
   * once.
   */
  send(connection: Connection, closed: (resend: boolean) => void): void {
    const { url, method, headers, body, signal } = this.#request;
    this.#attempts += 1;
    let stream: Stream;
    try {
      stream = connection.request(
        {
          ":method": method,
          ":scheme": "https",
          ":authority": url.host,
          ":path": `${url.pathname}${url.search}`,
          ...headers,
        },
        body === undefined,
      );
    } catch (error) {
      this.fail(error);
      queueMicrotask(() => {
        closed(false);
      });
      return;
    }
    let failure: unknown;
    let responded = false;
    let finished = false;
    /** The caller's own body failed, so the stream was given up here. */
    let unsent = false;
    let reader: ReadableStreamDefaultController<Uint8Array> | undefined;
    // The body's reader ends with `reason`, at most once.
    const finish = (reason?: unknown): void => {
      if (finished) return;
      finished = true;
      if (reason === undefined) reader?.close();
      else reader?.error(reason);
    };
    this.#abort = () => {
      stream.close(CANCEL);
      const reason: unknown = signal?.reason;
      if (responded) finish(reason);
      else {
        this.#settle(() => {
          this.#reject(reason);
        });
      }
    };
    stream.on("error", (error) => {
      failure = error;
    });
    stream.on("response", (fields) => {
      responded = true;
      const status = Number(fields[":status"]);
      const received = new Headers();
      for (const [name, value] of Object.entries(fields)) {
        if (name.startsWith(":") || value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) {
          received.append(name, String(item));
        }
      }
      const empty =
        method === "HEAD" || status === 204 || status === 205 || status === 304;
      const content = empty
        ? null
        : new ReadableStream<Uint8Array>({
            start: (controller) => {
              reader = controller;
            },
            pull: () => {
              stream.resume();
            },
            cancel: () => {
              finished = true;
              stream.close(CANCEL);
            },
          });
      if (empty) {
        finished = true;
        stream.resume();
      } else {
        // Listened for only now: Node.js can report the first bytes of a body
        // before its response, and keeps them while nobody listens.
        stream.on("data", (chunk) => {
          if (finished) return;
          // A copy, so no caller holds memory Node.js may use again.
          reader?.enqueue(new Uint8Array(chunk));
          if ((reader?.desiredSize ?? 0) <= 0) stream.pause();
        });
        stream.on("end", () => {
          // Node.js ends a body that its connection cut off as it ends a
          // whole one, and marks the stream as cancelled. Such a body is not
          // whole, so it is not finished here.
          if (stream.rstCode !== CANCEL) finish();
        });
      }
      let response: Response;
      try {
        response = new Response(content, { status, headers: received });
      } catch (error) {
        finished = true;
        stream.close(CANCEL);
        this.fail(error);
        return;
      }
      this.#settle(() => {
        this.#resolve(response);
      });
    });
    stream.on("close", () => {
      if (responded) {
        this.#done();
        if (!finished && !unsent) connection.leave();
        finish(
          new TypeError("terminated", { cause: failure ?? closedWith(stream) }),
        );
        closed(false);
        return;
      }
      const unprocessed = connection.unprocessed(stream);
      const resend =
        !this.#settled &&
        this.#attempts < 2 &&
        !(body instanceof ReadableStream) &&
        unprocessed;
      if (resend) this.#abort = this.#withdraw;
      else {
        // A request the peer did not process lost no answer, and one its
        // caller gave up, or could not finish, says nothing of the connection.
        if (!this.#settled && !unprocessed && !unsent) connection.leave();
        this.fail(failure ?? closedWith(stream));
      }
      closed(resend);
    });
    if (body instanceof Uint8Array) stream.end(body);
    else if (body !== undefined) {
      sendBody(stream, body).catch((error: unknown) => {
        failure = error;
        unsent = true;
        stream.close(CANCEL);
      });
    }
  }
}

/** Writes a streamed request body, waiting whenever the stream is full. */
async function sendBody(
  stream: Stream,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (stream.closed) return;
      if (!stream.write(value)) {
        await new Promise<void>((resolve) => {
          const ready = (): void => {
            stream.removeListener("drain", ready);
            stream.removeListener("close", ready);
            resolve();
          };
          stream.once("drain", ready);
          stream.once("close", ready);
        });
      }
    }
    if (!stream.closed) stream.end();
  } finally {
    reader.releaseLock();
  }
}

function closedWith(stream: Stream): Error {
  return new Error(`stream closed with code ${String(stream.rstCode ?? 0)}`);
}
