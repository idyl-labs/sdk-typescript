// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * What the SDK knows about the runtime it is loaded in, from the global
 * object alone. It answers three questions, and it is the only place any
 * of them is asked: whether the runtime is a browser document, which
 * decides who owns the `User-Agent` header; whether its `fetch` takes a
 * cache mode; and whether it is Node.js, which decides how requests reach
 * an origin when no `fetch` was given.
 */

/** The globals a browser document defines and every other runtime lacks. */
interface DocumentScope {
  readonly window?: unknown;
  readonly document?: unknown;
}

/**
 * Reports whether `scope`, the global object by default, is a browser
 * document. A runtime is one when its global object carries both `window`
 * and `document` as objects: Node.js, Bun, Deno, and Workers-class
 * runtimes define neither together.
 */
export function isBrowserDocument(scope: object = globalThis): boolean {
  const { window, document } = scope as DocumentScope;
  return isObject(window) && isObject(document);
}

/**
 * Reports whether `scope`, the global object by default, is a browser
 * document, where the browser owns the `User-Agent` header. A browser sets
 * that header itself on every request. Chromium discards a value a script
 * sets; WebKit and Gecko send it, but as a header outside the CORS
 * safelist, so a cross-origin request carrying it needs the server's
 * preflight to admit `user-agent` and fails when it does not. The transport
 * therefore leaves the default `User-Agent` to the browser here and sends
 * it everywhere else.
 */
export function browserOwnsUserAgent(scope: object = globalThis): boolean {
  return isBrowserDocument(scope);
}

/**
 * Reports whether `scope`, the global object by default, has a `fetch` that
 * takes a cache mode: its `Request` carries a `cache` member. A browser
 * page, a browser worker and Node.js do. A Workers-class runtime may not,
 * and one that does not can refuse a request that states a cache mode.
 */
export function supportsCacheMode(scope: object = globalThis): boolean {
  const { Request: request } = scope as { readonly Request?: unknown };
  if (typeof request !== "function") return false;
  const prototype: unknown = request.prototype;
  return isObject(prototype) && "cache" in prototype;
}

/**
 * Reports whether `scope`, the global object by default, is Node.js: its
 * `navigator.userAgent` begins `Node.js/`, as it does in every Node.js
 * version this package supports. Bun, Deno, browsers and Workers-class
 * runtimes name themselves otherwise, so each of them answers `false`.
 */
export function isNodeJs(scope: object = globalThis): boolean {
  const { navigator } = scope as {
    readonly navigator?: { readonly userAgent?: unknown };
  };
  const agent: unknown = isObject(navigator) ? navigator.userAgent : undefined;
  return typeof agent === "string" && agent.startsWith("Node.js/");
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}
