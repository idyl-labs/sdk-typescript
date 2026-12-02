// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * The `fetch` a transport uses when the caller gave none. In Node.js it is
 * `internal/shared-connection`, one HTTP/2 connection an origin, loaded by
 * the client's first request; everywhere else it is the runtime's `fetch`.
 * The loader is all the client's own module carries, so a browser never
 * loads Node.js-only code.
 */

import { isNodeJs } from "./browser.js";
import type { NodeHost } from "./shared-connection.js";

type Fetch = typeof globalThis.fetch;

/**
 * The `fetch` the transport uses when the caller gave none, for `scope`,
 * the global object by default. In Node.js, a `fetch` whose first call
 * loads the shared-connection module, once for every call made while it
 * loads; a module that cannot be loaded leaves every request to the
 * runtime's `fetch`. Anywhere else, the runtime's `fetch` itself.
 * `undefined` when the runtime has no `fetch`.
 */
export function defaultFetch(scope: object = globalThis): Fetch | undefined {
  const { fetch: found, process: host } = scope as {
    readonly fetch?: unknown;
    readonly process?: Partial<NodeHost>;
  };
  if (typeof found !== "function") return undefined;
  const runtimeFetch = found as Fetch;
  if (!isNodeJs(scope) || typeof host?.getBuiltinModule !== "function") {
    return runtimeFetch;
  }
  let loaded: Promise<Fetch> | undefined;
  return async (input, init) => {
    loaded ??= import("./shared-connection.js").then(
      ({ sharedConnectionFetch }) =>
        sharedConnectionFetch(runtimeFetch, { host: host as NodeHost }),
      () => runtimeFetch,
    );
    const performer = await loaded;
    return await performer(input, init);
  };
}
