// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from "vitest";
import { serveComputerConnections } from "../src/computer-connection/worker.js";
import type {
  PageToWorker,
  WorkerToPage,
} from "../src/computer-connection/messages.js";

const calls = vi.hoisted(() => ({
  follow: vi.fn<(dock: number) => void>(),
  free: vi.fn<(dock: number) => void>(),
}));

vi.mock("../wasm/pkg/computer_connection.js", () => {
  let generation = 0;
  class WorkerClient {
    readonly id = ++generation;
    event: string | undefined = "docked";
    nextEvent(): unknown {
      const type = this.event;
      this.event = undefined;
      return type === undefined ? undefined : { type };
    }
    nextDeadline(): number | undefined {
      return this.event === "docked" ? Date.now() + 10_000 : undefined;
    }
    tick() {
      this.close();
    }
    takeOutput() {
      return new Uint8Array();
    }
    close() {
      this.event = "edge-ended";
    }
    free() {
      calls.free(this.id);
    }
  }
  return {
    default: () => Promise.resolve(),
    WorkerClient,
    WorkerKey: class {
      certificateRequest() {
        return new Uint8Array();
      }
      publicKey() {
        return new Uint8Array();
      }
      replaceDock(client: WorkerClient) {
        calls.follow(client.id);
      }
    },
  };
});

it("names the requested predecessor even after another dock closes", async () => {
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }
    close() {
      queueMicrotask(() => {
        this.dispatchEvent(new Event("close"));
      });
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  try {
    let listener: ((event: MessageEvent<PageToWorker>) => void) | undefined;
    let reply: ((event: WorkerToPage) => void) | undefined;
    serveComputerConnections({
      addEventListener(_type, accept) {
        listener = accept;
      },
      postMessage(event) {
        if (event.type === "reply") reply?.(event);
      },
    });
    const send = async (data: PageToWorker) => {
      const answer = await new Promise<WorkerToPage>((resolve) => {
        reply = resolve;
        listener?.(new MessageEvent("message", { data }));
      });
      expect(answer).not.toHaveProperty("error");
    };
    await send({ type: "start", ref: 1, module: new ArrayBuffer(0) });
    const open = async (ref: number, predecessor?: number, connect = true) => {
      await send({
        type: "dock",
        ref,
        ...(predecessor === undefined ? {} : { predecessor }),
        url: "wss://example.test",
        serverName: "example.test",
        edgeId: "example",
        edgeRoots: [],
        chain: [],
        lease: new Uint8Array(),
        keepaliveMs: 1000,
      });
      if (connect) sockets.at(-1)?.dispatchEvent(new Event("open"));
    };
    await open(2);
    expect(calls.follow).not.toHaveBeenCalled();
    await open(3, 1);
    await send({ type: "close-dock", ref: 4, dock: 2 });
    await open(5, 1);
    expect(calls.follow.mock.calls).toEqual([[1], [1]]);
    sockets.at(-1)?.close();
    await Promise.resolve();
    await open(6);
    expect(calls.follow.mock.calls).toEqual([[1], [1]]);
    await send({ type: "close-dock", ref: 7, dock: 1 });
    await send({ type: "close-dock", ref: 8, dock: 4 });
    expect(calls.free.mock.calls).toEqual([[2], [3], [1], [4]]);

    // The opening bound includes a socket that never connects.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await open(9, undefined, false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.free).toHaveBeenLastCalledWith(5);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
