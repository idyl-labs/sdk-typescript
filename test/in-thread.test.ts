// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as InThread from "../src/computer-connection/in-thread.js";
import type { WorkerToPage } from "../src/computer-connection/messages.js";

const bytes = new Uint8Array(
  readFileSync(
    new URL("../wasm/pkg/computer_connection_bg.wasm", import.meta.url),
  ),
);

/** The functions the package may obtain and compile its own module with. */
function ownModule() {
  const read = vi.fn(() => bytes);
  vi.spyOn(process, "getBuiltinModule").mockImplementation((id: string) => {
    if (id !== "node:fs") throw new Error("unexpected built-in module");
    return { readFileSync: read };
  });
  return {
    read,
    fetch: vi.spyOn(globalThis, "fetch"),
    compile: vi.spyOn(WebAssembly, "compile"),
  };
}

/** Starts a connection and returns every message it answers with. */
async function start({
  worker,
  module,
}: InThread.ThreadConnection): Promise<WorkerToPage[]> {
  const messages: WorkerToPage[] = [];
  const replied = new Promise<void>((resolve) => {
    worker.addEventListener("message", ({ data }) => {
      messages.push(data);
      if (data.type === "reply") resolve();
    });
  });
  worker.postMessage({ type: "start", ref: 1, module });
  await replied;
  return messages;
}

/** The public key a started connection reported. */
function publicKeyOf(messages: readonly WorkerToPage[]): Uint8Array {
  const key = messages.find((message) => message.type === "key");
  if (key === undefined) throw new Error("the connection reported no key");
  return key.publicKey;
}

let connectInThisThread: typeof InThread.connectInThisThread;

// The package keeps its compiled module for the life of the thread, so each
// test loads the package afresh.
beforeEach(async () => {
  vi.resetModules();
  ({ connectInThisThread } =
    await import("../src/computer-connection/in-thread.js"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("connectInThisThread", () => {
  // Contract: with no module, the package's own is read and compiled once
  // per thread, and the connection runs on it.
  it("compiles the package's module once when given none", async () => {
    const own = ownModule();
    const first = await connectInThisThread();
    const second = await connectInThisThread({});

    expect(first.module).toBeInstanceOf(WebAssembly.Module);
    expect(second.module).toBe(first.module);
    expect(own.read).toHaveBeenCalledTimes(1);
    expect(own.compile).toHaveBeenCalledTimes(1);
    expect(publicKeyOf(await start(first)).length).toBeGreaterThan(0);
  });

  // Contract: a supplied module is returned as it is and the connection runs
  // on it, with nothing fetched, read or compiled.
  it("uses a supplied module and obtains none of its own", async () => {
    const supplied = new WebAssembly.Module(bytes);
    const own = ownModule();
    const connection = await connectInThisThread({ module: supplied });

    expect(connection.module).toBe(supplied);
    expect(await start(connection)).toEqual([
      expect.objectContaining({ type: "key" }),
      { type: "reply", ref: 1, value: undefined },
    ]);
    expect(own.fetch).not.toHaveBeenCalled();
    expect(own.read).not.toHaveBeenCalled();
    expect(own.compile).not.toHaveBeenCalled();
  });

  // Contract: a module from another realm, which is no instance of this
  // realm's `WebAssembly.Module`, is used as any other.
  it("uses a supplied module from another realm", async () => {
    const supplied = runInNewContext("new WebAssembly.Module(bytes)", {
      bytes,
    }) as WebAssembly.Module;
    expect(supplied).not.toBeInstanceOf(WebAssembly.Module);

    const connection = await connectInThisThread({ module: supplied });
    expect(connection.module).toBe(supplied);
    expect(publicKeyOf(await start(connection)).length).toBeGreaterThan(0);
  });

  // Contract: a supplied module serves its own call only: a later call with
  // none still compiles the package's own.
  it("does not keep a supplied module for later calls", async () => {
    const supplied = new WebAssembly.Module(bytes);
    const own = ownModule();
    await connectInThisThread({ module: supplied });
    const { module } = await connectInThisThread();

    expect(module).not.toBe(supplied);
    expect(own.read).toHaveBeenCalledTimes(1);
    expect(own.compile).toHaveBeenCalledTimes(1);
  });

  // Contract: a supplied module is used although the package's own is
  // already compiled, and the package's own stays kept.
  it("leaves the package's compiled module as it was", async () => {
    const supplied = new WebAssembly.Module(bytes);
    const own = ownModule();
    const before = await connectInThisThread();
    const given = await connectInThisThread({ module: supplied });
    const after = await connectInThisThread();

    expect(given.module).toBe(supplied);
    expect(after.module).toBe(before.module);
    expect(own.read).toHaveBeenCalledTimes(1);
    expect(own.compile).toHaveBeenCalledTimes(1);
  });

  // Contract: each call serves a connection of its own, with its own port
  // and key, also when the calls share a module.
  it("serves a separate connection to each call with one module", async () => {
    const supplied = new WebAssembly.Module(bytes);
    const first = await connectInThisThread({ module: supplied });
    const second = await connectInThisThread({ module: supplied });
    expect(second.worker).not.toBe(first.worker);

    const toSecond: WorkerToPage[] = [];
    second.worker.addEventListener("message", ({ data }) => {
      toSecond.push(data);
    });
    const firstKey = publicKeyOf(await start(first));
    expect(toSecond).toEqual([]);

    const secondKey = publicKeyOf(await start(second));
    expect(secondKey).not.toEqual(firstKey);
  });
});
