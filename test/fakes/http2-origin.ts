// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * Local origins for the shared-connection tests: an HTTP/2 server that
 * records every connection and stream it receives, and an HTTPS server
 * that offers HTTP/1.1 alone. Both listen on the loopback address with a
 * certificate made for the test run.
 */

import { once } from "node:events";
import {
  createSecureServer,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { TestCertificates } from "./certificate.js";

/** One stream the HTTP/2 origin received. */
export interface ReceivedStream {
  /** The index, in `origin.sessions`, of the connection that carried the stream. */
  readonly session: number;
  readonly stream: ServerHttp2Stream;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
}

/** What a {@link Http2Origin} does with each stream. */
export type StreamHandler = (received: ReceivedStream) => void;

/** Answers 200 with the stream's path as its body. */
export const answerPath: StreamHandler = ({ stream, path }) => {
  if (stream.closed) return;
  stream.respond({ ":status": 200, "content-type": "text/plain" });
  stream.end(path);
};

/** An HTTP/2 origin on the loopback address. */
export class Http2Origin {
  /** The origin, `https://127.0.0.1:<port>`. */
  readonly url: string;
  /** Every connection, in the order it was made. */
  readonly sessions: ServerHttp2Session[];
  /** Every stream, in the order it arrived. */
  readonly streams: ReceivedStream[];
  /** The socket under each connection, index for index with `sessions`. */
  readonly sockets: Socket[] = [];
  readonly #server: ReturnType<typeof createSecureServer>;
  #open = 0;
  /** The most streams open at once. */
  maxOpen = 0;
  /** What is done with each stream; a test may set its own handler. */
  handler: StreamHandler;

  private constructor(
    server: ReturnType<typeof createSecureServer>,
    url: string,
    sessions: ServerHttp2Session[],
    streams: ReceivedStream[],
    handler: StreamHandler,
  ) {
    this.#server = server;
    this.url = url;
    this.sessions = sessions;
    this.streams = streams;
    this.handler = handler;
  }

  static async start(
    certificates: TestCertificates,
    options: {
      readonly maxConcurrentStreams?: number;
      readonly allowHTTP1?: boolean;
      readonly handler?: StreamHandler;
    } = {},
  ): Promise<Http2Origin> {
    const server = createSecureServer({
      key: certificates.key,
      cert: certificates.cert,
      allowHTTP1: options.allowHTTP1 ?? false,
      ...(options.maxConcurrentStreams === undefined
        ? {}
        : { settings: { maxConcurrentStreams: options.maxConcurrentStreams } }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const sessions: ServerHttp2Session[] = [];
    const streams: ReceivedStream[] = [];
    const origin = new Http2Origin(
      server,
      `https://127.0.0.1:${String(port)}`,
      sessions,
      streams,
      options.handler ?? answerPath,
    );
    // An HTTP/1.1 request, which an origin allowing one also accepts, is
    // answered `http/1.1`; HTTP/2 streams go to the handler.
    if (options.allowHTTP1 === true) {
      server.on("request", (request, response) => {
        if (request.httpVersionMajor === 1) response.end("http/1.1");
      });
    }
    server.on("secureConnection", (socket: Socket) => {
      origin.sockets.push(socket);
    });
    server.on("session", (session) => {
      sessions.push(session);
      session.on("error", () => undefined);
    });
    server.on("stream", (stream, headers) => {
      origin.#open += 1;
      origin.maxOpen = Math.max(origin.maxOpen, origin.#open);
      stream.on("error", () => undefined);
      stream.on("close", () => {
        origin.#open -= 1;
      });
      const received: ReceivedStream = {
        session: sessions.indexOf(stream.session as ServerHttp2Session),
        stream,
        path: String(headers[":path"]),
        headers,
      };
      streams.push(received);
      origin.handler(received);
    });
    return origin;
  }

  /** Ends every connection and stops listening. */
  async close(): Promise<void> {
    for (const session of this.sessions) session.destroy();
    this.#server.close();
    await once(this.#server, "close");
  }
}

/** An HTTPS origin that offers HTTP/1.1 alone. */
export class Http1Origin {
  readonly url: string;
  /** Connections accepted. */
  connections = 0;
  /** HTTP requests answered. */
  requests = 0;
  readonly #server: Server;

  private constructor(server: Server, url: string) {
    this.#server = server;
    this.url = url;
  }

  static async start(certificates: TestCertificates): Promise<Http1Origin> {
    const server = createHttpsServer({
      key: certificates.key,
      cert: certificates.cert,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const origin = new Http1Origin(server, `https://127.0.0.1:${String(port)}`);
    // Counted as TCP connections, so a handshake the client ends at once
    // is counted too.
    server.on("connection", () => {
      origin.connections += 1;
    });
    server.on("request", (_request, response) => {
      origin.requests += 1;
      response.end("http/1.1");
    });
    return origin;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, "close");
  }
}
