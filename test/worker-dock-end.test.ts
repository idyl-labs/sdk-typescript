// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from "vitest";
import { serveComputerConnections } from "../src/computer-connection/worker.js";
import type {
  PageToWorker,
  WorkerToPage,
} from "../src/computer-connection/messages.js";

// The compiled client ends a dock's Computer connections and lanes before
// the dock itself.
const events = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("../wasm/pkg/computer_connection.js", () => ({
  default: () => Promise.resolve(),
  WorkerClient: class {
    nextEvent(): unknown {
      return events.shift();
    }
    nextDeadline(): undefined {
      return undefined;
    }
    takeOutput() {
      return new Uint8Array();
    }
    openLane() {
      events.push(
        { type: "computer-ended", computer: 4, reason: "transport" },
        { type: "lane-ended", lane: 3, reason: "closed" },
        { type: "edge-ended", reason: "closed", retryAfterMs: 500 },
      );
      return 3;
    }
    free() {
      return undefined;
    }
  },
  WorkerKey: class {
    certificateRequest() {
      return new Uint8Array();
    }
    publicKey() {
      return new Uint8Array();
    }
  },
}));

// Contract: a page handles the Worker's messages one at a time, so it hears
// that a dock ended before it hears of what the dock carried.
it("reports a dock's end before its connections and lanes", async () => {
  class Socket extends EventTarget {
    close(): void {
      this.dispatchEvent(new Event("close"));
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  try {
    let listener: ((event: MessageEvent<PageToWorker>) => void) | undefined;
    const posted: WorkerToPage[] = [];
    serveComputerConnections({
      addEventListener(_type, accept) {
        listener = accept;
      },
      postMessage(event) {
        posted.push(event);
      },
    });
    const send = async (data: PageToWorker) => {
      listener?.(new MessageEvent("message", { data }));
      await vi.waitFor(() => {
        expect(
          posted.some((m) => m.type === "reply" && m.ref === data.ref),
        ).toBe(true);
      });
    };
    await send({ type: "start", ref: 1, module: new ArrayBuffer(0) });
    await send({
      type: "dock",
      ref: 2,
      url: "wss://example.test",
      serverName: "example.test",
      edgeId: "example",
      edgeRoots: [],
      chain: [],
      lease: new Uint8Array(),
      keepaliveMs: 1000,
    });
    await send({
      type: "open-lane",
      ref: 3,
      dock: 1,
      principal: "spiffe://zone-a.zone.example.test/node/a/data-dock",
    });
    expect(posted.filter((m) => m.type.endsWith("-ended"))).toEqual([
      { type: "dock-ended", dock: 1, reason: "closed", retryAfterMs: 500 },
      { type: "computer-ended", dock: 1, computer: 4, reason: "transport" },
      { type: "lane-ended", dock: 1, lane: 3, reason: "closed" },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
