// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * What only a whole Node.js process shows: which certificate authorities
 * the default fetch trusts, whether it keeps to a proxy Node.js was told
 * to use, and whether an idle connection lets the process exit. Each case
 * runs the default fetch and Node.js's own fetch in a child process, built
 * from the source by esbuild, against an origin in this process.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  testCertificates,
  type TestCertificates,
} from "./fakes/certificate.js";
import { Http2Origin } from "./fakes/http2-origin.js";

/**
 * The child: fetches its first argument with the default fetch
 * (`default`) or Node.js's own (`runtime`), named by its second, and
 * prints one JSON line: the status and body, or the failure's code.
 * `after` is the default fetch in a program that has used Node.js's own.
 */
const CHILD = `
import { defaultFetch } from "./default-fetch.js";
const [url, which] = process.argv.slice(2);
if (which === "after") await globalThis.fetch(url).catch(() => undefined);
const send = which === "runtime" ? globalThis.fetch : defaultFetch();
try {
  const response = await send(url, { redirect: "manual" });
  console.log(JSON.stringify({ status: response.status, body: await response.text() }));
} catch (error) {
  const cause = error instanceof Error ? error.cause : undefined;
  console.log(JSON.stringify({ failed: String(cause?.code ?? error) }));
}
`;

let certificates: TestCertificates;
let directory: string;
let child: string;
let authority: string;
let origin: Http2Origin;

beforeAll(async () => {
  certificates = testCertificates();
  directory = mkdtempSync(join(tmpdir(), "shared-connection-"));
  authority = join(directory, "authority.pem");
  writeFileSync(authority, certificates.ca);
  const bundled = await build({
    stdin: {
      contents: CHILD,
      resolveDir: fileURLToPath(new URL("../src/internal/", import.meta.url)),
      sourcefile: "child.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    write: false,
  });
  child = join(directory, "child.mjs");
  writeFileSync(child, bundled.outputFiles[0]?.text ?? "");
  // HTTP/1.1 is allowed too, so Node.js's own fetch reaches the origin.
  origin = await Http2Origin.start(certificates, { allowHTTP1: true });
}, 60_000);

afterAll(async () => {
  await origin.close();
});

interface Outcome {
  readonly status?: number;
  readonly body?: string;
  readonly failed?: string;
}

/**
 * Runs the child with `env` added to a bare environment, so no proxy or
 * authority of the test runner's own reaches the child.
 */
async function run(
  which: "default" | "runtime" | "after",
  env: Readonly<Record<string, string>> = {},
  argv: readonly string[] = [],
): Promise<Outcome> {
  const { stdout } = await new Promise<{ stdout: string }>(
    (resolve, reject) => {
      execFile(
        process.execPath,
        [...argv, child, `${origin.url}/probe`, which],
        { env: { PATH: process.env["PATH"] ?? "", ...env }, timeout: 15_000 },
        (error, out) => {
          if (error === null) resolve({ stdout: out });
          else reject(new Error("the child process failed", { cause: error }));
        },
      );
    },
  );
  return JSON.parse(stdout.trim()) as Outcome;
}

describe("the default fetch in a Node.js process", { timeout: 60_000 }, () => {
  // Contract: an authority Node.js does not trust is refused by both, and
  // one added through NODE_EXTRA_CA_CERTS is trusted by both, the default
  // fetch over HTTP/2.
  it("trusts what Node.js's fetch trusts", async () => {
    const untrusted = await Promise.all([run("default"), run("runtime")]);
    for (const outcome of untrusted) {
      expect(outcome.status).toBeUndefined();
      expect(outcome.failed).toBeDefined();
    }
    const extra = { NODE_EXTRA_CA_CERTS: authority };
    expect(await run("default", extra)).toEqual({
      status: 200,
      body: "/probe",
    });
    expect((await run("runtime", extra)).status).toBe(200);
  });

  // Contract: a program's own use of Node.js's fetch, which installs
  // Node.js's own dispatcher, leaves the client on its one connection, on
  // every Node.js version. Node.js's fetch asks for compressed bodies and
  // this connection does not, which tells the two apart.
  it("keeps its connection in a program that uses Node.js's fetch", async () => {
    const from = origin.streams.length;
    const outcome = await run("after", { NODE_EXTRA_CA_CERTS: authority });
    expect(outcome).toEqual({ status: 200, body: "/probe" });
    const last = origin.streams.slice(from).at(-1);
    expect(last?.headers["accept-encoding"]).toBeUndefined();
  });

  // Contract: with the system's authorities in use, the default fetch
  // decides as Node.js's fetch does. A test cannot add an authority to the
  // machine's store, so the two are held to the same refusal of one the
  // store does not hold.
  it("decides as Node.js's fetch does with the system's authorities", async () => {
    const system = { NODE_USE_SYSTEM_CA: "1" };
    const outcomes = await Promise.all([
      run("default", system),
      run("runtime", system),
    ]);
    expect(outcomes.map((outcome) => outcome.failed === undefined)).toEqual([
      false,
      false,
    ]);
  });

  // Contract: a proxy Node.js was told to use from the environment carries
  // the default fetch's request exactly when it carries Node.js's own.
  it("keeps to the environment's proxy as Node.js's fetch does", async () => {
    const tunnels: string[] = [];
    const proxy = await tunnellingProxy(tunnels);
    try {
      const address = proxy.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      const env = {
        NODE_EXTRA_CA_CERTS: authority,
        NODE_USE_ENV_PROXY: "1",
        HTTPS_PROXY: `http://127.0.0.1:${String(port)}`,
      };
      const viaRuntime = await run("runtime", env);
      const throughRuntime = tunnels.splice(0).length;
      const viaDefault = await run("default", env);
      const throughDefault = tunnels.splice(0).length;
      expect(viaRuntime.status).toBe(200);
      expect(viaDefault).toEqual(viaRuntime);
      expect(throughDefault).toBe(throughRuntime);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  });

  // Contract: an idle connection never keeps the process alive: the child
  // exits once its request is done, while the origin still holds the
  // connection open.
  it("lets the process exit with the connection idle", async () => {
    const before = origin.sessions.length;
    const started = performance.now();
    const outcome = await run("default", { NODE_EXTRA_CA_CERTS: authority });
    expect(outcome).toEqual({ status: 200, body: "/probe" });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(origin.sessions.length).toBe(before + 1);
  });
});

/** An HTTP proxy that tunnels CONNECT requests and records their targets. */
async function tunnellingProxy(tunnels: string[]): Promise<Server> {
  const proxy = createServer((_request, response) => {
    response.statusCode = 405;
    response.end();
  });
  proxy.on("connect", (request, client: Socket, head: Buffer) => {
    tunnels.push(request.url ?? "");
    const [host = "", port = "443"] = (request.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return proxy;
}
