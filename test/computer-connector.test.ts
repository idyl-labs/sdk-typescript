// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { computerConnector } from "../src/computer-connection/connector.js";
import type {
  ComputerConnector,
  ComputerSessionStream,
  ConnectorApi,
  SessionOpen,
  SessionOutput,
  WorkerPort,
} from "../src/computer-connection/connector.js";
import type {
  PageToWorker,
  WorkerToPage,
} from "../src/computer-connection/messages.js";
import {
  SESSION_TRUST_TYPE,
  SessionTrustError,
} from "../src/computer-connection/trust.js";
import {
  memoryTrustFloor,
  type TrustFloor,
} from "../src/computer-connection/trust-floor.js";
import { FakeIndexedDb } from "./fakes/indexeddb.js";
import { json } from "./fakes/control-plane.js";
import { accountId, subnetSlug } from "./fakes/fetch-queue.js";
import { FakeNetwork, computerRecord } from "./fakes/network.js";
import { handleStateOf, type Computer } from "../src/client/computer.js";
import type {
  SessionTrustResponse,
  TrustKey,
} from "../src/computer-connection/trust.js";
import {
  ERROR_CODE_SESSION_FINAL,
  ERROR_CODE_START_FAILED,
  type ComputerSession as ServedSession,
  type CreateComputerSessionRequest,
} from "../src/api/computer-session.js";
import type { ComputerWatchId, NamespaceId } from "../src/resource/uuid-id.js";
import { encodeBase64 } from "../src/resource/base64.js";
import { FrameError } from "../src/computer-connection/frames.js";
import {
  ApiError,
  CommandSessionError,
  ComputerNotAwakeError,
  TransportError,
} from "../src/errors.js";
import {
  ComputerDesktopNotRunningError,
  ComputerEndpointUnavailableError,
  ComputerNoDesktopError,
  ComputerSessionEndedError,
  ComputerWaitUntilReadyUnsupportedError,
} from "../src/index.js";
import type { FolderListing } from "../src/computer-connection/files.js";
import { computerEndpointApi } from "../src/services/computer-endpoint-sessions.js";
import { runCommand } from "../src/client/exec.js";
import {
  FakeControlPlane,
  errorResponse,
  namespacePathPrefix,
  subnetHost,
} from "./fakes/control-plane.js";

const enc = new TextEncoder();
// The real clock's timer, taken before any test fakes it.
const realSetTimeout = globalThis.setTimeout;

/**
 * Advances fake timers in short steps, with a real pause after each, until
 * `done`, for at most `realMs` of real time: what waits on real
 * asynchronous work, such as a new dock's certificate and verified trust,
 * gets that time whatever the runner's speed.
 */
async function settle(
  done: () => boolean,
  realMs = 15_000,
  stepMs = 10,
): Promise<void> {
  const until = performance.now() + realMs;
  while (!done() && performance.now() < until) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise<void>((resolve) => {
      realSetTimeout(resolve, 5);
    });
  }
}

/**
 * Watches Web Crypto, whose work takes real time under fake timers. The
 * returned function resolves once no call is running or about to follow.
 * `vi.restoreAllMocks` ends the watch.
 */
function cryptoIdle(): () => Promise<void> {
  let running = 0;
  for (const name of ["digest", "importKey", "verify"] as const) {
    const real = crypto.subtle[name].bind(crypto.subtle) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    vi.spyOn(crypto.subtle, name).mockImplementation(((...args: unknown[]) => {
      running++;
      return real(...args).finally(() => {
        running--;
      });
    }) as never);
  }
  return async () => {
    do {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    } while (running > 0);
  };
}

const COMPUTER = "01954e20-7540-7ec4-93ec-14f783e6ab04";
const OTHER = "01954e20-7540-7ec4-93ec-14f783e6ab05";
const EVENT_NAMESPACE = "01954e20-7540-7ec4-93ec-14f783e6ab10" as NamespaceId;
const NODE = "ERERERERERERERERERERERERERERERERERERERERERE";

async function signedTrust(
  version = 1,
  zone = "zone-a",
  events = false,
): Promise<{
  key: TrustKey;
  response: SessionTrustResponse;
}> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, [
    "sign",
    "verify",
  ]);
  const raw = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  const payload = enc.encode(
    JSON.stringify({
      type: SESSION_TRUST_TYPE,
      network: "example.test",
      zone,
      version,
      issuedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      pod: {
        generations: [{ certificateDer: encodeBase64(Uint8Array.of(1)) }],
      },
      ...(events
        ? {
            computerEvents: {
              serverId: "spiffe://zone-a.zone.example.test/service/computer",
              serverRoots: `-----BEGIN CERTIFICATE-----\n${encodeBase64(Uint8Array.of(2))}\n-----END CERTIFICATE-----`,
            },
          }
        : {}),
      dataFabric: {
        endpoint: "data.zone-a.zone.example.test:443",
        serverId: "spiffe://zone-a.zone.example.test/fabric/data",
        serverRoots: `-----BEGIN CERTIFICATE-----\n${encodeBase64(Uint8Array.of(2))}\n-----END CERTIFICATE-----`,
      },
    }),
  );
  const message = new Uint8Array([
    ...enc.encode(`idyl-trust-digest/1\n${SESSION_TRUST_TYPE}\n`),
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", payload)),
  ]);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message),
  );
  return {
    key: { keyId: "k1", publicKey: raw },
    response: {
      bundle: {
        payload: encodeBase64(payload),
        signatures: [{ keyId: "k1", signature: encodeBase64(signature) }],
      },
    },
  };
}

function frame(json: unknown): Uint8Array {
  const body = enc.encode(JSON.stringify(json));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

/** What the edge holds of one dock. */
interface EdgeDock {
  readonly notAfterMs: number;
  /** A successor was welcomed while both certificates were current. */
  replaced: boolean;
  sealed: boolean;
  /** The Computer connections and service streams its lanes carry. */
  readonly streams: Set<string>;
  readonly expiry: ReturnType<typeof setTimeout>;
}

/**
 * A Worker that answers like the real one: it docks, opens lanes and
 * Computer connections, and runs an endpoint that answers `open` with
 * `opened` and echoes stdin as stdout. Every request is recorded.
 *
 * Behind it, the edge ends a dock when its certificate ends. A dock that
 * was replaced in time and still carries a stream is sealed: its streams go
 * on, every new lane and Computer connection is refused, and it closes with
 * its last stream. Any other dock is closed. An endpoint refuses a client
 * whose certificate has ended.
 */
class FakeWorker implements WorkerPort {
  readonly requests: PageToWorker[] = [];
  /** When each certificate ends, by its chain's first bytes. */
  readonly certificates = new WeakMap<Uint8Array, number>();
  readonly #edge = new Map<number, EdgeDock>();
  /**
   * What the next Computer connections reach, in order: an epoch, a
   * refusal, or silence, a connection that is never established; after
   * the list, epoch 12.
   */
  readonly next: (
    | { epoch: number }
    | { refuse: string; code?: number }
    | { failed: string }
    | { holdReset: (release: () => void) => void }
    | { silent: true }
  )[] = [];
  /** The frames each stream was sent, as JSON, by stream handle. */
  readonly sent = new Map<number, unknown[]>();
  /** The Computer connection each stream was opened on, by stream handle. */
  readonly streamsOn = new Map<number, number>();
  /** Whether the endpoint answers stdin with the same bytes as stdout. */
  echo = true;
  /** How long an endpoint takes to answer a new connection, in milliseconds. */
  bootMs = 0;
  /** How many of the next docks fail to reach the edge. */
  unreachable = 0;
  /** How far the edge's clock runs ahead of the page's, in milliseconds. */
  aheadMs = 0;
  #edgeNow(): number {
    return Date.now() + this.aheadMs;
  }
  /**
   * Whether a write or finish on a stream the endpoint has ended is refused,
   * as the Worker refuses one on a stream it no longer holds; `refused`
   * counts the refusals.
   */
  refuseEnded = false;
  refused = 0;
  readonly #endedStreams = new Set<number>();
  /**
   * Whether the next stream's open finds its connection closed: the
   * connection ends and the open is refused.
   */
  closeOnStream = false;
  /**
   * The frame the endpoint answers each `open` with; `undefined` leaves the
   * open unanswered.
   */
  answerOpen: unknown = { type: "opened", session: "s-1" };
  /**
   * The answers of the next opens, in order, each sent `afterMs` after its
   * open, or at once; an open after the list is answered with
   * `answerOpen`.
   */
  readonly answers: { frame: unknown; afterMs?: number }[] = [];
  /** Raw bytes the endpoint sends right after its answer to an open. */
  afterOpened: Uint8Array | undefined;
  /**
   * The streams whose open named `system-console`, `desktop` or `desktop-view`: every byte written on
   * them after the open is raw, recorded here by stream handle.
   */
  readonly raw = new Map<number, Uint8Array[]>();
  /** The lanes opened, in order, and those the edge has ended. */
  readonly lanes: number[] = [];
  /**
   * Draining lanes reset further connections with `drainCode`. With
   * `drainEvery` the edge drains even the replacement lanes.
   */
  readonly draining = new Set<number>();
  drainEvery = false;
  drainCode = 0x20;
  readonly #endedLanes = new Set<number>();
  /** The lane each Computer connection was opened on, by handle. */
  readonly #computersOn = new Map<number, number>();
  #listener: ((event: MessageEvent<WorkerToPage>) => void) | undefined;
  #last: { dock: number; computer: number; stream: number } | undefined;
  #handle = 1;
  #dock = 0;
  events = false;
  #eventDock = 0;
  change(): void {
    this.#emit({
      type: "service-data",
      dock: this.#eventDock,
      service: 1,
      bytes: frame({
        type: "event",
        namespaceId: EVENT_NAMESPACE,
        part: "reread",
      }),
    });
  }
  endEvents(): void {
    this.#emit({
      type: "service-ended",
      dock: this.#eventDock,
      service: 1,
      reason: "closed",
    });
  }
  readonly #ended = new Set<number>();

  readonly openedStreams: { dock: number; computer: number; stream: number }[] =
    [];

  answerStream(index: number, answer: unknown): void {
    const path = this.openedStreams[index];
    if (!path) throw new Error("no such stream");
    this.#emit({ type: "data", ...path, bytes: frame(answer) });
  }

  endSessionStream(dock: number, index: number): void {
    const path = this.openedStreams.filter((s) => s.dock === dock)[index];
    if (path === undefined) throw new Error("no such stream");
    this.#emit({ type: "stream-ended", ...path, broken: false });
  }
  loseDock(dock: number, reason = "connection closed"): void {
    this.#forget(dock);
    this.#emit({ type: "dock-ended", dock, reason });
  }

  #forget(dock: number): void {
    this.#ended.add(dock);
    clearTimeout(this.#edge.get(dock)?.expiry);
    this.#edge.delete(dock);
  }

  #endOf(chain: readonly Uint8Array[]): number {
    const leaf = chain[0];
    return (leaf && this.certificates.get(leaf)) ?? Infinity;
  }

  /** Ends, as the edge does, every dock whose certificate has ended. */
  expire(): void {
    for (const [dock, held] of [...this.#edge]) {
      if (held.sealed || this.#edgeNow() < held.notAfterMs) continue;
      if (held.replaced && held.streams.size > 0) held.sealed = true;
      else this.loseDock(dock, "dock authorization expired");
    }
  }

  /** Ends a lane's stream on `dock`, and a sealed dock with its last one. */
  #streamEnded(dock: number, stream: string): void {
    const held = this.#edge.get(dock);
    if (held?.streams.delete(stream) && held.sealed && held.streams.size === 0)
      this.loseDock(dock, "dock authorization expired");
  }

  /** Sends `json` as one frame on the last stream opened. */
  deliver(json: unknown): void {
    if (this.#last === undefined) throw new Error("no stream is open");
    this.#emit({ type: "data", ...this.#last, bytes: frame(json) });
  }

  /** Sends raw `bytes` on the last stream opened. */
  deliverRaw(bytes: Uint8Array): void {
    if (this.#last === undefined) throw new Error("no stream is open");
    this.#emit({ type: "data", ...this.#last, bytes });
  }

  /**
   * Ends the last stream opened, as the Computer ending it does, or as a
   * broken one ends when `broken`.
   */
  endStream(broken = false): void {
    if (this.#last === undefined) throw new Error("no stream is open");
    this.#endedStreams.add(this.#last.stream);
    this.#emit({ type: "stream-ended", ...this.#last, broken });
  }

  /** Ends the last stream's connection without ending its lane or dock. */
  endComputer(): void {
    if (this.#last === undefined) throw new Error("no stream is open");
    const { dock, computer } = this.#last;
    this.#emit({ type: "computer-ended", dock, computer, reason: "transport" });
  }

  /**
   * Ends `lane` after it was ready, as the edge closing it does: the Worker
   * ends the Computer connections on it, and refuses any later one there.
   */
  endLane(lane: number): void {
    this.#endedLanes.add(lane);
    this.#emit({
      type: "lane-ended",
      dock: this.#dock,
      lane,
      reason: "closed",
    });
    for (const [computer, on] of this.#computersOn) {
      if (on !== lane) continue;
      this.#emit({
        type: "computer-ended",
        dock: this.#dock,
        computer,
        reason: "transport",
      });
    }
  }

  /** Requests the Worker refused because they named a dock that had ended. */
  deadDock = 0;

  /** Ends the dock the last Computer connection was opened on. */
  endCurrent(retryAfterMs: number): void {
    const dock = this.openedStreams.at(-1)?.dock ?? this.#dock;
    this.#forget(dock);
    this.#emit({
      type: "dock-ended",
      dock,
      reason: "connection closed",
      retryAfterMs,
    });
  }

  /**
   * Ends the current dock, as a closed WebSocket does. With `asWorker` it
   * then ends each Computer connection and lane on it, in the order the
   * Worker reports a dock the edge closed: the dock comes first.
   */
  endDock(retryAfterMs?: number, asWorker = false): void {
    for (const message of this.#dockEnd(retryAfterMs, asWorker))
      this.#emit(message);
  }

  /**
   * Ends the current dock as the Worker tells a page of it: each message is
   * a task of its own, and promises settle between two of them.
   */
  async endDockByTasks(): Promise<void> {
    for (const message of this.#dockEnd(undefined, true)) {
      this.#emit(message);
      await new Promise<void>((resolve) => {
        realSetTimeout(resolve, 0);
      });
    }
  }

  #dockEnd(retryAfterMs: number | undefined, asWorker: boolean) {
    const dock = this.#dock;
    this.#forget(dock);
    const messages: WorkerToPage[] = [
      {
        type: "dock-ended",
        dock,
        reason: "connection closed",
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      },
    ];
    if (!asWorker) return messages;
    for (const [computer, lane] of this.#computersOn) {
      if (this.#endedLanes.has(lane)) continue;
      messages.push({
        type: "computer-ended",
        dock,
        computer,
        reason: "transport",
      });
    }
    for (const lane of this.lanes) {
      if (this.#endedLanes.has(lane)) continue;
      this.#endedLanes.add(lane);
      messages.push({ type: "lane-ended", dock, lane, reason: "closed" });
    }
    return messages;
  }

  addEventListener(
    _type: "message",
    listener: (event: MessageEvent<WorkerToPage>) => void,
  ): void {
    this.#listener = listener;
  }

  pause?: PageToWorker["type"];
  resume?: () => void;

  postMessage(message: PageToWorker): void {
    this.requests.push(message);
    if (message.type === "close-dock")
      clearTimeout(this.#edge.get(message.dock)?.expiry);
    if (this.pause === message.type) {
      this.resume = () => {
        this.#answer(message);
      };
      return;
    }
    queueMicrotask(() => {
      this.#answer(message);
    });
  }

  #emit(message: WorkerToPage): void {
    this.#listener?.({ data: message } as MessageEvent<WorkerToPage>);
    if (message.type === "computer-ended")
      this.#streamEnded(message.dock, `computer ${String(message.computer)}`);
    if (message.type === "service-ended")
      this.#streamEnded(message.dock, "service");
  }

  #answer(m: PageToWorker): void {
    const reply = (value?: unknown): void => {
      this.#emit({ type: "reply", ref: m.ref, value });
    };
    this.expire();
    if ("dock" in m && this.#ended.has(m.dock)) {
      this.deadDock++;
      this.#emit({ type: "reply", ref: m.ref, error: "no such dock" });
      return;
    }
    switch (m.type) {
      case "start":
        reply();
        this.#emit({
          type: "key",
          certificateRequest: Uint8Array.of(9, 9),
          publicKey: Uint8Array.of(7),
        });
        return;
      case "dock": {
        const dock = ++this.#dock;
        reply(dock);
        const notAfterMs = this.#endOf(m.chain);
        if (this.unreachable > 0) {
          this.unreachable--;
          this.loseDock(dock);
          return;
        }
        if (notAfterMs <= this.#edgeNow()) {
          this.loseDock(dock, "dock authorization expired");
          return;
        }
        const previous = this.#edge.get(m.predecessor ?? 0);
        if (previous && this.#edgeNow() < previous.notAfterMs)
          previous.replaced = true;
        this.#edge.set(dock, {
          notAfterMs,
          replaced: false,
          sealed: false,
          streams: new Set(),
          // Node.js keeps a timer this long only when it fits 31 bits.
          expiry: setTimeout(
            () => {
              this.expire();
            },
            Math.min(notAfterMs - Date.now(), 2 ** 31 - 1),
          ),
        });
        this.#emit({
          type: "docked",
          dock,
          serviceLaneProfile: this.events ? "client-service-lanes/1" : "",
        });
        return;
      }
      case "close-dock":
        reply();
        this.loseDock(m.dock);
        return;
      case "open-service":
        this.#eventDock = m.dock;
        this.#edge.get(m.dock)?.streams.add("service");
        reply(1);
        return;
      case "close-service":
        reply();
        this.#streamEnded(m.dock, "service");
        return;
      case "close-computer":
        reply();
        this.#streamEnded(m.dock, `computer ${String(m.computer)}`);
        return;
      case "service-write":
        reply();
        this.change();
        return;
      case "open-service-lane":
      case "open-lane": {
        const lane = this.#handle++;
        this.lanes.push(lane);
        reply(lane);
        this.#emit(
          this.#edge.get(m.dock)?.sealed === true
            ? { type: "lane-ended", dock: m.dock, lane, reason: "refused" }
            : { type: "lane-ready", dock: m.dock, lane },
        );
        return;
      }
      case "open-computer": {
        if (this.#endedLanes.has(m.lane)) {
          this.#emit({ type: "reply", ref: m.ref, error: "no such lane" });
          return;
        }
        const computer = this.#handle++;
        this.#computersOn.set(computer, m.lane);
        reply(computer);
        const reset = (): void => {
          this.#emit({
            type: "computer-ended",
            dock: m.dock,
            computer,
            reason: "transport",
            reset: this.drainCode,
          });
        };
        if (this.drainEvery || this.draining.has(m.lane)) {
          reset();
          return;
        }
        const held = this.#edge.get(m.dock);
        if (held?.sealed === true) {
          this.#emit({
            type: "computer-ended",
            dock: m.dock,
            computer,
            reason: "transport",
            reset: 0x20,
          });
          return;
        }
        held?.streams.add(`computer ${String(computer)}`);
        const next = this.next.shift() ?? { epoch: 12 };
        if ("holdReset" in next) {
          next.holdReset(reset);
          return;
        }
        if ("silent" in next) return;
        if ("failed" in next) {
          this.#emit({
            type: "computer-ended",
            dock: m.dock,
            computer,
            reason: next.failed,
          });
          return;
        }
        if ("epoch" in next) {
          const { epoch } = next;
          const answer = (): void => {
            if (this.#ended.has(m.dock)) return;
            this.#emit(
              this.#endOf(m.chain) <= Date.now()
                ? {
                    type: "computer-ended",
                    dock: m.dock,
                    computer,
                    reason: "certificate expired",
                  }
                : {
                    type: "computer-established",
                    dock: m.dock,
                    computer,
                    epoch: String(epoch),
                  },
            );
          };
          if (this.bootMs === 0) answer();
          else setTimeout(answer, this.bootMs);
        } else {
          this.#emit({
            type: "computer-ended",
            dock: m.dock,
            computer,
            reason: next.refuse,
            refusal: next.code ?? 3,
          });
        }
        return;
      }
      case "open-stream": {
        if (this.closeOnStream) {
          this.closeOnStream = false;
          this.#emit({
            type: "computer-ended",
            dock: m.dock,
            computer: m.computer,
            reason: "closed",
          });
          this.#emit({ type: "reply", ref: m.ref, error: "no such computer" });
          return;
        }
        const stream = this.#handle++;
        this.streamsOn.set(stream, m.computer);
        this.openedStreams.push({ dock: m.dock, computer: m.computer, stream });
        reply(stream);
        return;
      }
      case "write":
      case "finish": {
        if (this.refuseEnded && this.#endedStreams.has(m.stream)) {
          this.refused++;
          this.#emit({
            type: "reply",
            ref: m.ref,
            error: `${m.type}: Unknown`,
          });
          return;
        }
        if (m.type === "finish") {
          reply();
          return;
        }
        reply();
        const rawSent = this.raw.get(m.stream);
        if (rawSent !== undefined) {
          rawSent.push(m.bytes);
          return;
        }
        const text = new TextDecoder().decode(m.bytes.subarray(4));
        const sent = JSON.parse(text) as {
          type: string;
          data?: string;
          mode?: string;
        };
        const log = this.sent.get(m.stream) ?? [];
        log.push(sent);
        this.sent.set(m.stream, log);
        if (sent.type === "open") {
          this.#last = { dock: m.dock, computer: m.computer, stream: m.stream };
          if (
            sent.mode === "system-console" ||
            sent.mode === "desktop" ||
            sent.mode === "desktop-view"
          ) {
            this.raw.set(m.stream, []);
          }
          const queued = this.answers.shift();
          const answered =
            queued === undefined ? this.answerOpen : queued.frame;
          if (answered === undefined) return;
          const answer = frame(answered);
          const after = this.afterOpened ?? new Uint8Array(0);
          const bytes = new Uint8Array(answer.length + after.length);
          bytes.set(answer);
          bytes.set(after, answer.length);
          const send = (): void => {
            this.#emit({
              type: "data",
              dock: m.dock,
              computer: m.computer,
              stream: m.stream,
              bytes,
            });
          };
          if (queued?.afterMs === undefined) send();
          else setTimeout(send, queued.afterMs);
        } else if (sent.type === "stdin" && this.echo) {
          this.#emit({
            type: "data",
            dock: m.dock,
            computer: m.computer,
            stream: m.stream,
            bytes: frame({ type: "stdout", data: sent.data }),
          });
        }
        return;
      }
      default:
        reply();
    }
  }
}

function served(
  request: CreateComputerSessionRequest,
  epoch = 12,
  sequence = 3,
): ServedSession {
  return {
    id: "01954e20-7540-7ec4-93ec-14f783e6ab20" as ServedSession["id"],
    computer: COMPUTER as ServedSession["computer"],
    spec: request,
    status: {
      phase: "ready",
      readyBy: "2026-01-02T03:06:05Z",
      endpoint: {
        requestId: request.idempotencyKey ?? "",
        mode: request.endpoint?.mode ?? "",
        epoch,
        runtimeInstance: "task-3",
        placement: {
          node: NODE,
          hostPod: "01954e20-7540-7ec4-93ec-14f783e6ab17",
          sequence,
        },
      },
    },
  };
}

interface Harness {
  readonly connector: ComputerConnector;
  readonly worker: FakeWorker;
  readonly creates: CreateComputerSessionRequest[];
  /** Whether each create's session is still wanted, in the creates' order. */
  readonly wanted: (() => boolean)[];
  /** The session reads the connector made, in order. */
  readonly reads: {
    readonly computer: string;
    readonly session: string;
    readonly signal: AbortSignal;
  }[];
  release: (() => void) | undefined;
}

/**
 * One answer of the fake session read: the session as it now is, derived
 * from the session the create's request would serve ready, or a failure.
 */
type ReadAnswer = (session: ServedSession) => ServedSession | Error;

async function harness(
  options: {
    holdCreate?: boolean;
    certificateGate?: Promise<void>;
    answer?: (session: ServedSession) => ServedSession;
    known?: { epoch: number; sequence: number };
    failTrustOnce?: boolean;
    certifying?: () => void;
    refuseCreate?: Error;
    /**
     * Refuses the nth create, counted from 1, up to `last`, by default only
     * it, with this error or the one made for its number.
     */
    refuseCreateAt?: {
      readonly n: number;
      readonly last?: number;
      readonly error: Error | ((n: number) => Error);
    };
    /** Holds only the nth create, counted from 1, until `release`. */
    holdCreateAt?: number;
    renewals?: string[][];
    renew?: ConnectorApi["renewSessions"];
    /** Records each cancel as [computer, session]. */
    cancels?: string[][];
    client?: "sdk" | "console" | "cli";
    events?: boolean;
    trustVersion?: number;
    trustZone?: string;
    scope?: string;
    trustFloor?: TrustFloor | "default";
    pinAnotherKey?: boolean;
    build?: typeof computerConnector;
    /** The reads' answers in order; the last one repeats. */
    reads?: readonly ReadAnswer[];
  } = {},
): Promise<Harness> {
  const trust = await signedTrust(
    options.trustVersion,
    options.trustZone,
    options.events,
  );
  const pinned =
    options.pinAnotherKey === true ? (await signedTrust()).key : trust.key;
  const worker = new FakeWorker();
  worker.events = options.events ?? false;
  const h: Harness = {
    connector: undefined as unknown as ComputerConnector,
    worker,
    creates: [],
    wanted: [],
    reads: [],
    release: undefined,
  };
  const api: ConnectorApi = {
    certify: async (request) => {
      await options.certificateGate;
      options.certifying?.();
      expect(request).toEqual(Uint8Array.of(9, 9));
      const leaf = Uint8Array.of(5);
      const notAfterMs = Date.now() + 3_600_000;
      worker.certificates.set(leaf, notAfterMs);
      return {
        chain: [leaf],
        admissionLease: Uint8Array.of(6),
        notAfterMs,
      };
    },
    sessionTrust: () => {
      if (options.failTrustOnce === true) {
        options.failTrustOnce = false;
        return Promise.reject(new Error("unavailable"));
      }
      return Promise.resolve({
        scope: options.scope ?? "zone-a",
        response: trust.response,
      });
    },
    createSession: (_computer, request, wanted) => {
      h.creates.push(request);
      h.wanted.push(wanted);
      if (options.refuseCreate !== undefined) {
        return Promise.reject(options.refuseCreate);
      }
      const refused = options.refuseCreateAt;
      if (
        refused !== undefined &&
        h.creates.length >= refused.n &&
        h.creates.length <= (refused.last ?? refused.n)
      ) {
        return Promise.reject(
          typeof refused.error === "function"
            ? refused.error(h.creates.length)
            : refused.error,
        );
      }
      const answer = (options.answer ?? ((s) => s))(served(request));
      if (!options.holdCreate && options.holdCreateAt !== h.creates.length) {
        return Promise.resolve(answer);
      }
      return new Promise((resolve) => {
        h.release = () => {
          resolve(answer);
        };
      });
    },
    readSession: (computer, session, signal) => {
      h.reads.push({ computer, session, signal });
      const answers = options.reads ?? [];
      const answer = answers[Math.min(h.reads.length, answers.length) - 1];
      const request = h.creates.at(-1);
      if (answer === undefined || request === undefined) {
        return Promise.reject(new Error("the test states no read answer"));
      }
      const read = answer(served(request));
      return read instanceof Error
        ? Promise.reject(read)
        : Promise.resolve(read);
    },
    renewSessions: (computer, sessions, over) => {
      options.renewals?.push([...sessions]);
      return options.renew?.(computer, sessions, over) ?? Promise.resolve();
    },
    cancelSession: (computer, session) => {
      options.cancels?.push([computer, session]);
      return Promise.resolve();
    },
    createWatch: () =>
      options.events === true
        ? Promise.resolve({
            id: "01954e20-7540-7ec4-93ec-14f783e6ab71" as ComputerWatchId,
            namespaceId: EVENT_NAMESPACE,
            namespace: "default",
            subnet: "550000000002",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            ticket: "ticket-1",
          })
        : Promise.reject(new Error("the test creates no watch")),
  };
  const known = options.known;
  const build = options.build ?? computerConnector;
  (h as { connector: ComputerConnector }).connector = build({
    worker,
    module: {},
    network: "example.test",
    trustKeys: [pinned],
    ...(options.trustFloor === "default"
      ? {}
      : { trustFloor: options.trustFloor ?? memoryTrustFloor() }),
    account: () => Promise.resolve("550000000001"),
    api,
    ...(options.client === undefined ? {} : { client: options.client }),
    edgeUrl: (zone) =>
      `wss://edge.${zone}.zone.example.test/hyperplane/fallback/1`,
    ...(known === undefined
      ? {}
      : {
          placements: {
            load: () =>
              JSON.stringify({
                requestId: "old",
                mode: "shell",
                epoch: known.epoch,
                runtimeInstance: "task-2",
                placement: {
                  node: NODE,
                  hostPod: "01954e20-7540-7ec4-93ec-14f783e6ab17",
                  sequence: known.sequence,
                },
              }),
            save: () => undefined,
          },
        }),
  });
  return h;
}

/** What a terminal session states. */
const TERMINAL = {
  tty: true,
  size: { cols: 80, rows: 24 },
  term: "xterm",
} as const;

async function first(
  output: ReadableStream<SessionOutput>,
  n: number,
): Promise<SessionOutput[]> {
  const reader = output.getReader();
  const out: SessionOutput[] = [];
  while (out.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    out.push(value);
  }
  reader.releaseLock();
  return out;
}

describe("client dock succession", () => {
  const half = 1_800_000;
  const timers = () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
  };
  const openings = (worker: FakeWorker) =>
    worker.requests.filter((r) => r.type === "dock");
  const paths = (worker: FakeWorker) =>
    worker.requests.filter((r) => r.type === "open-stream").map((r) => r.dock);
  const closed = (worker: FakeWorker) =>
    worker.requests.filter((r) => r.type === "close-dock").map((r) => r.dock);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function advance(worker: FakeWorker, count: number) {
    await vi.advanceTimersByTimeAsync(half);
    await settle(() => openings(worker).length >= count, 500);
    expect(openings(worker)).toHaveLength(count);
  }

  it("keeps a terminal and piped input across three certificate lives", async () => {
    timers();
    const { worker, connector, creates } = await harness();
    try {
      const terminal = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      const pipe = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["cat"],
      });
      pipe.write(enc.encode("in"));
      expect(await first(pipe.output, 2)).toMatchObject([
        { type: "opened" },
        { type: "stdout", data: enc.encode("in") },
      ]);
      expect(await first(terminal.output, 1)).toMatchObject([
        { type: "opened" },
      ]);
      await advance(worker, 2);
      const next = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      expect(paths(worker)).toEqual([1, 1, 2]);
      next.close();
      worker.endStream();
      for (let n = 3; n <= 7; n++) await advance(worker, n);
      expect(closed(worker)).not.toContain(1);
      expect(closed(worker)).toEqual(expect.arrayContaining([2, 3, 4, 5]));
      for (const s of [terminal, pipe]) {
        s.write(enc.encode("tail"));
        expect(await first(s.output, 1)).toEqual([
          { type: "stdout", data: enc.encode("tail") },
        ]);
      }
      expect(creates).toHaveLength(3);
      expect(paths(worker)).toEqual([1, 1, 2]);
      terminal.close();
      worker.endSessionStream(1, 0);
      expect(closed(worker)).not.toContain(1);
      pipe.close();
      worker.endSessionStream(1, 1);
      expect(closed(worker)).toContain(1);
      expect(worker.deadDock).toBe(0);
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("keeps a second Computer on the protected dock during the final seconds", async () => {
    timers();
    let available = true;
    const { worker, connector, creates } = await harness({
      certifying: () => {
        if (!available) throw new Error("unavailable");
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      available = false;
      await vi.advanceTimersByTimeAsync(2 * half - 20_000);
      await settle(() => openings(worker).length === 2, 500);
      expect(openings(worker)[1]?.predecessor).toBe(1);
      const pipe = await connector.open(OTHER, {
        mode: "exec",
        command: ["cat"],
      });
      pipe.write(enc.encode("before"));
      await first(pipe.output, 2);
      await vi.advanceTimersByTimeAsync(20_000);
      // The last connection made with the expiring certificate has no
      // successor of its own. Only the predecessor can keep streams.
      if (!closed(worker).includes(2)) worker.loseDock(2);
      pipe.write(enc.encode("after"));
      expect(await first(pipe.output, 1)).toEqual([
        { type: "stdout", data: enc.encode("after") },
      ]);
      expect(paths(worker)).toEqual([1, 1]);
      expect(creates).toHaveLength(2);
      pipe.close();
      shell.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each([
    [0, 3_000, 503],
    [5_000, 6_250, 503],
    [600_000, 675_000, 503],
    [10_000, 12_500, 409],
  ])(
    "paces the first certificate failure with a %i ms floor",
    async (retryAfterMs, wait, status) => {
      timers();
      const failure = new ApiError({ status, message: "", retryAfterMs });
      let attempts = 0;
      const { connector, creates } = await harness({
        certifying: () => {
          if (++attempts === 1) throw failure;
        },
      });
      try {
        await expect(connector.ready()).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(wait - 1);
        await expect(connector.ready()).rejects.toBe(failure);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await connector.ready();
        expect(attempts).toBe(2);
        expect(creates).toHaveLength(0);
      } finally {
        connector.close();
      }
    },
  );

  // Contract: with no certificate in use, the pause between requests starts
  // in seconds and doubles, and an open never waits out more than half a
  // minute of it. Opens inside the pause send nothing, and opens after it
  // share one request.
  it("doubles the first pause and shares each attempt", async () => {
    timers();
    const error = new ApiError({ status: 503, message: "" });
    let attempts = 0;
    let down = true;
    const { connector, creates } = await harness({
      certifying: () => {
        attempts++;
        if (down) throw error;
      },
    });
    try {
      for (const ms of [
        3000, 6000, 12000, 24000, 24000, 24000, 24000, 24000, 24000,
      ]) {
        await expect(connector.ready()).rejects.toBe(error);
        const before = attempts;
        await vi.advanceTimersByTimeAsync(ms - 1);
        await expect(
          connector.open(COMPUTER, { mode: "shell", ...TERMINAL }),
        ).rejects.toBe(error);
        expect(attempts).toBe(before);
        expect(creates).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
      }
      down = false;
      await Promise.all(Array.from({ length: 32 }, () => connector.ready()));
      expect(attempts).toBe(10);
    } finally {
      connector.close();
    }
  });

  it("handles failed trust during an edge pause after a recorded failure", async () => {
    timers();
    const error = new ApiError({ status: 503, message: "" });
    let attempts = 0;
    const options = {
      failTrustOnce: false,
      certifying: () => {
        if (++attempts > 1) throw error;
      },
    };
    const { connector, worker, creates } = await harness(options);
    try {
      await connector.ready();
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      await vi.advanceTimersByTimeAsync(2 * half - 10_000);
      const failed = attempts;
      expect(failed).toBeGreaterThan(1);
      shell.close();
      worker.endStream();
      worker.endCurrent(20_000);
      // The certificate ends while the edge still defers the next dock.
      await vi.advanceTimersByTimeAsync(10_000);
      options.failTrustOnce = true;
      const retry = connector.ready().catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(attempts).toBe(failed);
      await vi.advanceTimersByTimeAsync(1);
      expect(await retry).toEqual(new Error("unavailable"));
      expect(creates).toHaveLength(1);
    } finally {
      connector.close();
    }
  });

  it.each([
    [0, 1_620_000],
    [1, 1_980_000],
  ])("draws the renewal boundary with random value %i", async (draw, ms) => {
    timers();
    vi.mocked(Math.random).mockReturnValue(draw);
    let attempts = 0;
    const { connector } = await harness({
      certifying: () => {
        attempts++;
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(2);
    } finally {
      connector.close();
    }
  });

  it("keeps an issuer pause longer than both expiry and the recovery window", async () => {
    timers();
    const failure = new ApiError({
      status: 503,
      message: "",
      retryAfterMs: 2_400_000,
    });
    let attempts = 0;
    const { worker, connector, creates } = await harness({
      certifying: () => {
        if (++attempts === 2) throw failure;
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      await vi.advanceTimersByTimeAsync(2 * half + 1_000);
      await settle(() => openings(worker).length >= 2, 500);
      const open = () =>
        connector.open(OTHER, { mode: "exec", command: ["true"] });
      expect(attempts).toBe(2);
      await expect(open()).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(673_999);
      await expect(open()).rejects.toBe(failure);
      expect(creates).toHaveLength(1);
      expect(attempts).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      const next = await open();
      expect(attempts).toBe(3);
      shell.close();
      next.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("keeps late opens behind certification after background recovery ends", async () => {
    timers();
    let failure: Error = new Error("issuer unavailable");
    let attempts = 0;
    let down = true;
    let checks = 0;
    const options = {
      trustFloor: {
        accept: () => {
          checks++;
          return Promise.resolve();
        },
      },
      certificateGate: Promise.resolve(),
      certifying: () => {
        if (++attempts > 1 && down) throw failure;
      },
    };
    const { connector, creates } = await harness(options);
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      await vi.advanceTimersByTimeAsync(2 * half + 181_000);
      const before = attempts;
      let resume!: () => void;
      options.certificateGate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const open = () =>
        connector.open(OTHER, { mode: "exec", command: ["true"] });
      const verified = checks;
      const pending = expect(open()).rejects.toBe(failure);
      await settle(() => checks > verified);
      await vi.advanceTimersByTimeAsync(0);
      const beforeReply = creates.length;
      resume();
      await pending;
      expect(checks).toBeGreaterThan(verified);
      expect(beforeReply).toBe(1);
      expect(creates).toHaveLength(1);
      await expect(open()).rejects.toBe(failure);
      expect(attempts).toBe(before + 1);
      // A later attempt can extend the pause. Nothing left in the
      // background spends that time sending more requests.
      await vi.advanceTimersByTimeAsync(300_000);
      failure = new ApiError({
        status: 503,
        message: "",
        retryAfterMs: 360_000,
      });
      await expect(open()).rejects.toBe(failure);
      down = false;
      await vi.advanceTimersByTimeAsync(434_999);
      await expect(open()).rejects.toBe(failure);
      expect(attempts).toBe(before + 2);
      expect(creates).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const next = await open();
      expect(creates).toHaveLength(2);
      next.close();
      shell.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("sends one request a pause across successive bursts of expired opens", async () => {
    timers();
    const random = vi
      .spyOn(Math, "random")
      .mockReturnValueOnce(0.5)
      .mockReturnValue(0);
    const failure = new Error("issuer unavailable");
    let attempts = 0;
    const { connector, creates } = await harness({
      certifying: () => {
        if (++attempts > 1) throw failure;
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      await vi.advanceTimersByTimeAsync(2 * half + 1_000);
      const before = attempts;
      const bursts = async () => {
        for (let i = 0; i < 3; i++) {
          const burst = Array.from({ length: 64 }, () =>
            expect(
              connector.open(OTHER, { mode: "exec", command: ["true"] }),
            ).rejects.toBe(failure),
          );
          await Promise.all(burst);
        }
      };
      await bursts();
      expect(attempts).toBe(before);
      // The first pause after the end is two seconds here, the next four.
      await vi.advanceTimersByTimeAsync(1_001);
      await bursts();
      expect(attempts).toBe(before + 1);
      expect(creates).toHaveLength(1);
      shell.close();
    } finally {
      random.mockRestore();
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("retries one failed renewal before the final opening", async () => {
    timers();
    // Drawn in turn: the first renewal at half-life, its retry after the
    // shortest pause, and the new dock's own renewal at half-life, which is
    // after the time this test lets pass.
    const random = vi
      .spyOn(Math, "random")
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0)
      .mockReturnValue(0.5);
    let attempts = 0;
    const { worker, connector } = await harness({
      certifying: () => {
        if (++attempts === 2) throw new Error("temporarily unavailable");
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      // Stop at the retry while the real trust check runs on the fake clock.
      await vi.advanceTimersByTimeAsync(half + 60_000);
      await settle(() => openings(worker).length === 2, 500);
      expect(attempts).toBe(3);
      expect(openings(worker).map((r) => r.predecessor)).toEqual([
        undefined,
        1,
      ]);
      await vi.advanceTimersByTimeAsync(half - 89_000);
      const next = await connector.open(OTHER, {
        mode: "exec",
        command: ["true"],
      });
      expect(paths(worker)).toEqual([1, 2]);
      next.close();
      shell.close();
    } finally {
      random.mockRestore();
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  // Contract: while the issuer fails, the pause between renewals doubles
  // from two minutes to at most five minutes, each drawn from the upper half of
  // its bound, and a pause the platform asks for is kept in full; the final
  // opening on the held certificate still happens 30 s before it ends.
  for (const [name, failure, expected] of [
    // At half-life, again after 60 s and 120 s, then every 150 s.
    ["fails", new Error("unavailable"), 13],
    [
      "asks for ten minutes",
      new ApiError({ status: 503, message: "", retryAfterMs: 600_000 }),
      3,
    ],
  ] as const) {
    it("paces renewals while the issuer " + name, async () => {
      timers();
      const random = vi
        .spyOn(Math, "random")
        .mockReturnValueOnce(0.5)
        .mockReturnValue(0);
      let attempts = 0;
      const { worker, connector } = await harness({
        certifying: () => {
          if (++attempts > 1) throw failure;
        },
      });
      try {
        const shell = await connector.open(COMPUTER, {
          mode: "shell",
          ...TERMINAL,
        });
        await first(shell.output, 1);
        await vi.advanceTimersByTimeAsync(2 * half - 30_001);
        expect(attempts - 1).toBe(expected);
        expect(openings(worker)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await settle(() => openings(worker).length === 2, 500);
        expect(openings(worker)[1]?.predecessor).toBe(1);
        expect(attempts - 1).toBe(expected);
        shell.close();
      } finally {
        random.mockRestore();
        connector.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
  }

  // Contract: a machine that slept past its certificate's end finds it
  // ended, although no timer has run. Opens started together ask for one
  // certificate at once and share its dock.
  for (const count of [1, 2]) {
    it(`asks once and at once for ${count === 1 ? "one open" : "two opens"} after a long sleep`, async () => {
      timers();
      let attempts = 0;
      const { worker, connector } = await harness({
        certifying: () => {
          attempts++;
        },
      });
      try {
        await connector.ready();
        await vi.advanceTimersByTimeAsync(600_000);
        vi.setSystemTime(Date.now() + 4 * 3_600_000);
        const at = Date.now();
        const opened = await Promise.all(
          Array.from({ length: count }, () =>
            connector.open(OTHER, { mode: "exec", command: ["true"] }),
          ),
        );
        expect(Date.now()).toBe(at);
        expect(attempts).toBe(2);
        expect(openings(worker)).toHaveLength(2);
        expect(paths(worker)).toEqual(Array(count).fill(2));
        for (const s of opened) s.close();
      } finally {
        connector.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
  }

  // Contract: after the certificate ends, an open inside the pause the
  // issuer asked for sends no certificate request and rejects with the
  // renewal's failure; the first open after it sends one.
  it("keeps the issuer's pause for opens after the certificate ends", async () => {
    timers();
    const random = vi
      .spyOn(Math, "random")
      .mockReturnValueOnce(0.5)
      .mockReturnValue(0);
    const failure = new ApiError({
      status: 503,
      message: "",
      retryAfterMs: 30_000,
    });
    let attempts = 0;
    let available = true;
    const { worker, connector } = await harness({
      certifying: () => {
        attempts++;
        if (!available) throw failure;
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      available = false;
      await vi.advanceTimersByTimeAsync(2 * half + 1_000);
      await settle(() => openings(worker).length === 2, 500);
      const before = attempts;
      for (let n = 0; n < 3; n++) {
        await expect(
          connector.open(OTHER, { mode: "exec", command: ["true"] }),
        ).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(9_000);
      }
      expect(attempts).toBe(before);
      available = true;
      await vi.advanceTimersByTimeAsync(3_000);
      const next = await connector.open(OTHER, {
        mode: "exec",
        command: ["true"],
      });
      expect(attempts).toBe(before + 1);
      expect(openings(worker)).toHaveLength(3);
      next.close();
      shell.close();
    } finally {
      random.mockRestore();
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  // Contract: an open after the certificate of an unused dock ends, with
  // no stream left, docks again on a fresh certificate.
  it("docks again for an open after an unused dock's certificate ends", async () => {
    timers();
    let available = true;
    const { worker, connector } = await harness({
      certifying: () => {
        if (!available) throw new Error("unavailable");
      },
    });
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      available = false;
      await vi.advanceTimersByTimeAsync(2 * half + 1_000);
      await settle(() => openings(worker).length === 2, 500);
      shell.close();
      worker.endSessionStream(1, 0);
      available = true;
      // The last request failed at the end. The first pause is seconds.
      await vi.advanceTimersByTimeAsync(3_000);
      const next = await connector.open(OTHER, {
        mode: "exec",
        command: ["true"],
      });
      expect(openings(worker)).toHaveLength(3);
      expect(openings(worker)[2]?.predecessor).toBeUndefined();
      expect(paths(worker).at(-1)).toBe(3);
      next.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("keeps the stream when certification fails and admits work again after recovery", async () => {
    timers();
    const failure = new Error("certificate unavailable");
    let issued = 0;
    let available = true;
    const { worker, connector, creates } = await harness({
      certifying: () => {
        if (!available) throw failure;
        issued++;
      },
    });
    try {
      const pipe = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["cat"],
      });
      pipe.write(enc.encode("a"));
      await first(pipe.output, 2);
      available = false;
      await vi.advanceTimersByTimeAsync(2 * half - 1);
      await settle(() => openings(worker).length === 2, 500);
      expect(openings(worker)).toHaveLength(2);
      expect(issued).toBe(1);
      // The certificate admits work through its final millisecond.
      const admitted = await connector.open(OTHER, {
        mode: "exec",
        command: ["true"],
      });
      expect(paths(worker)).toEqual([1, 1]);
      admitted.close();
      worker.endSessionStream(1, 1);
      expect(creates).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(closed(worker)).toContain(2);
      pipe.write(enc.encode("b"));
      expect(await first(pipe.output, 1)).toEqual([
        { type: "stdout", data: enc.encode("b") },
      ]);
      await expect(
        connector.open(COMPUTER, { mode: "exec", command: ["true"] }),
      ).rejects.toBe(failure);
      expect(creates).toHaveLength(2);
      available = true;
      await vi.advanceTimersByTimeAsync(3_000);
      await settle(() => openings(worker).length === 3, 500);
      const next = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      expect(paths(worker)).toEqual([1, 1, 3]);
      next.close();
      pipe.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("reattaches a terminal and reports lost piped input when the edge closes its predecessor", async () => {
    timers();
    const { worker, connector } = await harness();
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      const pipe = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["cat"],
      });
      pipe.write(enc.encode("in"));
      await first(pipe.output, 2);
      await advance(worker, 2);
      await advance(worker, 3);
      const answer = {
        frame: {
          type: "opened",
          session: "01954e20-7540-7ec4-93ec-14f783e6ab20",
        },
      };
      worker.answers.push(answer, answer);
      worker.loseDock(1);
      expect(await first(pipe.output, 1)).toEqual([
        { type: "broken", inputLost: true },
      ]);
      await settle(() => paths(worker).length >= 4, 500);
      expect(paths(worker)).toEqual([1, 1, 3, 3]);
      shell.write(enc.encode("ok"));
      expect(await first(shell.output, 1)).toEqual([
        { type: "stdout", data: enc.encode("ok") },
      ]);
      shell.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("keeps only the carrying dock and its current successor over a day", async () => {
    timers();
    const { worker, connector } = await harness();
    try {
      const s = await connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
      await first(s.output, 1);
      for (let n = 2; n <= 49; n++) await advance(worker, n);
      expect(openings(worker)).toHaveLength(49);
      expect(new Set(closed(worker)).size).toBe(47);
      expect(closed(worker)).not.toContain(1);
      s.write(enc.encode("day"));
      expect(await first(s.output, 1)).toEqual([
        { type: "stdout", data: enc.encode("day") },
      ]);
      s.close();
      worker.endStream();
      expect(closed(worker)).toContain(1);
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(new Set(closed(worker)).size).toBe(49);
    }
  });

  it("does not wait for certification when opening on the current dock after the hour", async () => {
    timers();
    let allowed = true;
    const { worker, connector } = await harness({
      certifying: () => {
        if (!allowed) throw new Error("unexpected certificate request");
      },
    });
    try {
      const firstSession = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(firstSession.output, 1);
      await advance(worker, 2);
      await advance(worker, 3);
      allowed = false;
      const start = Date.now();
      const next = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      expect(Date.now() - start).toBe(0);
      expect(paths(worker)).toEqual([1, 3]);
      expect(openings(worker)).toHaveLength(3);
      firstSession.close();
      next.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("does not reattach a live terminal after an explicit close", async () => {
    timers();
    const { worker, connector, creates } = await harness();
    worker.answerOpen = {
      type: "opened",
      session: "01954e20-7540-7ec4-93ec-14f783e6ab20",
    };
    const s = await connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
    await first(s.output, 1);
    await advance(worker, 2);
    connector.close();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(openings(worker)).toHaveLength(2);
    expect(creates).toHaveLength(1);
    expect(await first(s.output, 1)).toEqual([{ type: "broken" }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an observed event stream while sessions are idle", async () => {
    timers();
    const { worker, connector } = await harness({ events: true });
    let changes = 0;
    const stop = connector.listen({ onChange: () => changes++ });
    try {
      await connector.ready();
      await settle(() => connector.listening === "listening", 500);
      await vi.advanceTimersByTimeAsync(half);
      expect(openings(worker)).toHaveLength(1);
      expect(closed(worker)).toEqual([]);
      worker.change();
      expect(changes).toBe(2);
      const stream = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      expect(paths(worker)).toEqual([1]);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => openings(worker).length === 2, 500);
      worker.change();
      expect(changes).toBe(3);
      worker.endEvents();
      expect(closed(worker)).toEqual([]);
      stream.close();
      worker.endSessionStream(1, 0);
      await settle(() => closed(worker).includes(1), 500);
      expect(closed(worker)).toEqual([1]);
    } finally {
      stop();
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("keeps the last opening armed when a retry falls silent", async () => {
    timers();
    let attempts = 0;
    const options = {
      certificateGate: Promise.resolve(),
      certifying: () => {
        if (++attempts === 2) {
          options.certificateGate = new Promise<void>(() => undefined);
          throw new Error("issue failed");
        }
      },
    };
    const { worker, connector } = await harness(options);
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      await vi.advanceTimersByTimeAsync(2 * half - 30_001);
      expect(openings(worker)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => openings(worker).length === 2, 500);
      expect(openings(worker)[1]?.predecessor).toBe(1);
      expect(attempts).toBe(2);
      shell.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("ends the recovery attempt even when the issuer falls silent", async () => {
    timers();
    const options = { certificateGate: Promise.resolve() };
    const { worker, connector } = await harness(options);
    try {
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(shell.output, 1);
      options.certificateGate = new Promise<void>(() => undefined);
      await vi.advanceTimersByTimeAsync(2 * half - 1);
      await settle(() => openings(worker).length === 2, 500);
      // Each background request is given up after thirty seconds, and the
      // last one starts within the session's lease of the end.
      await vi.advanceTimersByTimeAsync(220_000);
      options.certificateGate = Promise.resolve();
      const next = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      expect(paths(worker)).toEqual([1, 3]);
      shell.close();
      next.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  for (const events of [false, true]) {
    it(`moves an unplaced open to a current dock at idle expiry with events ${String(events)}`, async () => {
      timers();
      let issued = 0;
      const h = await harness({
        events,
        holdCreate: true,
        certifying: () => {
          issued++;
        },
      });
      const { connector, worker, creates } = h;
      const stop = events
        ? connector.listen({ onChange: () => undefined })
        : undefined;
      try {
        await connector.ready();
        if (events)
          await settle(() => connector.listening === "listening", 500);
        await vi.advanceTimersByTimeAsync(2 * half - 10_000);
        const opening = connector.open(COMPUTER, {
          mode: "shell",
          ...TERMINAL,
        });
        await settle(() => h.release !== undefined, 500);
        expect(creates).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10_001);
        // The edge takes no new connection on the first dock any more.
        h.release?.();
        const shell = await opening;
        expect(await first(shell.output, 1)).toMatchObject([
          { type: "opened" },
        ]);
        expect(paths(worker)).toEqual([3]);
        expect(openings(worker)).toHaveLength(3);
        expect(issued).toBe(2);
        expect(creates).toHaveLength(1);
        shell.close();
      } finally {
        stop?.();
        connector.close();
      }
    });

    for (const pause of [
      "open-lane",
      "open-computer",
      "open-stream",
    ] as const) {
      it(`holds the dock during ${pause} with events ${String(events)}`, async () => {
        timers();
        const { connector, worker, creates } = await harness({ events });
        const stop = events
          ? connector.listen({ onChange: () => undefined })
          : undefined;
        try {
          await connector.ready();
          if (events)
            await settle(() => connector.listening === "listening", 500);
          await vi.advanceTimersByTimeAsync(half - 100);
          worker.pause = pause;
          const pending = connector.open(COMPUTER, {
            mode: "shell",
            ...TERMINAL,
          });
          await settle(() => worker.resume !== undefined, 500);
          expect(worker.resume).toBeDefined();
          await vi.advanceTimersByTimeAsync(100);
          await settle(() => openings(worker).length === 2, 500);
          expect(openings(worker)[1]?.predecessor).toBe(1);
          expect(closed(worker)).not.toContain(1);
          worker.resume?.();
          const s = await pending;
          expect(await first(s.output, 1)).toMatchObject([{ type: "opened" }]);
          expect(creates).toHaveLength(1);
          expect(paths(worker)).toEqual([1]);
          s.close();
          worker.endSessionStream(1, 0);
          if (events) worker.endEvents();
          await settle(() => closed(worker).includes(1), 500);
          expect(closed(worker)).toContain(1);
        } finally {
          stop?.();
          connector.close();
        }
      });
    }
  }

  it.each([45_000, 10_000])(
    "protects an idle dock %i ms from expiry without waiting for the handshake",
    async (remaining) => {
      timers();
      let issued = 0;
      let reads = 0;
      const { connector, worker, creates } = await harness({
        known: { epoch: 12, sequence: 3 },
        certifying: () => {
          issued++;
        },
        trustFloor: {
          accept: () => {
            reads++;
            return Promise.resolve();
          },
        },
      });
      try {
        await connector.ready();
        await vi.advanceTimersByTimeAsync(2 * half - remaining);
        worker.pause = "dock";
        worker.answerOpen = undefined;
        const opening = connector.open(COMPUTER, {
          mode: "shell",
          ...TERMINAL,
          waitUntilReady: true,
        });
        if (remaining > 30_000) {
          await vi.advanceTimersByTimeAsync(0);
          expect(openings(worker)).toHaveLength(1);
        }
        await vi.advanceTimersByTimeAsync(Math.max(0, remaining - 30_000));
        expect(openings(worker)[1]).toMatchObject({
          predecessor: 1,
          chain: [Uint8Array.of(5)],
          lease: Uint8Array.of(6),
        });
        await vi.advanceTimersByTimeAsync(1000);
        const pipe = await connector.open(OTHER, {
          mode: "exec",
          command: ["cat"],
        });
        expect(paths(worker)).toEqual([1, 1]);
        worker.resume?.();
        // The second open started a second into the protective window.
        await vi.advanceTimersByTimeAsync(
          Math.min(remaining, 30_000) - 1000 + 1,
        );
        expect(openings(worker)).toHaveLength(2);
        expect(closed(worker)).toEqual([2]);
        expect(issued).toBe(1);
        expect(reads).toBe(1);
        worker.answerStream(0, { type: "opened", session: "s-1" });
        const shell = await opening;
        worker.deliver({ type: "opened", session: "s-1" });
        pipe.write(enc.encode("alive"));
        expect(await first(pipe.output, 2)).toEqual([
          { type: "opened", session: "s-1" },
          { type: "stdout", data: enc.encode("alive") },
        ]);
        expect(creates).toHaveLength(2);
        shell.close();
        pipe.close();
      } finally {
        connector.close();
      }
    },
  );

  it.each(["open-lane", "open-computer", "open-stream"] as const)(
    "finishes %s through idle expiry",
    async (pause) => {
      timers();
      const { connector, worker, creates } = await harness({
        known: { epoch: 12, sequence: 3 },
      });
      try {
        await connector.ready();
        await vi.advanceTimersByTimeAsync(2 * half - 10_000);
        worker.pause = pause;
        const pending = connector.open(COMPUTER, {
          mode: "shell",
          ...TERMINAL,
        });
        await vi.advanceTimersByTimeAsync(10_001);
        expect(closed(worker)).toEqual([2]);
        expect(worker.resume).toBeDefined();
        delete worker.pause;
        worker.resume?.();
        const shell = await pending;
        expect(await first(shell.output, 1)).toMatchObject([
          { type: "opened" },
        ]);
        // Only a stream inside a connection already made stays.
        expect(paths(worker)).toEqual([pause === "open-stream" ? 1 : 3]);
        expect(creates).toHaveLength(1);
        for (const frames of worker.sent.values())
          expect(frames[0]).toMatchObject({
            requestID: creates[0]?.idempotencyKey,
          });
        shell.close();
      } finally {
        connector.close();
      }
    },
  );

  it("does not resume idle upkeep on an error first frame", async () => {
    timers();
    const { connector, worker } = await harness();
    try {
      await connector.ready();
      await vi.advanceTimersByTimeAsync(half + 1);
      worker.answerOpen = { type: "error", code: "busy", message: "busy" };
      const shell = await connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      expect(await first(shell.output, 1)).toMatchObject([{ type: "error" }]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(openings(worker)).toHaveLength(1);
    } finally {
      connector.close();
    }
  });

  it("holds the replaced dock between a pending refusal and the same grant reopening", async () => {
    timers();
    let ready = false;
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      holdCreate: true,
      answer: unbound,
      reads: [(s) => (ready ? s : unbound(s))],
    });
    const { connector, worker, creates } = h;
    try {
      await connector.ready();
      await vi.advanceTimersByTimeAsync(half - 100);
      worker.answers.push({
        frame: { type: "error", code: "not_granted", message: "refused" },
        afterMs: 1000,
      });
      const session = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      h.release?.();
      await vi.advanceTimersByTimeAsync(100);
      await settle(() => openings(worker).length === 2, 500);
      expect(openings(worker)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(950);
      expect(closed(worker)).not.toContain(1);
      ready = true;
      await vi.advanceTimersByTimeAsync(1500);
      expect(await first(session.output, 1)).toMatchObject([
        { type: "opened" },
      ]);
      expect(paths(worker)).toEqual([1, 1]);
      expect(creates).toHaveLength(1);
      for (const frames of worker.sent.values())
        expect(frames[0]).toMatchObject({ requestID: session.requestId });
      session.close();
      worker.endSessionStream(1, 1);
      expect(closed(worker)).toEqual([1]);
    } finally {
      connector.close();
    }
  });

  it("uses the idle dock immediately and resumes upkeep in the background", async () => {
    timers();
    let attempts = 0;
    const { worker, connector } = await harness({
      certifying: () => {
        attempts++;
      },
    });
    try {
      await connector.ready();
      await vi.advanceTimersByTimeAsync(half + 60_000);
      expect(closed(worker)).toEqual([]);
      worker.pause = "open-stream";
      const pending = connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await settle(() => worker.resume !== undefined, 500);
      await vi.advanceTimersByTimeAsync(1000);
      expect(attempts).toBe(1);
      expect(openings(worker)).toHaveLength(1);
      worker.resume?.();
      const session = await pending;
      await first(session.output, 1);
      expect(paths(worker)).toEqual([1]);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => openings(worker).length === 2, 500);
      expect(attempts).toBe(2);
      expect(openings(worker)[1]?.predecessor).toBe(1);
      session.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("leaves an unused page idle until its next open", async () => {
    timers();
    const { worker, connector } = await harness();
    try {
      await connector.ready();
      await vi.advanceTimersByTimeAsync(2 * half - 1);
      expect(closed(worker)).toEqual([]);
      await vi.advanceTimersByTimeAsync(half + 1);
      expect(openings(worker)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      const s = await connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      expect(paths(worker)).toEqual([2]);
      s.close();
    } finally {
      connector.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

/**
 * What a customer's work meets when the client certificate, the dock, the
 * issuer and the machine are each in one state:
 *
 * - certificate: none yet, held, in its last 30 seconds, ended
 * - dock: live, lost
 * - issuer: answers, fails once, down for ten minutes
 * - machine: awake, or slept past the certificate's end
 *
 * These rows cannot occur. None yet with a live dock: a dock is made with a
 * certificate. None yet on a machine that slept past the end: there is no
 * end. Held, or in its last 30 seconds, on a machine that slept past the
 * end: that certificate has ended, and its rows are the ended ones.
 *
 * In every other row a wake, a terminal, a command and a reattachment
 * succeed at once, or are refused at once with the issuer's own failure and
 * succeed within half a minute of its next answer. A wake that starts in the
 * last seconds is still waiting for its Computer when the certificate ends,
 * so it needs the issuer. One row loses an open terminal: no certificate, no
 * dock and no issuer for longer than a reattachment lasts.
 */
describe("client dock states", () => {
  const HOUR = 3_600_000;
  const TEN_MINUTES = 600_000;
  /** The longest an open is still refused after the issuer's return. */
  const RECOVERS_MS = 32_000;
  const SESSION = "01954e20-7540-7ec4-93ec-14f783e6ab20";
  const UNAVAILABLE = new TransportError(
    "network_error",
    "the issuer cannot be reached",
  );

  interface Row {
    readonly cert: "none" | "held" | "last" | "ended";
    readonly dock: "live" | "lost";
    readonly issuer: "answers" | "once" | "down";
    readonly machine: "awake" | "slept";
  }
  const rows: Row[] = [];
  for (const issuer of ["answers", "once", "down"] as const) {
    rows.push({ cert: "none", dock: "lost", issuer, machine: "awake" });
    for (const dock of ["live", "lost"] as const) {
      rows.push(
        { cert: "held", dock, issuer, machine: "awake" },
        { cert: "last", dock, issuer, machine: "awake" },
        { cert: "ended", dock, issuer, machine: "awake" },
        { cert: "ended", dock, issuer, machine: "slept" },
      );
    }
  }
  /** Whether new work needs an answer the issuer does not give. */
  const refuses = ({ cert, issuer }: Row): boolean =>
    issuer !== "answers" && (cert === "none" || cert === "ended");

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  interface Scene {
    readonly h: Harness;
    readonly issuer: { down: boolean; asked: number };
    readonly terminal: ComputerSessionStream | undefined;
  }

  /** Brings a new connector into `row`'s state, with a terminal open. */
  async function enter(row: Row): Promise<Scene> {
    // The pauses between certificate requests are drawn. With this draw the
    // last one has passed by the time a test opens a session.
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const issuer = { down: false, asked: 0 };
    const h = await harness({
      certifying: () => {
        issuer.asked++;
        if (issuer.down) throw UNAVAILABLE;
      },
    });
    const { worker } = h;
    worker.answerOpen = { type: "opened", session: SESSION };
    let terminal: ComputerSessionStream | undefined;
    if (row.cert !== "none") {
      terminal = await h.connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      await first(terminal.output, 1);
      issuer.down = true;
      const sleep = (ms: number): void => {
        // The time of day moves on. No timer of the page runs.
        vi.setSystemTime(Date.now() + ms);
        worker.expire();
      };
      if (row.cert === "held") {
        await vi.advanceTimersByTimeAsync(HOUR - 1_200_000);
      } else if (row.cert === "last") {
        await vi.advanceTimersByTimeAsync(HOUR - 20_000);
      } else if (row.machine === "awake") {
        await vi.advanceTimersByTimeAsync(HOUR + TEN_MINUTES);
      } else if (row.dock === "live") {
        // Only a short sleep leaves a dock live at the edge.
        await vi.advanceTimersByTimeAsync(HOUR - 20_000);
        sleep(40_000);
      } else {
        await vi.advanceTimersByTimeAsync(TEN_MINUTES);
        sleep(4 * HOUR);
      }
    }
    issuer.down = row.issuer !== "answers";
    if (row.dock === "lost" && row.cert !== "none") worker.loseDock(1);
    return { h, issuer, terminal };
  }

  /** The outcome of `work`, and how long it took on the page's clock. */
  async function outcome<T>(
    work: Promise<T>,
    stepMs?: number,
  ): Promise<{ value?: T; error?: unknown; ms: number }> {
    const began = Date.now();
    let result: { value?: T; error?: unknown } | undefined;
    work.then(
      (value) => (result = { value }),
      (error: unknown) => (result = { error }),
    );
    await settle(() => result !== undefined, 15_000, stepMs);
    return { ...result, ms: Date.now() - began };
  }

  /** The issuer comes back as `row` says. */
  async function restore(row: Row, issuer: Scene["issuer"]): Promise<void> {
    if (row.issuer === "down") await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    issuer.down = false;
  }

  async function echoes(
    session: ComputerSessionStream,
    stepMs?: number,
  ): Promise<void> {
    session.write(enc.encode("echo"));
    const { value } = await outcome(first(session.output, 1), stepMs);
    expect(value).toEqual([{ type: "stdout", data: enc.encode("echo") }]);
  }

  const operations: { name: string; bootMs: number; open: SessionOpen }[] = [
    // A sleeping Computer's endpoint answers once it has started.
    { name: "wake", bootMs: 3_000, open: { mode: "shell", ...TERMINAL } },
    { name: "terminal", bootMs: 0, open: { mode: "shell", ...TERMINAL } },
    { name: "command", bootMs: 0, open: { mode: "exec", command: ["cat"] } },
  ];

  for (const row of rows) {
    const name = `certificate ${row.cert}, dock ${row.dock}, issuer ${row.issuer}, machine ${row.machine}`;
    it.each(operations)(`${name}: $name`, async ({ bootMs, open }) => {
      const { h, issuer, terminal } = await enter(row);
      try {
        h.worker.bootMs = bootMs;
        const crosses = row.cert === "last" && bootMs > 0;
        if (crosses) await vi.advanceTimersByTimeAsync(18_000);
        const before = h.creates.filter(isNew).length;
        let opened = await outcome(h.connector.open(OTHER, open));
        let creates = before;
        if (refuses(row) || (crosses && row.issuer !== "answers")) {
          expect(opened.error).toBe(UNAVAILABLE);
          expect(opened.ms).toBeLessThan((crosses ? bootMs : 0) + 1_000);
          // Refused before its create, an open never wakes the Computer.
          if (crosses) creates++;
          expect(h.creates.filter(isNew)).toHaveLength(creates);
          await restore(row, issuer);
          const returned = Date.now();
          for (;;) {
            opened = await outcome(h.connector.open(OTHER, open));
            if (opened.value) break;
            expect(opened.error).toBe(UNAVAILABLE);
            expect(Date.now() - returned).toBeLessThan(RECOVERS_MS);
            await vi.advanceTimersByTimeAsync(1_000);
          }
        }
        const session = opened.value;
        if (session === undefined) throw opened.error;
        // One that moves waits for the Computer on each dock.
        expect(opened.ms).toBeLessThan((crosses ? 2 : 1) * bootMs + 1_000);
        expect(h.creates.filter(isNew)).toHaveLength(creates + 1);
        expect((await outcome(first(session.output, 1))).value).toMatchObject([
          { type: "opened" },
        ]);
        await echoes(session);
        if (row.cert === "last") {
          // What opened in the last seconds outlives them.
          await vi.advanceTimersByTimeAsync(40_000);
          await echoes(session);
        }
        session.close();
        if (terminal && row.dock === "live") await echoes(terminal);
        terminal?.close();
      } finally {
        h.connector.close();
        await vi.advanceTimersByTimeAsync(bootMs);
        expect(vi.getTimerCount()).toBe(0);
      }
    });

    if (row.cert === "none") continue; // No terminal can have been open.
    it(`${name}: reattachment`, async () => {
      const { h, issuer, terminal } = await enter(row);
      try {
        if (terminal === undefined) throw new Error("no terminal is open");
        if (row.dock === "live") {
          // The dock keeps its streams, sealed or not.
          await echoes(terminal);
          if (row.cert === "ended" && row.issuer === "down") return;
          h.worker.endStream(true);
        }
        const lost =
          row.cert === "ended" && row.dock === "lost" && row.issuer === "down";
        if (lost) {
          const began = Date.now();
          const ended = first(terminal.output, 1).then((output) => ({
            output,
            ms: Date.now() - began,
          }));
          await vi.advanceTimersByTimeAsync(TEN_MINUTES);
          const { output, ms } = await ended;
          expect(output).toEqual([{ type: "broken" }]);
          expect(ms).toBeLessThanOrEqual(180_000);
          issuer.down = false;
          await vi.advanceTimersByTimeAsync(RECOVERS_MS);
          const next = await outcome(
            h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL }),
          );
          expect(next.error).toBeUndefined();
          return;
        }
        if (row.issuer === "once") {
          await vi.advanceTimersByTimeAsync(0);
          issuer.down = false;
        }
        const began = Date.now();
        await echoes(terminal, 200);
        // A reattachment adds its own pause, of at most two seconds.
        expect(Date.now() - began).toBeLessThan(RECOVERS_MS + 3_000);
      } finally {
        terminal?.close();
        h.connector.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
  }

  /** Whether a create starts a session, and not a reattachment of one. */
  function isNew(create: CreateComputerSessionRequest): boolean {
    return create.endpoint?.mode !== "reattach";
  }

  // Contract: a laptop wakes before its network does. The dock is gone, the
  // first dock and the first certificate request fail, and the terminal is
  // back within seconds of the network.
  it.each([0, 1, 2])(
    "reattaches within seconds when the network returns after %i failed docks",
    async (docks) => {
      const row: Row = {
        cert: "held",
        dock: "live",
        issuer: "down",
        machine: "awake",
      };
      const { h, issuer, terminal } = await enter(row);
      try {
        if (terminal === undefined) throw new Error("no terminal is open");
        h.worker.unreachable = docks;
        h.worker.loseDock(1);
        await vi.advanceTimersByTimeAsync(1_000);
        issuer.down = false;
        const began = Date.now();
        await echoes(terminal);
        expect(Date.now() - began).toBeLessThan(5_000);
      } finally {
        terminal?.close();
        h.connector.close();
      }
    },
  );

  // Contract: an open whose dock the edge closes moves to a new one, when the
  // page hears of the dock, its connections and its lanes one at a time.
  it.each(["open-lane", "open-computer"] as const)(
    "moves an open waiting on %s when its dock closes",
    async (stage) => {
      const h = await harness();
      await h.connector.ready();
      h.worker.pause = stage;
      const opening = h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      await vi.waitFor(() => {
        expect(h.worker.resume).toBeDefined();
      });
      delete h.worker.pause;
      await h.worker.endDockByTasks();
      h.worker.resume?.();
      const session = await opening;
      expect(await first(session.output, 1)).toMatchObject([
        { type: "opened" },
      ]);
      expect(h.creates).toHaveLength(1);
      expect(h.worker.openedStreams.map((s) => s.dock)).toEqual([2]);
      session.close();
      h.connector.close();
    },
  );

  // Contract: an open that waits for its create on a dock made in the
  // certificate's last seconds is not closed with the idle connector.
  it("keeps an open through an end that comes before its create", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const h = await harness({ holdCreate: true });
    try {
      await h.connector.ready();
      await vi.advanceTimersByTimeAsync(HOUR - 10_000);
      h.worker.loseDock(1);
      // The create is sent while the next dock is still being made.
      h.worker.pause = "dock";
      const opening = h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      await settle(() => h.release !== undefined, 1_000);
      delete h.worker.pause;
      h.worker.resume?.();
      await vi.advanceTimersByTimeAsync(12_000);
      h.release?.();
      const opened = await outcome(opening);
      if (opened.value === undefined) throw opened.error;
      expect(h.creates).toHaveLength(1);
      opened.value.close();
    } finally {
      h.connector.close();
    }
  });

  // Contract: when the dock that keeps a dying one's streams cannot be made,
  // it is asked for again before the end.
  it("protects a dock again after its successor fails", async () => {
    const { h, terminal } = await enter({
      cert: "held",
      dock: "live",
      issuer: "down",
      machine: "awake",
    });
    try {
      if (terminal === undefined) throw new Error("no terminal is open");
      h.worker.unreachable = 2;
      await vi.advanceTimersByTimeAsync(1_200_000 + 60_000);
      await echoes(terminal);
      expect(h.worker.requests.filter((r) => r.type === "dock")).toHaveLength(
        4,
      );
    } finally {
      terminal?.close();
      h.connector.close();
    }
  });

  // Contract: an open that wakes an idle dock in its last seconds starts one
  // handshake beside it, whatever comes of that one.
  it("asks for one successor alone beside an open on an idle dock", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const h = await harness({ known: { epoch: 12, sequence: 3 } });
    h.worker.answerOpen = undefined;
    try {
      await h.connector.ready();
      await vi.advanceTimersByTimeAsync(HOUR - 28_000);
      h.worker.unreachable = 1;
      const opening = h.connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
        waitUntilReady: true,
      });
      opening.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(27_000);
      expect(h.worker.requests.filter((r) => r.type === "dock")).toHaveLength(
        2,
      );
    } finally {
      h.connector.close();
    }
  });

  // Contract: an edge that takes no dock is not a reason to ask the issuer
  // for one certificate after another.
  it("asks for at most one certificate a minute while the edge is down", async () => {
    const { h, issuer, terminal } = await enter({
      cert: "held",
      dock: "live",
      issuer: "answers",
      machine: "awake",
    });
    try {
      if (terminal === undefined) throw new Error("no terminal is open");
      const before = issuer.asked;
      const verified = cryptoIdle();
      h.worker.unreachable = Infinity;
      h.worker.loseDock(1);
      // A new trust is verified in real time. Finish that before each fake
      // second, so the certificate request does not reach its fake limit.
      for (let second = 0; second < 120; second++) {
        await verified();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(issuer.asked - before).toBeLessThanOrEqual(3);
      h.worker.unreachable = 0;
      const began = Date.now();
      await echoes(terminal);
      expect(Date.now() - began).toBeLessThan(5_000);
    } finally {
      terminal?.close();
      h.connector.close();
    }
  });

  // Contract: the edge can reach the certificate's end before the page's
  // clock does. An open the sealed dock refuses then moves to a current one.
  it("moves an open the edge refuses by its own clock", async () => {
    const { h, issuer, terminal } = await enter({
      cert: "last",
      dock: "live",
      issuer: "down",
      machine: "awake",
    });
    try {
      if (terminal === undefined) throw new Error("no terminal is open");
      await vi.advanceTimersByTimeAsync(17_000);
      h.worker.aheadMs = 5_000;
      h.worker.expire();
      issuer.down = false;
      const opened = await outcome(
        h.connector.open(OTHER, { mode: "exec", command: ["cat"] }),
      );
      if (opened.value === undefined) throw opened.error;
      expect(
        (await outcome(first(opened.value.output, 1))).value,
      ).toMatchObject([{ type: "opened" }]);
      expect(h.creates.filter(isNew)).toHaveLength(2);
      await echoes(terminal);
      opened.value.close();
    } finally {
      terminal?.close();
      h.connector.close();
    }
  });

  // Contract: with a session open and no certificate, the background asks
  // six times over about two minutes, and then leaves it to work that needs
  // one.
  it.each([
    [0.5, [0, 3, 9, 21, 45, 93]],
    [0.123456789, [0, 2, 6, 15, 33, 69]],
  ])("bounds the background's requests, drawing %d", async (draw, seconds) => {
    const { h, issuer, terminal } = await enter({
      cert: "last",
      dock: "live",
      issuer: "down",
      machine: "awake",
    });
    vi.spyOn(Math, "random").mockReturnValue(draw);
    try {
      await vi.advanceTimersByTimeAsync(19_999);
      const before = issuer.asked;
      const times: number[] = [];
      const end = Date.now() + 1;
      let seen = before;
      for (let s = 0; s < 1_800; s++) {
        await vi.advanceTimersByTimeAsync(1_000);
        if (issuer.asked > seen)
          times.push(Math.floor((Date.now() - end) / 1_000));
        seen = issuer.asked;
      }
      expect(times).toEqual(seconds);
      if (terminal) await echoes(terminal);
    } finally {
      terminal?.close();
      h.connector.close();
    }
  });

  // Contract: opening a dock on the certificate in use, to keep its streams,
  // is not a failure. The next cold open sends its create while its dock is
  // being made, as after any idle hour.
  it("overlaps the create with the dock after a protected idle hour", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    const h = await harness({ events: true });
    const stop = h.connector.listen({ onChange: () => undefined });
    try {
      await h.connector.ready();
      await settle(() => h.connector.listening === "listening", 500);
      await vi.advanceTimersByTimeAsync(HOUR - 10_000);
      const open = { mode: "exec", command: ["true"] } as const;
      const early = await outcome(h.connector.open(COMPUTER, open));
      early.value?.close();
      h.worker.endStream();
      const docks = (): number =>
        h.worker.requests.filter((r) => r.type === "dock").length;
      expect(docks()).toBe(2);
      h.worker.pause = "dock";
      await vi.advanceTimersByTimeAsync(10_001);
      const made = docks();
      const next = h.connector.open(OTHER, open);
      await settle(() => docks() > made && h.creates.length === 2, 1_000);
      expect(h.creates).toHaveLength(2);
      delete h.worker.pause;
      h.worker.resume?.();
      const opened = await outcome(next);
      expect(opened.error).toBeUndefined();
      opened.value?.close();
    } finally {
      stop();
      h.connector.close();
    }
  });
});

describe("computer connector", () => {
  // Contract: ready docks with the certificate issued for the Worker's
  // request, to the Zone's edge named by the verified trust.
  it("docks with the issued certificate at the trusted edge", async () => {
    const { connector, worker } = await harness();
    await connector.ready();
    const dock = worker.requests.find((r) => r.type === "dock");
    expect(dock).toMatchObject({
      type: "dock",
      url: "wss://edge.zone-a.zone.example.test/hyperplane/fallback/1",
      serverName: "data.zone-a.zone.example.test",
      edgeId: "spiffe://zone-a.zone.example.test/fabric/data",
      chain: [Uint8Array.of(5)],
      lease: Uint8Array.of(6),
    });
  });

  it("requests concurrent sessions while one connection is being admitted", async () => {
    let admit!: () => void;
    const certificateGate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const h = await harness({ certificateGate });
    const open = { mode: "exec" as const, command: ["true"] };
    const sessions = Promise.all([
      h.connector.open(COMPUTER, open),
      h.connector.open(COMPUTER, open),
    ]);
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    expect(h.worker.requests.map((r) => r.type)).toEqual(["start"]);
    admit();
    for (const session of await sessions) session.close();
    expect(h.worker.requests.filter((r) => r.type === "dock")).toHaveLength(1);
    h.connector.close();
  });

  it("refuses a session before its create when the Zone trust is invalid", async () => {
    const h = await harness({ pinAnotherKey: true });
    await expect(
      h.connector.open(COMPUTER, { mode: "exec", command: ["true"] }),
    ).rejects.toThrow(SessionTrustError);
    expect(h.creates).toHaveLength(0);
    h.connector.close();
  });

  it.each(["certificate refusal", "connector close"] as const)(
    "cancels a late grant after %s",
    async (reason) => {
      let refuse!: (error: Error) => void;
      let admit!: () => void;
      const certificateGate = new Promise<void>((resolve, reject) => {
        admit = resolve;
        refuse = reject;
      });
      const cancels: string[][] = [];
      const h = await harness({ certificateGate, holdCreate: true, cancels });
      const opening = h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      await vi.waitFor(() => {
        expect(h.creates).toHaveLength(1);
      });
      const failure = new Error("certificate refused");
      if (reason === "certificate refusal") {
        refuse(failure);
        await expect(opening).rejects.toBe(failure);
      } else {
        h.connector.close();
        await expect(opening).rejects.toMatchObject({ name: "AbortError" });
        admit();
      }
      h.release?.();
      await vi.waitFor(() => {
        expect(cancels).toEqual([
          [COMPUTER, "01954e20-7540-7ec4-93ec-14f783e6ab20"],
        ]);
      });
      expect(h.worker.requests.some((r) => r.type === "open-stream")).toBe(
        false,
      );
      h.connector.close();
    },
  );

  // Contract: once the Computer has ended a session's stream, the Worker
  // holds the stream no more and refuses what is sent on it; input, a
  // resize, the end of input and a close sent after that end throw nothing
  // and reject nothing.
  it("lets nothing sent after the Computer ended a stream fail the caller", async () => {
    const { connector, worker } = await harness();
    worker.refuseEnded = true;
    const session = await connector.open(COMPUTER, {
      mode: "shell",
      tty: true,
      size: { cols: 80, rows: 24 },
      term: "xterm",
    });
    const reader = session.output.getReader();
    expect((await reader.read()).value).toMatchObject({ type: "opened" });
    worker.deliver({ type: "exit", code: 0 });
    expect((await reader.read()).value).toEqual({ type: "exit", code: 0 });
    worker.endStream();
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(() => {
      session.write(enc.encode("late"));
      session.resize({ cols: 100, rows: 30 });
      session.closeInput();
      session.close();
    }).not.toThrow();
    await vi.waitFor(() => {
      expect(worker.refused).toBe(3);
    });
    connector.close();
  });

  // Contract: a reader that cancels the output ends it: a later end of the
  // stream reaches nothing and throws nothing.
  it("takes a stream's end after its output was cancelled", async () => {
    const { connector, worker } = await harness();
    const session = await connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    await session.output.cancel();
    expect(() => {
      worker.endStream();
    }).not.toThrow();
  });

  // Contract: with no place known, the session waits for the create, then
  // opens the lane to the answered machine's data dock, the connection to the
  // answered Micropod and Activation, and a stream whose open names the
  // create's request ID; output flows back as frames.
  it("opens a session where the create placed it", async () => {
    const { connector, worker, creates } = await harness();
    const session = await connector.open(COMPUTER, {
      mode: "shell",
      tty: true,
      size: { cols: 80, rows: 24 },
      term: "xterm",
    });
    expect(creates[0]).toMatchObject({
      attachment: "endpoint",
      endpoint: { mode: "shell" },
      idempotencyKey: session.requestId,
    });
    expect(worker.requests.find((r) => r.type === "open-lane")).toMatchObject({
      principal: `spiffe://zone-a.zone.example.test/node/${NODE}/data-dock`,
    });
    expect(
      worker.requests.find((r) => r.type === "open-computer"),
    ).toMatchObject({
      hostPod: "01954e20-7540-7ec4-93ec-14f783e6ab17",
      sequence: "3",
      epoch: "12",
      minEpoch: "12",
      trustDomain: "zone-a.zone.example.test",
      account: "550000000001",
      computer: COMPUTER,
      target: "endpoint",
    });
    const open = worker.requests.find((r) => r.type === "write");
    const text = new TextDecoder().decode(
      (open as { bytes: Uint8Array }).bytes.subarray(4),
    );
    expect(JSON.parse(text)).toMatchObject({
      type: "open",
      requestID: session.requestId,
      mode: "shell",
      tty: true,
    });
    session.write(enc.encode("hi"));
    expect(await first(session.output, 2)).toEqual([
      { type: "opened", session: "s-1" },
      { type: "stdout", data: enc.encode("hi") },
    ]);
  });

  // Contract: a create answered pending with the session's endpoint, bound
  // to the Activation that will serve it, is connected to at once, as a
  // ready one is: the lane, the connection and the stream go to the place
  // the pending answer names, and the session keeps that answer's ID.
  it("opens a session where a pending answer placed it", async () => {
    const { connector, worker } = await harness({
      answer: (s) => ({
        ...s,
        status: { ...s.status, phase: "pending", reason: "Waking" },
      }),
    });
    const session = await connector.open(COMPUTER, {
      mode: "shell",
      tty: true,
      size: { cols: 80, rows: 24 },
      term: "xterm",
    });
    expect(
      worker.requests.find((r) => r.type === "open-computer"),
    ).toMatchObject({
      hostPod: "01954e20-7540-7ec4-93ec-14f783e6ab17",
      sequence: "3",
      epoch: "12",
    });
    expect(worker.requests.some((r) => r.type === "write")).toBe(true);
    await Promise.resolve();
    expect(session.id).toBe("01954e20-7540-7ec4-93ec-14f783e6ab20");
  });

  // Contract: a create that answers with the session's endpoint, ready or
  // pending, is connected to with no read of the session.
  it("reads no session a create answered with its endpoint", async () => {
    for (const phase of ["ready", "pending"] as const) {
      const h = await harness({
        answer: (s) => ({ ...s, status: { ...s.status, phase } }),
      });
      await h.connector.open(COMPUTER, { mode: "exec", command: ["true"] });
      expect(h.reads).toEqual([]);
      expect(
        h.worker.requests.filter((r) => r.type === "open-computer"),
      ).toHaveLength(1);
    }
  });

  // Contract: an open asks only for the features its mode takes at the
  // endpoint: an exec asks for its save result; a shell asks for none, so
  // the endpoint never refuses it for a feature.
  it("asks for the features each mode takes", async () => {
    const features = new Map<string, unknown>();
    for (const mode of ["shell", "exec"] as const) {
      const { connector, worker } = await harness();
      await connector.open(COMPUTER, {
        mode,
        ...(mode === "shell" ? TERMINAL : {}),
        ...(mode === "exec" ? { command: ["true"] } : {}),
      });
      const open = worker.requests.find((r) => r.type === "write");
      const text = new TextDecoder().decode(
        (open as { bytes: Uint8Array }).bytes.subarray(4),
      );
      features.set(mode, (JSON.parse(text) as { features?: unknown }).features);
    }
    expect(Object.fromEntries(features)).toEqual({
      shell: ["reattach"],
      exec: ["reattach", "save-result"],
    });
  });

  // Contract: only an exec states whether it wants its save result, as a
  // boolean; anything else is refused before anything is sent.
  it("refuses saveResult for anything but an exec", async () => {
    const h = await harness();
    const sent = h.worker.requests.length;
    for (const saveResult of [true, false]) {
      await expect(
        h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL, saveResult }),
      ).rejects.toThrow("only an exec takes saveResult");
    }
    await expect(
      h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
        saveResult: "no" as unknown as boolean,
      }),
    ).rejects.toThrow("saveResult must be a boolean");
    expect(h.creates).toEqual([]);
    expect(h.worker.requests).toHaveLength(sent);
    h.connector.close();
  });

  // Contract: with the Computer's place known, the stream is sent without
  // waiting for the create: the create and the stream travel together.
  it("sends the stream before the create answers when the place is known", async () => {
    const h = await harness({
      holdCreate: true,
      known: { epoch: 12, sequence: 3 },
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      tty: true,
      size: { cols: 80, rows: 24 },
      term: "xterm",
    });
    expect(h.release).toBeDefined();
    expect(h.worker.requests.some((r) => r.type === "write")).toBe(true);
    expect(session.id).toBeUndefined();
    h.release?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(session.id).toBe("01954e20-7540-7ec4-93ec-14f783e6ab20");
  });

  // Contract: a stale place is refused fast, and the session reopens where
  // the create answered.
  it("reopens at the answered place after a stale one", async () => {
    const h = await harness({ known: { epoch: 11, sequence: 2 } });
    h.worker.next.push({ refuse: "stale-epoch" });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      tty: true,
      size: { cols: 80, rows: 24 },
      term: "xterm",
    });
    const computers = h.worker.requests.filter(
      (r) => r.type === "open-computer",
    );
    expect(computers.map((c) => (c as { epoch: string }).epoch)).toEqual([
      "11",
      "12",
    ]);
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
  });

  // Contract: when the dock ends, a terminal on it is reattached on a new
  // dock, docked with a new certificate, and the next session opens on that
  // dock with its own lane and connection instead of using the ended dock.
  it("docks again for the next session after the dock ends", async () => {
    const { connector, worker } = await harness();
    const before = await connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(before.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    worker.answers.push({
      frame: {
        type: "opened",
        session: "01954e20-7540-7ec4-93ec-14f783e6ab20",
      },
    });
    worker.endDock();
    await vi.waitFor(() => {
      expect(worker.requests.filter((r) => r.type === "dock")).toHaveLength(2);
    });
    before.write(enc.encode("on"));
    expect(await first(before.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("on") },
    ]);
    const after = await connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    after.write(enc.encode("hi"));
    expect(await first(after.output, 2)).toEqual([
      { type: "opened", session: "s-1" },
      { type: "stdout", data: enc.encode("hi") },
    ]);
    const docks = worker.requests.filter((r) => r.type === "dock");
    expect(docks).toHaveLength(2);
    expect(worker.requests.filter((r) => r.type === "start")).toHaveLength(1);
    const lanes = worker.requests.filter((r) => r.type === "open-lane");
    expect(lanes.map((r) => (r as { dock: number }).dock)).toEqual([1, 2]);
    const streams = worker.requests.filter((r) => r.type === "open-stream");
    expect(streams.map((r) => (r as { dock: number }).dock)).toEqual([1, 2, 2]);
    before.close();
  });

  it("opens on the replacement dock if its dock ends as the session is requested", async () => {
    const { connector, worker, creates } = await harness();
    await connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const opening = connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      worker.endDock(60_000);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(creates).toHaveLength(0);
      expect(worker.requests.filter((r) => r.type === "dock")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const session = await opening;
      expect(await first(session.output, 1)).toEqual([
        { type: "opened", session: "s-1" },
      ]);
      expect(
        worker.requests.filter((r) => r.type === "open-stream"),
      ).toMatchObject([{ dock: 2 }]);
      expect(creates).toHaveLength(1);
      session.close();
    } finally {
      connector.close();
      vi.useRealTimers();
    }
  });

  it("returns the replacement's trust failure without requesting a session", async () => {
    const options = { failTrustOnce: false };
    const { connector, worker, creates } = await harness(options);
    await connector.ready();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const opening = connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      // The dock ends too late for its certificate to admit another.
      options.failTrustOnce = true;
      vi.setSystemTime(Date.now() + 3_596_000);
      worker.endDock();
      await expect(opening).rejects.toThrow("unavailable");
      expect(creates).toHaveLength(0);
      expect(worker.requests.filter((r) => r.type === "dock")).toHaveLength(1);
    } finally {
      connector.close();
      vi.useRealTimers();
    }
  });

  it("releases the backoff timer on close without requesting a grant", async () => {
    const { connector, worker, creates } = await harness();
    await connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const opening = connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      worker.endDock(80_000);
      await vi.advanceTimersByTimeAsync(1);
      connector.close();
      await expect(opening).rejects.toMatchObject({ name: "AbortError" });
      expect(creates).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors the edge backoff before requesting a session on a new dock", async () => {
    const { connector, worker, creates } = await harness();
    await connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      worker.endDock(80_000);
      const opening = connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
      await vi.advanceTimersByTimeAsync(79_999);
      expect(creates).toHaveLength(0);
      expect(worker.requests.filter((r) => r.type === "dock")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const session = await opening;
      expect(creates).toHaveLength(1);
      expect(worker.requests.filter((r) => r.type === "dock")).toHaveLength(2);
      session.close();
    } finally {
      connector.close();
      vi.useRealTimers();
    }
  });

  // Contract: a dock that could not be made is not kept; the next session
  // tries again.
  it("tries to dock again after a failed dock", async () => {
    const { connector, worker } = await harness({ failTrustOnce: true });
    await expect(connector.ready()).rejects.toThrow("unavailable");
    await connector.ready();
    expect(worker.requests.filter((r) => r.type === "dock")).toHaveLength(1);
    expect(worker.requests.filter((r) => r.type === "start")).toHaveLength(1);
  });
});

/** `session` pending and not yet bound to an Activation: no endpoint. */
function unbound(session: ServedSession): ServedSession {
  return {
    ...session,
    status: {
      phase: "pending",
      reason: "Waking",
      readyBy: session.status.readyBy,
    },
  };
}

/** `unbound(session)` with the readyBy the platform states for it. */
function unboundUntil(session: ServedSession, readyBy: string): ServedSession {
  const pending = unbound(session);
  return { ...pending, status: { ...pending.status, readyBy } };
}

/** `session` cancelled by a sleep before it started: no endpoint. */
function putToSleep(session: ServedSession): ServedSession {
  return {
    ...session,
    status: {
      phase: "cancelled",
      reason: "PutToSleep",
      readyBy: session.status.readyBy,
    },
  };
}

/** The open's rejection, or `undefined` when it opened. */
async function refusal(opening: Promise<unknown>): Promise<unknown> {
  return await opening.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("a refusal while the grant is pending", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const refusal = { type: "error", code: "not_granted", message: "refused" };
  async function speculative(read: ReadAnswer) {
    const cancels: string[][] = [];
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      holdCreate: true,
      answer: unbound,
      reads: [read],
      cancels,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    h.worker.echo = false;
    h.worker.answers.push({ frame: refusal, afterMs: 10_000 });
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    await vi.advanceTimersByTimeAsync(8000);
    h.release?.();
    await vi.advanceTimersByTimeAsync(0);
    return { h, session, cancels };
  }

  it("opens one more stream for the same request only once ready", async () => {
    let ready = false;
    const { h, session, cancels } = await speculative((s) =>
      ready ? s : unbound(s),
    );
    try {
      const result = first(session.output, 1);
      await vi.advanceTimersByTimeAsync(2100);
      expect(cancels).toEqual([]);
      expect(h.worker.sent.size).toBe(1);
      ready = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toEqual([{ type: "opened", session: "s-1" }]);
      expect(h.creates).toHaveLength(1);
      expect([...h.worker.sent.values()]).toEqual([
        [
          expect.objectContaining({
            type: "open",
            requestID: session.requestId,
          }),
        ],
        [
          expect.objectContaining({
            type: "open",
            requestID: session.requestId,
          }),
        ],
      ]);
      expect(cancels).toEqual([]);
    } finally {
      session.close();
      h.connector.close();
    }
  });

  it("returns a second refusal and releases the grant once", async () => {
    let ready = false;
    const { h, session, cancels } = await speculative((s) =>
      ready ? s : unbound(s),
    );
    try {
      h.worker.answerOpen = refusal;
      await vi.advanceTimersByTimeAsync(2100);
      ready = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(await first(session.output, 1)).toEqual([refusal]);
      expect(h.worker.sent.size).toBe(2);
      expect(h.creates).toHaveLength(1);
      expect(cancels).toEqual([[COMPUTER, session.id]]);
    } finally {
      session.close();
      h.connector.close();
    }
  });

  for (const loss of ["silent", "broken"]) {
    it(
      "preserves the refusal when the replacement stream is " + loss,
      async () => {
        let ready = false;
        const { h, session, cancels } = await speculative((s) =>
          ready ? s : unbound(s),
        );
        try {
          h.worker.answerOpen = undefined;
          const result = expect(first(session.output, 2)).resolves.toEqual([
            refusal,
          ]);
          await vi.advanceTimersByTimeAsync(2100);
          ready = true;
          await vi.advanceTimersByTimeAsync(1000);
          if (loss === "broken") {
            h.worker.endStream(true);
            await vi.advanceTimersByTimeAsync(0);
            expect(cancels).toEqual([[COMPUTER, session.id]]);
          }
          await vi.advanceTimersByTimeAsync(20_000);
          await result;
          expect(h.worker.sent.size).toBe(2);
          expect(h.creates).toHaveLength(1);
          expect(cancels).toEqual([[COMPUTER, session.id]]);
        } finally {
          session.close();
          h.connector.close();
        }
      },
    );
  }

  // Contract: a connector closed while a pending session's grant is read
  // ends that session's output with an error that says it did not open.
  it("names the unready grant when the connector closes during recovery", async () => {
    let ready = false;
    let close = (): void => undefined;
    const { h, session } = await speculative((s) => {
      if (!ready) return unbound(s);
      close();
      return { ...s, status: { ...s.status, phase: "attached" } };
    });
    close = () => {
      h.connector.close();
    };
    try {
      const result = expect(first(session.output, 1)).rejects.toThrow(
        "the pending session is not ready on this connection",
      );
      await vi.advanceTimersByTimeAsync(2100);
      ready = true;
      await vi.advanceTimersByTimeAsync(1000);
      await result;
    } finally {
      session.close();
      h.connector.close();
    }
  });

  it("never replays input sent before the refusal", async () => {
    const { h, session, cancels } = await speculative(unbound);
    try {
      session.write(new Uint8Array([65]));
      await vi.advanceTimersByTimeAsync(2100);
      expect(await first(session.output, 1)).toEqual([refusal]);
      expect(h.worker.sent.size).toBe(1);
      expect(cancels).toEqual([[COMPUTER, session.id]]);
    } finally {
      session.close();
      h.connector.close();
    }
  });

  it("ends the existing read after twenty seconds from refusal", async () => {
    const { h, session, cancels } = await speculative(unbound);
    try {
      const answer = expect(first(session.output, 1)).resolves.toEqual([
        refusal,
      ]);
      await vi.advanceTimersByTimeAsync(21_999);
      expect(cancels).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await answer;
      const count = h.reads.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.reads).toHaveLength(count);
      expect(h.worker.sent.size).toBe(1);
      expect(h.creates).toHaveLength(1);
      expect(cancels).toEqual([[COMPUTER, session.id]]);
    } finally {
      session.close();
      h.connector.close();
    }
  });

  it("stops when closed while pending", async () => {
    const { h, session, cancels } = await speculative(unbound);
    await vi.advanceTimersByTimeAsync(2100);
    session.close();
    await vi.advanceTimersByTimeAsync(21_000);
    expect(cancels).toEqual([]);
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    const count = h.reads.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.reads).toHaveLength(count);
    expect(h.worker.sent.size).toBe(1);
    h.connector.close();
  });

  for (const [name, change] of [
    ["consumed", (s) => ({ ...s, status: { ...s.status, phase: "attached" } })],
    [
      "other grant",
      (s) => ({
        ...s,
        id: "01954e20-7540-7ec4-93ec-14f783e6ab21" as ServedSession["id"],
      }),
    ],
    [
      "other Computer",
      (s) => ({
        ...s,
        computer:
          "01954e20-7540-7ec4-93ec-14f783e6ab05" as ServedSession["computer"],
      }),
    ],
    [
      "other request",
      (s) => ({ ...s, spec: { ...s.spec, idempotencyKey: "other" } }),
    ],
    ["other endpoint", (s) => served(s.spec, 13, 4)],
    ["revoked", putToSleep],
  ] satisfies [string, ReadAnswer][]) {
    it("does not open again for a grant that is " + name, async () => {
      let ready = false;
      const { h, session, cancels } = await speculative((s) =>
        ready ? change(s) : unbound(s),
      );
      try {
        const result = expect(first(session.output, 1)).resolves.toEqual([
          refusal,
        ]);
        await vi.advanceTimersByTimeAsync(2100);
        ready = true;
        await vi.advanceTimersByTimeAsync(1000);
        await result;
        expect(h.worker.sent.size).toBe(1);
        expect(h.creates).toHaveLength(1);
        expect(cancels).toEqual([[COMPUTER, session.id]]);
      } finally {
        session.close();
        h.connector.close();
      }
    });
  }
});

describe("a pending answer without its endpoint", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Contract: a lane to a Computer's machine that ends after becoming ready
  // is forgotten, with the Computer connections on that lane, so the next
  // session on that machine opens another lane instead of asking for the
  // ended lane.
  it("opens a new lane once the lane to the Computer's machine has ended", async () => {
    const h = await harness();
    const before = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(before.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(h.worker.lanes).toHaveLength(1);
    h.worker.endLane(h.worker.lanes[0] ?? 0);
    const after = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(after.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(h.worker.lanes).toHaveLength(2);
  });

  // Contract: a create answered pending without the session's endpoint, as
  // while the Computer's previous Activation is released after it went to
  // sleep, is read again on the session's read route until the session
  // names its endpoint; a read that failed in passing is tried again; the
  // open then connects where the read placed the session, and the session
  // keeps the create's ID.
  it("opens where the session is bound once a read names its endpoint", async () => {
    const h = await harness({
      answer: unbound,
      reads: [
        () => new ApiError({ status: 503, message: "", code: "UNAVAILABLE" }),
        unbound,
        (s) => s,
      ],
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(
      h.reads.map(({ computer, session }) => ({ computer, session })),
    ).toEqual(
      Array(3).fill({
        computer: COMPUTER,
        session: "01954e20-7540-7ec4-93ec-14f783e6ab20",
      }),
    );
    expect(
      h.worker.requests.filter((r) => r.type === "open-computer"),
    ).toMatchObject([
      { hostPod: "01954e20-7540-7ec4-93ec-14f783e6ab17", epoch: "12" },
    ]);
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(session.id).toBe("01954e20-7540-7ec4-93ec-14f783e6ab20");
  });

  // Contract: after the Computer went to sleep, the place the client knew
  // refuses the connection, and the open connects where the session's
  // read places it once it is bound.
  it("reopens where the session is bound after a stale place", async () => {
    const h = await harness({
      known: { epoch: 11, sequence: 2 },
      answer: unbound,
      reads: [(s) => s],
    });
    h.worker.next.push({ refuse: "stale-epoch" });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(
      h.worker.requests
        .filter((r) => r.type === "open-computer")
        .map((r) => (r as { epoch: string }).epoch),
    ).toEqual(["11", "12"]);
    expect(h.reads).toHaveLength(1);
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
  });

  // Contract: a session read final without its endpoint, as one a sleep
  // cancelled before it started, rejects the open with a
  // ComputerSessionEndedError carrying its ID, phase and reason, and no
  // connection is opened; a create that answers so is not read at all.
  it("rejects with the ended session when it is final", async () => {
    const read = await harness({ answer: unbound, reads: [putToSleep] });
    const answered = await harness({ answer: putToSleep });
    for (const h of [read, answered]) {
      const error = await refusal(
        h.connector.open(COMPUTER, { mode: "exec", command: ["true"] }),
      );
      expect(error).toBeInstanceOf(ComputerSessionEndedError);
      expect(error).toMatchObject({
        name: "ComputerSessionEndedError",
        session: "01954e20-7540-7ec4-93ec-14f783e6ab20",
        phase: "cancelled",
        reason: "PutToSleep",
        message:
          "the Computer session 01954e20-7540-7ec4-93ec-14f783e6ab20 ended before it opened: cancelled (PutToSleep)",
      });
      expect(h.worker.requests.some((r) => r.type === "open-computer")).toBe(
        false,
      );
    }
    expect(read.reads).toHaveLength(1);
    expect(answered.reads).toEqual([]);
  });

  // Contract: a command and a terminal whose Computer could not be started
  // reject with a ComputerSessionEndedError that names the cause as its reason
  // and the session to report. It is no ApiError and carries no code.
  it.each([
    { mode: "exec", command: ["true"] },
    { mode: "shell", ...TERMINAL },
  ] as const)("names a failed start to a $mode", async (request) => {
    const h = await harness({
      answer: (session) => ({
        ...session,
        status: {
          phase: "failed",
          reason: ERROR_CODE_START_FAILED,
          readyBy: session.status.readyBy,
        },
      }),
    });
    const error = await refusal(h.connector.open(COMPUTER, request));
    expect(error).toBeInstanceOf(ComputerSessionEndedError);
    expect(error).toMatchObject({
      phase: "failed",
      reason: "START_FAILED",
      session: "01954e20-7540-7ec4-93ec-14f783e6ab20",
    });
    expect(error).not.toHaveProperty("code");
    h.connector.close();
  });

  // Contract: a stream sent to the Computer's known place before the
  // create answered fails with the ComputerSessionEndedError as soon as the
  // create answers the session final without its endpoint.
  it("fails a stream already sent when the session ended", async () => {
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      answer: putToSleep,
      holdCreate: true,
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    h.release?.();
    const reader = session.output.getReader();
    const ending = await (async (): Promise<unknown> => {
      for (;;) {
        const step = await reader.read().then(
          (r) => r,
          (error: unknown) => ({ error }),
        );
        if ("error" in step) return step.error;
        if (step.done) return undefined;
      }
    })();
    expect(ending).toBeInstanceOf(ComputerSessionEndedError);
    expect(h.reads).toEqual([]);
  });

  // Contract: the reads are bounded: a session still unbound 30 s after
  // its create answered, its readyBy already past, rejects the open with a
  // TimeoutError naming that readyBy, the reads' pauses grow from 100 ms to
  // at most 1 s, and no connection is opened.
  it("gives up on a session that stays unbound", async () => {
    const h = await harness({ answer: unbound, reads: [unbound] });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opening = refusal(
      h.connector.open(COMPUTER, { mode: "exec", command: ["true"] }),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.reads.length).toBeGreaterThan(20);
    expect(h.reads.length).toBeLessThan(40);
    await vi.advanceTimersByTimeAsync(1);
    const error = await opening;
    expect(error).toBeInstanceOf(DOMException);
    expect(error).toMatchObject({
      name: "TimeoutError",
      message:
        "computer session 01954e20-7540-7ec4-93ec-14f783e6ab20 was not bound to an Activation by its ready-by time 2026-01-02T03:06:05Z",
    });
    expect(h.reads.every(({ signal }) => signal.aborted)).toBe(true);
    expect(h.worker.requests.some((r) => r.type === "open-computer")).toBe(
      false,
    );
  });

  // Contract: a session whose readyBy is still ahead is read past 30 s, as
  // while its Computer's files are fetched: the platform keeps it pending
  // only while the wake makes progress, so the open connects once a read
  // names the session's endpoint instead of giving up.
  it("waits past 30 s while the session's readyBy is ahead", async () => {
    const ahead = new Date(Date.now() + 60_000).toISOString();
    const pending = (s: ServedSession): ServedSession => unboundUntil(s, ahead);
    const h = await harness({
      answer: pending,
      reads: [...Array<ReadAnswer>(40).fill(pending), (s) => s],
    });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let settled = false;
    const opening = h.connector
      .open(COMPUTER, { mode: "exec", command: ["true"] })
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(35_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    const session = await opening;
    expect(h.reads.length).toBe(41);
    expect(
      h.worker.requests.filter((r) => r.type === "open-computer"),
    ).toHaveLength(1);
    session.close();
  });

  // Contract: a pending session's readyBy moves forward while its wake
  // makes progress; the reads follow the latest one read and stop once it
  // has passed by 30 s, rejecting with a TimeoutError naming that readyBy.
  it("follows a moving readyBy and then gives up", async () => {
    const first = Date.now() + 5_000;
    const moved = first + 30_000;
    const iso = (ms: number): string => new Date(ms).toISOString();
    const h = await harness({
      answer: (s) => unboundUntil(s, iso(first)),
      reads: [(s) => unboundUntil(s, iso(moved))],
    });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let settled = false;
    const opening = refusal(
      h.connector
        .open(COMPUTER, { mode: "exec", command: ["true"] })
        .finally(() => {
          settled = true;
        }),
    );
    // The first readyBy's bound, 35 s, has passed; the moved one holds.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await opening;
    const named = new Date(Math.floor(moved / 1_000) * 1_000)
      .toISOString()
      .replace(".000Z", "Z");
    expect(error).toMatchObject({
      name: "TimeoutError",
      message: `computer session 01954e20-7540-7ec4-93ec-14f783e6ab20 was not bound to an Activation by its ready-by time ${named}`,
    });
    expect(h.worker.requests.some((r) => r.type === "open-computer")).toBe(
      false,
    );
  });

  // Contract: closing the connector ends the reads at once: the open
  // rejects with an AbortError and no read follows.
  it("stops reading when the connector closes", async () => {
    const h = await harness({ answer: unbound, reads: [unbound] });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opening = refusal(
      h.connector.open(COMPUTER, { mode: "exec", command: ["true"] }),
    );
    await vi.advanceTimersByTimeAsync(350);
    const reads = h.reads.length;
    expect(reads).toBe(2);
    h.connector.close();
    expect(await opening).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.reads).toHaveLength(reads);
  });

  // Contract: a read that the platform refuses for good, such as HTTP 404,
  // fails the open with that refusal, and no read follows it.
  it("fails the open on a read the platform refuses", async () => {
    const gone = new ApiError({
      status: 404,
      message: "",
      code: "COMPUTER_SESSION_NOT_FOUND",
    });
    const h = await harness({ answer: unbound, reads: [() => gone] });
    expect(
      await refusal(
        h.connector.open(COMPUTER, { mode: "exec", command: ["true"] }),
      ),
    ).toBe(gone);
    expect(h.reads).toHaveLength(1);
  });

  // Contract: the connector reads a session with one GET on its
  // Computer's by-ID session route, and refuses an answer naming another
  // session.
  it("reads the session on its by-ID route", async () => {
    const id = "01954e20-7540-7ec4-93ec-14f783e6ab20";
    const sessions = `${namespacePathPrefix}/computers/by-id/${COMPUTER}/sessions/`;
    const path = `${sessions}${id}`;
    const body = served({
      operation: "shell",
      attachment: "endpoint",
      endpoint: { mode: "exec" },
      idempotencyKey: "request-1",
    });
    const plane = new FakeControlPlane({
      routes: (request) =>
        request.url.host === subnetHost &&
        request.url.pathname.startsWith(sessions)
          ? json(body)
          : undefined,
    });
    const { context } = plane.client();
    const api = computerEndpointApi(() => Promise.resolve(context));
    const signal = new AbortController().signal;
    expect(await api.readSession(COMPUTER, id, signal)).toEqual(body);
    const sent = plane.subnetRequests();
    expect(sent.map((r) => [r.method, r.url.pathname])).toEqual([
      ["GET", path],
    ]);
    await expect(
      api.readSession(COMPUTER, "01954e20-7540-7ec4-93ec-14f783e6ab21", signal),
    ).rejects.toThrow(
      "read computer session response names a different session",
    );
  });
});

describe("a lane being replaced", () => {
  /** The worker's requests of `type`. */
  function requests(h: Harness, type: PageToWorker["type"]): PageToWorker[] {
    return h.worker.requests.filter((r) => r.type === type);
  }

  // A reset at stream open costs one more lane and one more connection.
  // The first connection keeps carrying traffic on the draining lane.
  it("opens a refused connection on another lane once", async () => {
    const h = await harness();
    const a = await h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
    expect(await first(a.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    const [kept] = h.worker.lanes;
    h.worker.draining.add(kept ?? 0);

    const b = await h.connector.open(OTHER, { mode: "shell", ...TERMINAL });
    expect(await first(b.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(h.worker.lanes).toHaveLength(2);
    expect(requests(h, "open-lane")).toHaveLength(2);
    const opens = requests(h, "open-computer");
    expect(opens.map((r) => (r as { lane: number }).lane)).toEqual([
      kept,
      kept,
      h.worker.lanes[1],
    ]);
    expect(requests(h, "open-stream")).toHaveLength(2);

    a.write(enc.encode("still"));
    expect(await first(a.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("still") },
    ]);
    h.connector.close();
  });

  // While the first connection awaits the data dock's reply, another
  // connection can replace its lane. A late reset uses that replacement.
  it("redials once on a reset while reading the data dock reply", async () => {
    const h = await harness();
    const held = new Promise<() => void>((resolve) => {
      h.worker.next.push({ holdReset: resolve });
    });
    const run = { mode: "exec", command: ["true"] } as const;
    const opening = h.connector.open(COMPUTER, run);
    try {
      const reset = await held;
      expect(requests(h, "open-stream")).toHaveLength(0);
      const [kept] = h.worker.lanes;
      h.worker.draining.add(kept ?? 0);
      const other = await h.connector.open(OTHER, run);
      expect(await first(other.output, 1)).toMatchObject([{ type: "opened" }]);
      reset();
      const command = await opening;
      expect(await first(command.output, 1)).toMatchObject([
        { type: "opened" },
      ]);
      expect(h.worker.lanes).toHaveLength(2);
      const replacement = h.worker.lanes[1];
      expect(requests(h, "open-computer")).toMatchObject([
        { computer: COMPUTER, lane: kept },
        { computer: OTHER, lane: kept },
        { computer: OTHER, lane: replacement },
        { computer: COMPUTER, lane: replacement },
      ]);
      expect(h.creates).toHaveLength(2);
      expect(h.reads).toHaveLength(0);
      expect(requests(h, "open-stream")).toHaveLength(2);
      expect(requests(h, "write")).toHaveLength(2);
    } finally {
      h.connector.close();
    }
  });

  // Contract: a reset and the connector's close delivered together leave no
  // live dock on which to replace the lane.
  it("does not redial after the connector closes", async () => {
    const h = await harness();
    const held = new Promise<() => void>((resolve) => {
      h.worker.next.push({ holdReset: resolve });
    });
    const opening = h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    try {
      const reset = await held;
      reset();
      h.connector.close();
      expect(await refusal(opening)).toBeInstanceOf(Error);
      expect(requests(h, "open-lane")).toHaveLength(1);
      expect(requests(h, "open-computer")).toHaveLength(1);
      expect(requests(h, "open-stream")).toHaveLength(0);
    } finally {
      h.connector.close();
    }
  });

  // Contract: an open whose dock ends before its Computer connection is made
  // has carried nothing, so it connects once more on a new dock, with the
  // same create and request ID. A second loss ends it.
  it("connects once more after its dock closes, with one create", async () => {
    for (const losses of [1, 2]) {
      const h = await harness();
      const opening = refusal(
        h.connector
          .open(COMPUTER, { mode: "exec", command: ["true"] })
          .then((session) => {
            session.close();
          }),
      );
      try {
        for (let n = 1; n <= losses; n++) {
          const held = new Promise<() => void>((resolve) => {
            h.worker.next.push({ holdReset: resolve });
          });
          (await held)();
          h.worker.endDock();
        }
        const error = await opening;
        if (losses === 1) expect(error).toBeUndefined();
        else expect(error).toBeInstanceOf(Error);
        expect(requests(h, "dock").length).toBe(2);
        expect(requests(h, "open-computer")).toHaveLength(2);
        expect(requests(h, "open-stream")).toHaveLength(2 - losses);
        expect(h.creates).toHaveLength(1);
      } finally {
        h.connector.close();
      }
    }
  });

  // A second refusal ends the attempt. The next command gets its own lane.
  it("reports a second refusal without a third try", async () => {
    const h = await harness();
    const a = await h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
    await first(a.output, 1);
    h.worker.drainEvery = true;
    const error = await refusal(
      h.connector.open(OTHER, { mode: "shell", ...TERMINAL }),
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "the Computer connection ended: transport",
    );
    expect(requests(h, "open-lane")).toHaveLength(2);
    expect(requests(h, "open-computer")).toHaveLength(3);
    h.worker.drainEvery = false;
    await h.connector.open(OTHER, { mode: "shell", ...TERMINAL });
    expect(requests(h, "open-lane")).toHaveLength(3);
    expect(requests(h, "open-computer")).toHaveLength(4);
    h.connector.close();
  });

  // A reset with any other code ends the attempt on its first lane.
  it("does not open again after a reset with another code", async () => {
    const h = await harness();
    const a = await h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
    await first(a.output, 1);
    h.worker.drainEvery = true;
    h.worker.drainCode = 0x21;
    const error = await refusal(
      h.connector.open(OTHER, { mode: "shell", ...TERMINAL }),
    );
    expect((error as Error).message).toBe(
      "the Computer connection ended: transport",
    );
    expect(requests(h, "open-lane")).toHaveLength(1);
    expect(requests(h, "open-computer")).toHaveLength(2);
    h.connector.close();
  });

  // Contract: on a lane that refuses nothing, a second Computer on the same
  // machine shares the lane: one lane and one connection request each.
  it("opens no more lanes or connections on the good path", async () => {
    const h = await harness();
    const a = await h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
    await first(a.output, 1);
    const b = await h.connector.open(OTHER, { mode: "shell", ...TERMINAL });
    await first(b.output, 1);
    expect(requests(h, "open-lane")).toHaveLength(1);
    expect(requests(h, "open-computer")).toHaveLength(2);
    expect(requests(h, "open-stream")).toHaveLength(2);
    h.connector.close();
  });
});

describe("computer files sessions", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Contract: a files session is created as an endpoint session of mode
  // `files`, and its stream opens with mode `files`,
  // no terminal and no features, exactly the published open.
  it("opens a files session", async () => {
    const { connector, worker, creates } = await harness();
    await connector.openFiles(COMPUTER, { onListing: () => undefined });
    expect(creates).toHaveLength(1);
    expect(creates[0]?.endpoint).toEqual({ mode: "files" });
    const [open] = [...worker.sent.values()][0] ?? [];
    expect(open).toEqual({
      type: "open",
      profile: "workload-session/json-v2",
      requestID: creates[0]?.idempotencyKey,
      mode: "files",
      tty: false,
    });
  });

  it("reads on an existing files stream when the endpoint offers it", async () => {
    const { connector, worker, creates } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1", fileRead: true };
    const files = await connector.openFiles(COMPUTER, {
      onListing: () => undefined,
    });
    const reply = files.readFile("main.go", { maxBytes: 100 });
    await vi.waitFor(() => {
      expect([...worker.sent.values()][0]?.[1]).toEqual({
        type: "read_file",
        requestID: "1",
        path: "main.go",
        maxBytes: 100,
      });
    });
    worker.deliver({ type: "file_data", requestID: "1", data: "b2sK" });
    expect(await reply).toEqual({ data: new TextEncoder().encode("ok\n") });
    expect(creates).toHaveLength(1);
    files.close();
  });

  // Contract: watch and unwatch travel on the session's stream, passes
  // arrive whole, and close sends `end` and finishes the stream.
  it("watches, lists and closes over the stream", async () => {
    const { connector, worker } = await harness();
    const seen: FolderListing[] = [];
    const files = await connector.openFiles(COMPUTER, {
      onListing: (l) => seen.push(l),
    });
    files.watch("src");
    worker.deliver({
      type: "listing",
      path: "src",
      entries: [{ name: "a", type: "file", size: 1, mode: 420, modified: 5 }],
      more: true,
    });
    worker.deliver({ type: "listing", path: "src", entries: [], more: false });
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
    });
    expect(seen[0]).toEqual({
      path: "src",
      entries: [{ name: "a", type: "file", size: 1, mode: 420, modified: 5 }],
    });
    files.unwatch("src");
    files.close();
    expect(await files.ended).toEqual({ reason: "closed" });
    const stream = [...worker.sent.keys()][0] ?? 0;
    expect(worker.sent.get(stream)?.slice(1)).toEqual([
      { type: "watch", path: "src" },
      { type: "unwatch", path: "src" },
      { type: "end" },
    ]);
    expect(worker.requests.filter((r) => r.type === "finish")).toHaveLength(1);
  });

  // Contract: a Computer that is not awake refuses the session; a refusal
  // that arrives while the connection is made rejects the open with the
  // typed refusal.
  it("rejects with the refusal when the Computer is not awake", async () => {
    const notAwake = new ComputerNotAwakeError({
      status: 409,
      message: "",
      code: "COMPUTER_NOT_AWAKE",
    });
    const { connector } = await harness({
      known: { epoch: 12, sequence: 3 },
      refuseCreate: notAwake,
    });
    expect(
      await refusal(
        connector.openFiles(COMPUTER, { onListing: () => undefined }),
      ),
    ).toBe(notAwake);
  });

  // Contract: a files session is renewed with the connector's sessions
  // while open and no longer once closed, including when it is closed
  // before its create answers.
  it("is renewed while open and not after it closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewals: string[][] = [];
    const open = await harness({ renewals });
    const files = await open.connector.openFiles(COMPUTER, {
      onListing: () => undefined,
    });
    vi.advanceTimersByTime(60_000);
    expect(renewals).toEqual([["01954e20-7540-7ec4-93ec-14f783e6ab20"]]);
    files.close();
    vi.advanceTimersByTime(60_000);
    expect(renewals).toHaveLength(1);
    open.connector.close();

    const held: string[][] = [];
    const h = await harness({
      holdCreate: true,
      known: { epoch: 12, sequence: 3 },
      renewals: held,
    });
    const early = await h.connector.openFiles(COMPUTER, {
      onListing: () => undefined,
    });
    early.close();
    h.release?.();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(60_000);
    expect(held).toEqual([]);
    h.connector.close();
  });

  // Contract: a session whose renewal the platform answers with HTTP 404,
  // or with HTTP 409 and SESSION_FINAL, is never renewed again, and its
  // stream is left open for the endpoint to end; a session whose renewal
  // failed with a server error is renewed again within seconds.
  it("stops renewing a session the platform no longer holds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const [unknown, final, failing] = [
      "01954e20-7540-7ec4-93ec-14f783e6ab21",
      "01954e20-7540-7ec4-93ec-14f783e6ab22",
      "01954e20-7540-7ec4-93ec-14f783e6ab23",
    ] as const;
    const sessions = `${namespacePathPrefix}/computers/by-id/${COMPUTER}/sessions`;
    const plane = new FakeControlPlane({
      routes: (request) => {
        if (request.url.host !== subnetHost) return undefined;
        switch (request.url.pathname) {
          case `${sessions}/${unknown}/renew`:
            return errorResponse(404, "COMPUTER_SESSION_NOT_FOUND", "gone");
          case `${sessions}/${final}/renew`:
            return errorResponse(409, ERROR_CODE_SESSION_FINAL, "ended");
          case `${sessions}/${failing}/renew`:
            return errorResponse(503, "UNAVAILABLE", "unavailable");
          default:
            return undefined;
        }
      },
    });
    const { context } = plane.client();
    const endpoint = computerEndpointApi(() => Promise.resolve(context));
    const renewals: string[][] = [];
    const ids = [unknown, final, failing];
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      answer: (session) => ({
        ...session,
        id: (ids.shift() ?? "") as ServedSession["id"],
      }),
      renewals,
      renew: (computer, held, over) =>
        endpoint.renewSessions(computer, held, over),
    });
    for (let n = 0; n < 3; n++) {
      await h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
      });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    await settle(() => renewals.length === 3, 15_000, 100);
    expect(renewals.map((round) => [...round].sort())).toEqual([
      [unknown, final, failing],
      [failing],
      [failing],
    ]);
    expect(h.worker.requests.filter((r) => r.type === "finish")).toEqual([]);
    h.connector.close();
  });

  // Contract: a session whose stream the endpoint answers first with an
  // error it sends only before a session starts (invalid_request,
  // unsupported, busy, not_granted) is cancelled once and never renewed, so
  // it holds nothing until its attach deadline. Any other first error
  // leaves the session to the platform.
  it("cancels a session whose open the endpoint refused before it started", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = "01954e20-7540-7ec4-93ec-14f783e6ab20";
    const codes = [
      ["invalid_request", true],
      ["unsupported", true],
      ["busy", true],
      ["not_granted", true],
      ["refused", false],
      ["start_failed", false],
      ["shell_not_found", false],
      ["ended", false],
    ] as const;
    for (const [code, cancels] of codes) {
      const cancelled: string[][] = [];
      const renewals: string[][] = [];
      const h = await harness({ cancels: cancelled, renewals });
      h.worker.answerOpen = { type: "error", code, message: "refused" };
      const session = await h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["/bin/sh", "-c", "echo hi > out.txt"],
      });
      expect(await first(session.output, 1)).toEqual([
        { type: "error", code, message: "refused" },
      ]);
      await vi.waitFor(() => {
        expect(session.id).toBe(id);
      });
      expect(cancelled, code).toEqual(cancels ? [[COMPUTER, id]] : []);
      vi.advanceTimersByTime(60_000);
      expect(renewals, code).toEqual(cancels ? [] : [[id]]);
      h.connector.close();
    }
  });

  // Contract: an opened that does not answer its open's mode, as one
  // carrying an SSH host key on a stream that is not ssh, errors the output
  // with a fixed sentence, finishes the stream, and leaves the session
  // unrenewed; the opened of the stream's own mode is taken.
  it("refuses an opened that carries a host key on a stream that is not ssh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewals: string[][] = [];
    const h = await harness({ renewals });
    h.worker.answerOpen = {
      type: "opened",
      session: "s-1",
      hostKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBfLefsrQSDysexl5BmNbgiyjoE/6wHkpACDm4XhgIDO",
    };
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    const reader = session.output.getReader();
    const read = reader.read();
    await expect(read).rejects.toThrow(
      new FrameError("the endpoint's opened does not answer the stream's mode"),
    );
    const error: unknown = await read.catch((e: unknown) => e);
    expect(String(error)).not.toContain("AAAAC3Nza");
    expect(h.worker.requests.filter((r) => r.type === "finish")).toHaveLength(
      1,
    );
    await vi.waitFor(() => {
      expect(session.id).toBe("01954e20-7540-7ec4-93ec-14f783e6ab20");
    });
    vi.advanceTimersByTime(60_000);
    expect(renewals).toEqual([]);
    h.connector.close();
  });

  // Contract: a refusal that arrives before the create answers cancels the
  // session once the answer names it.
  it("cancels a refused session once its create answers", async () => {
    const cancelled: string[][] = [];
    const h = await harness({
      holdCreate: true,
      known: { epoch: 12, sequence: 3 },
      cancels: cancelled,
    });
    h.worker.answerOpen = { type: "error", code: "not_granted", message: "x" };
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    expect(await first(session.output, 1)).toEqual([
      { type: "error", code: "not_granted", message: "x" },
    ]);
    expect(cancelled).toEqual([]);
    h.release?.();
    await vi.waitFor(() => {
      expect(cancelled).toEqual([
        [COMPUTER, "01954e20-7540-7ec4-93ec-14f783e6ab20"],
      ]);
    });
    h.connector.close();
  });

  // Contract: every create states the client the connector was given, and
  // `sdk` when it was given none.
  it("states its client on every create", async () => {
    const plain = await harness();
    await plain.connector.open(COMPUTER, { mode: "exec", command: ["true"] });
    expect(plain.creates[0]?.client).toBe("sdk");
    const named = await harness({ client: "console" });
    await named.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    expect(named.creates[0]?.client).toBe("console");
  });

  // Contract: an open is judged before anything is sent, its stream as the
  // endpoint judges it and its create as the platform does: a shell without
  // a terminal, a terminal size, type or locale out of bounds, a relative
  // shell and an exec without a command are refused with no create, no
  // dock and no stream.
  it("refuses an invalid open before anything is sent", async () => {
    const { connector, worker, creates } = await harness();
    const refused: readonly [SessionOpen, string][] = [
      [
        { mode: "shell" },
        "a shell session runs on a terminal and names no command",
      ],
      [
        { mode: "shell", tty: true, term: "xterm" },
        "a terminal session states its size, and only a terminal session does",
      ],
      [
        { mode: "exec", command: [] },
        "an exec's command must hold 1 to 1024 arguments",
      ],
      [
        { ...TERMINAL, mode: "shell", size: { cols: 0, rows: 24 } },
        "terminal size 0x24 is outside 1 to 10000",
      ],
      [
        { ...TERMINAL, mode: "shell", size: { cols: 80, rows: 10_001 } },
        "terminal size 80x10001 is outside 1 to 10000",
      ],
      [
        { ...TERMINAL, mode: "shell", term: "kitty" },
        "unsupported terminal.type",
      ],
      [
        { ...TERMINAL, mode: "shell", locale: "en US" },
        "terminal.locale is invalid",
      ],
      [
        { ...TERMINAL, mode: "shell", shell: "zsh" },
        'shell "zsh" is not a clean absolute path',
      ],
      [
        { ...TERMINAL, mode: "shell", shell: "/bin//zsh" },
        'shell "/bin//zsh" is not a clean absolute path',
      ],
    ];
    for (const [open, message] of refused) {
      await expect(connector.open(COMPUTER, open)).rejects.toThrow(
        new TypeError(message),
      );
    }
    expect(creates).toEqual([]);
    expect(worker.requests).toEqual([]);
  });

  // Contract: the connector never opens an ssh stream, whose bytes after
  // opened are raw SSH rather than frames, and never reattaches, so no
  // reattach can name an ssh session: either open is refused with a fixed
  // sentence before any create, dock or stream, and the Computer is
  // neither woken nor reached.
  it("refuses an ssh or a reattach open before anything is sent", async () => {
    const { connector, worker, creates } = await harness();
    const ssh = { mode: "ssh" } as unknown as SessionOpen;
    await expect(connector.open(COMPUTER, ssh)).rejects.toThrow(
      new TypeError(
        "an ssh session carries raw bytes after opened and opens with OpenSSH",
      ),
    );
    const reattach = {
      mode: "reattach",
      session: "01954e20-7540-7ec4-93ec-14f783e6ab21",
    } as unknown as SessionOpen;
    await expect(connector.open(COMPUTER, reattach)).rejects.toThrow(
      new TypeError("unsupported mode"),
    );
    expect(creates).toEqual([]);
    expect(worker.requests).toEqual([]);
  });

  // Contract: a shell is judged by the stream's rule alone: an absolute,
  // clean path without NUL, the root included; and a resize outside 1 to
  // 10000 cells each way is refused and sends nothing.
  it("judges a shell by the stream rule and refuses a resize out of bounds", async () => {
    const { connector, worker } = await harness();
    const session = await connector.open(COMPUTER, {
      ...TERMINAL,
      mode: "shell",
      shell: "/",
    });
    const writes = (): number =>
      worker.requests.filter((r) => r.type === "write").length;
    const before = writes();
    expect(() => {
      session.resize({ cols: 0, rows: 24 });
    }).toThrow(new TypeError("terminal size 0x24 is outside 1 to 10000"));
    expect(writes()).toBe(before);
    session.resize({ cols: 120, rows: 40 });
    expect(writes()).toBe(before + 1);
  });
});

describe("session trust floor", () => {
  const docks = (worker: { requests: readonly { type: string }[] }): number =>
    worker.requests.filter((r) => r.type === "dock").length;

  /** `floor`, recording every version it accepted, with its key. */
  function recording(floor: TrustFloor): {
    readonly floor: TrustFloor;
    readonly accepted: [string, string, number][];
  } {
    const accepted: [string, string, number][] = [];
    return {
      accepted,
      floor: {
        accept: async (network, scope, version) => {
          await floor.accept(network, scope, version);
          accepted.push([network, scope, version]);
        },
      },
    };
  }

  /** What `ready` settled with: `ok`, or the rejection. */
  async function readied(h: Harness): Promise<unknown> {
    return await h.connector.ready().then(
      () => "ok",
      (error: unknown) => error,
    );
  }

  // Contract: a bundle older than one a connector of the same floor
  // accepted is refused with the rollback sentence, and nothing docks.
  it("refuses a rollback across connectors sharing a floor", async () => {
    const { floor, accepted } = recording(memoryTrustFloor());
    const newer = await harness({ trustVersion: 7, trustFloor: floor });
    expect(await readied(newer)).toBe("ok");
    const older = await harness({ trustVersion: 6, trustFloor: floor });
    const refused = await readied(older);
    expect(refused).toBeInstanceOf(SessionTrustError);
    expect((refused as Error).message).toBe(
      "session trust bundle is older than one already accepted",
    );
    expect(docks(older.worker)).toBe(0);
    expect(accepted).toEqual([["example.test", "zone-a", 7]]);
  });

  // Contract: the scope is the client's own: a server that replays an old,
  // validly signed bundle naming a Zone this page never accepted is refused
  // because the bundle names another Zone than the client's placement, and
  // its version never reaches the floor.
  it("refuses an old bundle naming another Zone", async () => {
    const { floor, accepted } = recording(memoryTrustFloor());
    expect(
      await readied(await harness({ trustVersion: 7, trustFloor: floor })),
    ).toBe("ok");
    const replayed = await harness({
      trustVersion: 1,
      trustZone: "zone-b",
      trustFloor: floor,
    });
    const refused = await readied(replayed);
    expect(refused).toBeInstanceOf(SessionTrustError);
    expect((refused as Error).message).toBe(
      "trust document names another network, zone or role",
    );
    expect(docks(replayed.worker)).toBe(0);
    expect(accepted).toEqual([["example.test", "zone-a", 7]]);
  });

  // Contract: a bundle of the version accepted before, or a higher one,
  // docks, each held to the floor of the client's Zone.
  it("accepts an equal or a higher version", async () => {
    const { floor, accepted } = recording(memoryTrustFloor());
    for (const version of [4, 4, 9]) {
      const h = await harness({ trustVersion: version, trustFloor: floor });
      expect(await readied(h)).toBe("ok");
      expect(docks(h.worker)).toBe(1);
    }
    expect(accepted.map(([, , version]) => version)).toEqual([4, 4, 9]);
  });

  // Contract: only a bundle that verified reaches the floor: one no pinned
  // key signed is refused before it.
  it("holds only a verified bundle to the floor", async () => {
    const { floor, accepted } = recording(memoryTrustFloor());
    const forged = await harness({
      trustVersion: 12,
      trustFloor: floor,
      pinAnotherKey: true,
    });
    expect(await readied(forged)).toMatchObject({
      message: "session trust is not signed by a trusted Network key",
    });
    expect(accepted).toEqual([]);
    expect(docks(forged.worker)).toBe(0);
  });

  // Contract: a floor that cannot be read or written refuses the bundle
  // with a SessionTrustError carrying the failure, and nothing docks; a
  // placement that names no trust scope refuses it before the floor.
  it("refuses the dock when the floor is unavailable", async () => {
    const failure = new Error("storage unavailable");
    const h = await harness({
      trustFloor: { accept: () => Promise.reject(failure) },
    });
    const refused = await readied(h);
    expect(refused).toBeInstanceOf(SessionTrustError);
    expect(refused).toMatchObject({
      message: "session trust floor is unavailable",
      cause: failure,
    });
    expect(docks(h.worker)).toBe(0);
    const unscoped = await harness({ scope: "" });
    expect(await readied(unscoped)).toMatchObject({
      message: "the client's placement names no session trust scope",
    });
  });

  // Contract: a connector given no floor uses the page's one default
  // floor, kept in IndexedDB where the page offers it: two connectors of
  // the page share it, a rollback is refused across them, and the floor's
  // record is in the database.
  it("uses one IndexedDB floor per page by default", async () => {
    const idb = new FakeIndexedDb();
    vi.resetModules();
    vi.stubGlobal("indexedDB", idb.factory);
    try {
      const fresh = await import("../src/computer-connection/connector.js");
      const first = await harness({
        trustVersion: 5,
        trustFloor: "default",
        build: fresh.computerConnector,
      });
      expect(await readied(first)).toBe("ok");
      const second = await harness({
        trustVersion: 4,
        trustFloor: "default",
        build: fresh.computerConnector,
      });
      expect(await readied(second)).toMatchObject({
        name: "SessionTrustError",
        message: "session trust bundle is older than one already accepted",
      });
      expect(idb.opens).toBe(1);
      const records = idb.databases
        .get("idyl-session-trust")
        ?.stores.get("floors")?.records;
      expect([...(records?.values() ?? [])]).toEqual([
        { network: "example.test", scope: "zone-a", version: 5 },
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  // Contract: the scope comes from the Account's own discovery, through the
  // public client: a bundle naming another Zone than discovery names is
  // refused, and discovery that names no Zone refuses the dock before any
  // bundle is judged.
  it("takes the scope from discovery", async () => {
    const network = async (
      bundleZone: string,
      discoveryZone: string,
    ): Promise<{
      readonly ready: unknown;
      readonly worker: FakeWorker;
      readonly trusts: number;
    }> => {
      const trust = await signedTrust(3, bundleZone);
      const plane = new FakeNetwork(
        (request) => {
          const { pathname } = request.url;
          if (pathname === "/v1/session-trust") return json(trust.response);
          if (
            pathname ===
            `/v1/accounts/${accountId}/subnets/${subnetSlug}/client-certificates`
          ) {
            return json({
              chain: [encodeBase64(Uint8Array.of(5))],
              admissionLease: encodeBase64(Uint8Array.of(6)),
              notAfter: new Date(Date.now() + 3_600_000).toISOString(),
            });
          }
          return undefined;
        },
        { zone: discoveryZone },
      );
      const worker = new FakeWorker();
      const connector = plane.client().computers.connector({
        worker,
        module: {},
        network: "example.test",
        trustKeys: [trust.key],
        trustFloor: memoryTrustFloor(),
      });
      const ready = await connector.ready().then(
        () => "ok",
        (error: unknown) => error,
      );
      // Session trust is served to be cached: its request leaves caching to
      // the runtime.
      const trusts = plane
        .computerRequests()
        .filter((request) => request.url.pathname === "/v1/session-trust");
      for (const { init } of trusts) expect(init).not.toHaveProperty("cache");
      return { ready, worker, trusts: trusts.length };
    };
    const same = await network("zone-a", "zone-a");
    expect(same.ready).toBe("ok");
    expect(same.trusts).toBeGreaterThan(0);
    const other = await network("zone-b", "zone-a");
    expect(other.ready).toMatchObject({
      name: "SessionTrustError",
      message: "trust document names another network, zone or role",
    });
    expect(docks(other.worker)).toBe(0);
    const none = await network("zone-a", "");
    expect(none.ready).toMatchObject({
      name: "SessionTrustError",
      message: "the client's placement names no session trust scope",
    });
    expect(docks(none.worker)).toBe(0);
  });
});

/** The session's ID as `served` answers it. */
const SESSION = "01954e20-7540-7ec4-93ec-14f783e6ab20";

/** `session` placed at another sandbox than the one a test remembers. */
function moved(session: ServedSession): ServedSession {
  const endpoint = session.status.endpoint;
  if (endpoint === undefined) return session;
  return {
    ...session,
    status: {
      ...session.status,
      endpoint: {
        ...endpoint,
        placement: { ...endpoint.placement, sequence: 4 },
      },
    },
  };
}

describe("a connection attempt", () => {
  for (const request of [
    { mode: "shell", ...TERMINAL },
    { mode: "exec", command: ["true"] },
  ] as const) {
    it(`does not retry a refused ${request.mode} when the machine is unreachable`, async () => {
      const failure = new ApiError({
        status: 409,
        code: "COMPUTER_UNREACHABLE",
        message: "Try again shortly.",
        retryAfterMs: 60_000,
      });
      const h = await harness({ refuseCreate: failure });
      try {
        await expect(h.connector.open(COMPUTER, request)).rejects.toBe(failure);
        expect(h.creates).toHaveLength(1);
        expect(h.reads).toHaveLength(0);
      } finally {
        h.connector.close();
      }
    });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  /** `session` failed by the platform before it started: no endpoint. */
  const failedByPlatform = (session: ServedSession): ServedSession => ({
    ...session,
    status: {
      phase: "failed",
      reason: "WAKE_TIMEOUT",
      readyBy: session.status.readyBy,
    },
  });

  // Contract: a connection to the place the client knows that is never
  // established ends the open 30 s after the attempt began, with a
  // TimeoutError once one read finds the session not final; the
  // connection is closed so the next open connects afresh, the create's
  // endpoint, the same place, is not dialled again, and the session is
  // cancelled.
  it("ends 30 s after it began when the connection is never established", async () => {
    const cancels: string[][] = [];
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      cancels,
      reads: [(s) => s],
    });
    h.worker.next.push({ silent: true });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let settled = false;
    const opening = refusal(
      h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL }).finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await opening).toMatchObject({
      name: "TimeoutError",
      message: "the Computer connection was not established within 30000 ms",
    });
    expect(
      h.worker.requests.filter((r) => r.type === "open-computer"),
    ).toHaveLength(1);
    expect(h.worker.requests.some((r) => r.type === "close-computer")).toBe(
      true,
    );
    expect(h.reads).toHaveLength(1);
    expect(cancels).toEqual([[COMPUTER, SESSION]]);
  });

  // Contract: a session the platform failed after its create answered is
  // read once when the attempt gives up, and ends the open with its reason
  // rather than the TimeoutError.
  it("ends with the platform's reason when the session failed meanwhile", async () => {
    const cancels: string[][] = [];
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      reads: [failedByPlatform],
      cancels,
    });
    h.worker.next.push({ silent: true });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const opening = refusal(
      h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await opening;
    expect(error).toBeInstanceOf(ComputerSessionEndedError);
    expect(error).toMatchObject({ phase: "failed", reason: "WAKE_TIMEOUT" });
    expect(cancels).toEqual([[COMPUTER, SESSION]]);
  });

  // Contract: an open whose connection fails outright on the answered place
  // reads its session once and cancels it once the create has answered.
  it("cancels the session of an open whose connection fails", async () => {
    const cancels: string[][] = [];
    const h = await harness({ cancels, reads: [(s) => s] });
    h.worker.next.push({ refuse: "not-here" });
    await h.connector.ready();
    expect(
      await refusal(h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL })),
    ).toBeInstanceOf(Error);
    expect(h.reads).toHaveLength(1);
    expect(cancels).toEqual([[COMPUTER, SESSION]]);
  });

  // Contract: a create that answers another place than the one the client
  // remembered ends the attempt there at once; the answered place is
  // connected to with 30 s of its own, so a stale place never holds the
  // open past the create's answer.
  it("leaves a remembered place the create contradicts at once", async () => {
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      holdCreate: true,
      answer: (s) => moved(s),
    });
    h.worker.next.push({ silent: true });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let opened = false;
    const opening = h.connector
      .open(COMPUTER, { mode: "shell", ...TERMINAL })
      .then((session) => {
        opened = true;
        return session;
      });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(opened).toBe(false);
    h.release?.();
    await vi.advanceTimersByTimeAsync(0);
    const session = await opening;
    expect(
      h.worker.requests.filter((r) => r.type === "open-computer"),
    ).toHaveLength(2);
    expect(h.worker.requests.some((r) => r.type === "close-computer")).toBe(
      true,
    );
    session.close();
  });

  // Contract: the session's create is watched beside the attempt: a
  // session the platform failed ends the open at once with the
  // platform's reason, without waiting for the connection.
  it("ends at once when the platform fails the session", async () => {
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      holdCreate: true,
      answer: failedByPlatform,
    });
    h.worker.next.push({ silent: true });
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const opening = refusal(
      h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    h.release?.();
    await vi.advanceTimersByTimeAsync(0);
    const error = await opening;
    expect(error).toBeInstanceOf(ComputerSessionEndedError);
    expect(error).toMatchObject({ phase: "failed", reason: "WAKE_TIMEOUT" });
  });

  // Contract: a create the platform refuses while the connection is being
  // established ends the open at once with that refusal.
  it("ends at once when the create is refused", async () => {
    const refused = new ApiError({
      status: 409,
      message: "",
      code: "OUT_OF_USAGE",
    });
    const h = await harness({
      known: { epoch: 12, sequence: 3 },
      refuseCreate: refused,
    });
    h.worker.next.push({ silent: true });
    await h.connector.ready();
    expect(
      await refusal(h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL })),
    ).toBe(refused);
  });

  // Contract: a stream whose open the endpoint does not answer within the
  // attempt's 30 s is given up on: the session is cancelled, read once, and
  // the output fails with a TimeoutError when it is not final; the
  // Worker's stream is finished.
  it("fails a stream the endpoint does not answer within 30 s", async () => {
    const cancels: string[][] = [];
    const h = await harness({ cancels, reads: [(s) => s] });
    h.worker.answerOpen = undefined;
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    const reading = refusal(first(session.output, 1));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await reading).toMatchObject({
      name: "TimeoutError",
      message: "the endpoint did not answer the session's open within 30000 ms",
    });
    expect(h.worker.requests.some((r) => r.type === "finish")).toBe(true);
    expect(h.reads).toHaveLength(1);
    expect(cancels).toEqual([[COMPUTER, SESSION]]);
  });

  // Contract: a stream given up on whose session the platform failed fails
  // with the platform's reason.
  it("fails an unanswered stream with the platform's reason", async () => {
    const h = await harness({ reads: [failedByPlatform] });
    h.worker.answerOpen = undefined;
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    const reading = refusal(first(session.output, 1));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await reading).toBeInstanceOf(ComputerSessionEndedError);
  });

  // Contract: an answered open stops the attempt's timer: the stream is
  // not failed after 30 s.
  it("keeps a stream whose open the endpoint answered", async () => {
    const h = await harness();
    await h.connector.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    const [opened] = await first(session.output, 1);
    expect(opened).toMatchObject({ type: "opened" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.worker.requests.some((r) => r.type === "finish")).toBe(false);
    session.close();
  });
});

describe("a stream sent to an Activation the create moved past", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const EXEC = { mode: "exec", command: ["true"] } as const;

  /**
   * A harness whose creates wait for `h.release`, and whose Computer
   * connection to Activation 12 is held from a first session that opened
   * and closed. `answer` states each later create's answer.
   */
  async function heldConnection(
    answer: (session: ServedSession) => ServedSession,
    options: { cancels?: string[][] } = {},
  ): Promise<Harness> {
    let next = (session: ServedSession): ServedSession => session;
    const h = await harness({
      holdCreate: true,
      answer: (session) => next(session),
      ...options,
    });
    const opening = h.connector.open(COMPUTER, EXEC);
    await vi.waitFor(() => {
      expect(h.release).toBeDefined();
    });
    h.release?.();
    const session = await opening;
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    session.close();
    h.release = undefined;
    next = answer;
    h.worker.answerOpen = undefined;
    return h;
  }

  /** The create's answer for the Computer's next Activation, 13, elsewhere. */
  const nextActivation = (session: ServedSession): ServedSession =>
    served(session.spec, 13, 4);

  /** The handles of the streams whose open names `requestId`, in order. */
  const handlesOf = (h: Harness, requestId: string): number[] =>
    [...h.worker.sent]
      .filter(([, frames]) =>
        frames.some((f) => {
          const open = f as { type: string; requestID?: string };
          return open.type === "open" && open.requestID === requestId;
        }),
      )
      .map(([stream]) => stream);

  /** The streams whose open names `requestId`, as the connections they went to. */
  const streamsOf = (h: Harness, requestId: string): number[] =>
    handlesOf(h, requestId).map(
      (stream) => h.worker.streamsOn.get(stream) ?? 0,
    );

  const connections = (h: Harness): { epoch: string; computer: string }[] =>
    h.worker.requests
      .filter((r) => r.type === "open-computer")
      .map((r) => r as unknown as { epoch: string; computer: string });

  /** Waits until a stream whose open names `requestId` has reached `count` connections. */
  async function sentTo(
    h: Harness,
    requestId: string,
    count: number,
  ): Promise<void> {
    await vi.waitFor(() => {
      expect(streamsOf(h, requestId)).toHaveLength(count);
    });
  }

  // Contract: an exec stream sent on the held connection that ends before
  // its first frame waits for the create's answer; an answer naming a later
  // Activation is connected to, the same open is sent there once, and the
  // command's exit and save arrive from there. Each endpoint received the
  // stream once, and the connection to the earlier Activation is closed.
  it("sends an exec stream again to the later Activation the create answers", async () => {
    const h = await heldConnection(nextActivation);
    const running = runCommand(
      h.connector,
      COMPUTER,
      EXEC,
      () => Promise.reject(new Error("the session was read")),
      undefined,
    );
    await vi.waitFor(() => {
      expect(h.release).toBeDefined();
    });
    const requestId = h.creates.at(-1)?.idempotencyKey ?? "";
    await sentTo(h, requestId, 1);
    h.worker.endStream(true);
    h.worker.next.push({ epoch: 13 });
    h.worker.answerOpen = { type: "opened", session: "s-1" };
    h.release?.();
    await sentTo(h, requestId, 2);
    h.worker.deliver({ type: "exit", code: 0 });
    h.worker.deliver({ type: "saved", outcome: "published", revision: 7 });
    expect(await running).toMatchObject({
      exitCode: 0,
      save: "published",
      version: 7,
    });
    const [held, later] = streamsOf(h, requestId);
    expect(held).not.toBe(later);
    expect(connections(h).map((c) => c.epoch)).toEqual(["12", "13"]);
    expect(connections(h)[1]).toMatchObject({
      epoch: "13",
      minEpoch: "13",
      sequence: "4",
    });
    expect(
      h.worker.requests.filter((r) => r.type === "close-computer"),
    ).toMatchObject([{ computer: held }]);
    for (const stream of [...h.worker.sent.keys()].slice(-2)) {
      expect(h.worker.sent.get(stream)).toEqual([
        expect.objectContaining({ type: "open", requestID: requestId }),
      ]);
    }
    h.connector.close();
  });

  // Contract: a terminal stream is sent again the same way, followed by
  // the input written to it before it ended, which reaches the later
  // Activation in order.
  it("sends a terminal stream again with the input written to it", async () => {
    const h = await heldConnection(nextActivation);
    h.worker.echo = false;
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    session.write(enc.encode("hi"));
    h.worker.endStream(true);
    h.worker.next.push({ epoch: 13 });
    h.worker.answerOpen = { type: "opened", session: "s-1" };
    h.worker.echo = true;
    h.release?.();
    expect(await first(session.output, 2)).toEqual([
      { type: "opened", session: "s-1" },
      { type: "stdout", data: enc.encode("hi") },
    ]);
    const streams = streamsOf(h, session.requestId);
    expect(streams).toHaveLength(2);
    expect(new Set(streams).size).toBe(2);
    const sent = [...h.worker.sent.values()].slice(-2);
    for (const frames of sent) {
      expect(frames.map((f) => (f as { type: string }).type)).toEqual([
        "open",
        "stdin",
      ]);
    }
    session.close();
    h.connector.close();
  });

  // Contract: an answer that names the Activation the stream was sent to
  // sends nothing again: the stream that ended before its first frame ends
  // its output broken.
  it("ends broken when the create answers the same Activation", async () => {
    const h = await heldConnection((session) => session);
    const session = await h.connector.open(COMPUTER, EXEC);
    h.worker.endStream(true);
    h.release?.();
    expect(await first(session.output, 2)).toEqual([{ type: "broken" }]);
    expect(streamsOf(h, session.requestId)).toHaveLength(1);
    expect(connections(h)).toHaveLength(1);
    h.connector.close();
  });

  // Contract: a stream the endpoint answered is never sent again, even when
  // the create then answers a later Activation: the session is reattached
  // instead, and one closed while it is reattached ends broken.
  it("never sends again a stream that ended after its first frame", async () => {
    const h = await heldConnection(nextActivation);
    h.worker.answerOpen = { type: "opened", session: "s-1" };
    const session = await h.connector.open(COMPUTER, EXEC);
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    h.worker.endStream(true);
    h.release?.();
    session.close();
    expect(await first(session.output, 2)).toEqual([{ type: "broken" }]);
    expect(streamsOf(h, session.requestId)).toHaveLength(1);
    expect(connections(h)).toHaveLength(1);
    h.connector.close();
  });

  // Contract: a stream not yet answered when the create answers a later
  // Activation is left at once, without waiting for it to end, and sent
  // there.
  it("leaves an unanswered stream at once for the later Activation", async () => {
    const h = await heldConnection(nextActivation);
    const session = await h.connector.open(COMPUTER, EXEC);
    h.worker.next.push({ epoch: 13 });
    h.worker.answerOpen = { type: "opened", session: "s-1" };
    h.release?.();
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(new Set(streamsOf(h, session.requestId)).size).toBe(2);
    const [left] = handlesOf(h, session.requestId);
    expect(
      h.worker.requests.filter(
        (r) => r.type === "finish" && (r as { stream: number }).stream === left,
      ),
    ).toHaveLength(1);
    session.close();
    h.connector.close();
  });

  // Contract: cancelling while the open waits for the create's answer
  // rejects with the signal's reason and sends nothing again once the
  // answer arrives; no timer is left.
  it("stops on cancellation while it waits for the create's answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = await heldConnection(nextActivation);
    const controller = new AbortController();
    const reason = new Error("stop");
    const running = refusal(
      runCommand(
        h.connector,
        COMPUTER,
        EXEC,
        () => Promise.reject(new Error("the session was read")),
        controller.signal,
      ),
    );
    await vi.waitFor(() => {
      expect(h.release).toBeDefined();
    });
    const requestId = h.creates.at(-1)?.idempotencyKey ?? "";
    await sentTo(h, requestId, 1);
    h.worker.endStream(true);
    controller.abort(reason);
    expect(await running).toBe(reason);
    h.worker.next.push({ epoch: 13 });
    h.release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(streamsOf(h, requestId)).toHaveLength(1);
    expect(connections(h)).toHaveLength(1);
    h.connector.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Contract: cancelling while the later Activation's connection is being
  // made rejects with the signal's reason, closes that connection, sends
  // nothing there, and cancels the session, whose stream no endpoint
  // holds; no timer is left.
  it("stops on cancellation while it connects to the later Activation", async () => {
    const cancels: string[][] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = await heldConnection(nextActivation, { cancels });
    const controller = new AbortController();
    const reason = new Error("stop");
    const running = refusal(
      runCommand(
        h.connector,
        COMPUTER,
        EXEC,
        () => Promise.reject(new Error("the session was read")),
        controller.signal,
      ),
    );
    await vi.waitFor(() => {
      expect(h.release).toBeDefined();
    });
    const requestId = h.creates.at(-1)?.idempotencyKey ?? "";
    await sentTo(h, requestId, 1);
    h.worker.endStream(true);
    h.worker.next.push({ silent: true });
    h.release?.();
    await vi.waitFor(() => {
      expect(connections(h)).toHaveLength(2);
    });
    controller.abort(reason);
    expect(await running).toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    const later = h.worker.requests.filter((r) => r.type === "open-computer");
    expect(later).toHaveLength(2);
    const closed = h.worker.requests
      .filter((r) => r.type === "close-computer")
      .map((r) => (r as { computer: number }).computer);
    expect(closed).toHaveLength(1);
    expect(streamsOf(h, requestId)).toHaveLength(1);
    expect(streamsOf(h, requestId)).not.toContain(closed[0]);
    expect(cancels).toContainEqual([COMPUTER, SESSION]);
    h.connector.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Contract: on a healthy held connection the next session sends what it
  // always sent, in the same order: one stream on that connection and its
  // open, with no connection made, no read, and nothing sent again.
  it("sends one stream on a healthy held connection", async () => {
    const h = await heldConnection((session) => session);
    h.worker.answerOpen = { type: "opened", session: "s-1" };
    const before = h.worker.requests.length;
    const session = await h.connector.open(COMPUTER, EXEC);
    h.release?.();
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    await Promise.resolve();
    expect(h.worker.requests.slice(before).map((r) => r.type)).toEqual([
      "open-stream",
      "write",
    ]);
    expect(streamsOf(h, session.requestId)).toHaveLength(1);
    expect(h.reads).toEqual([]);
    session.close();
    expect(h.worker.requests.slice(before).map((r) => r.type)).toEqual([
      "open-stream",
      "write",
      "write",
      "finish",
    ]);
    h.connector.close();
  });

  // Contract: a held connection that closed before the stream could be
  // opened on it carried nothing of the session, so the open connects once
  // more and sends the stream there.
  it("connects once more when the connection closed before the stream opened", async () => {
    const h = await heldConnection((session) => session);
    h.worker.answerOpen = { type: "opened", session: "s-1" };
    h.worker.closeOnStream = true;
    const opening = h.connector.open(COMPUTER, EXEC);
    await vi.waitFor(() => {
      expect(h.release).toBeDefined();
    });
    h.release?.();
    const session = await opening;
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(connections(h).map((c) => c.epoch)).toEqual(["12", "12"]);
    expect(streamsOf(h, session.requestId)).toHaveLength(1);
    session.close();
    h.connector.close();
  });
});

/** Reads `output` until it holds `n` bytes, or ends. */
async function bytesOf(
  output: ReadableStream<Uint8Array>,
  n: number,
): Promise<Uint8Array> {
  const reader = output.getReader();
  const chunks: number[] = [];
  while (chunks.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(...value);
  }
  reader.releaseLock();
  return Uint8Array.from(chunks);
}

/** The platform's refusal while the machine that runs a Computer does not answer. */
const machineAway = (): ApiError =>
  new ApiError({
    status: 409,
    code: "COMPUTER_UNREACHABLE",
    message: "away",
    retryAfterMs: 60_000,
  });

describe("System Console", () => {
  // Contract: openSystemConsole creates a system-console session, with
  // quietBoot only when asked for, rides a connection of its own to the
  // console endpoint, opens its stream with raw-after-opened alone and no
  // terminal, and resolves once opened carries the replay length.
  it("opens on the console endpoint with its own create and open", async () => {
    const { connector, worker, creates } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1", replayBytes: 3 };
    const console = await connector.openSystemConsole(COMPUTER, {
      quietBoot: true,
    });
    expect(console.id).toBe("s-1");
    expect(console.replayBytes).toBe(3);
    expect(creates[0]).toEqual({
      operation: "shell",
      attachment: "endpoint",
      endpoint: { mode: "system-console", quietBoot: true },
      idempotencyKey: expect.any(String) as string,
      client: "sdk",
    });
    expect(
      worker.requests.filter((r) => r.type === "open-computer"),
    ).toMatchObject([{ target: "console", computer: COMPUTER }]);
    const [stream] = [...worker.sent.keys()];
    expect(worker.sent.get(stream ?? 0)).toEqual([
      {
        type: "open",
        profile: "workload-session/json-v2",
        requestID: creates[0]?.idempotencyKey,
        mode: "system-console",
        tty: false,
        features: ["raw-after-opened"],
      },
    ]);
    console.close();
    connector.close();
  });

  // Contract: a full start is the default: the create states no quietBoot.
  it("states no quiet start unless asked", async () => {
    const { connector, worker, creates } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1", replayBytes: 0 };
    const console = await connector.openSystemConsole(COMPUTER);
    expect(creates[0]?.endpoint).toEqual({ mode: "system-console" });
    expect(console.replayBytes).toBe(0);
    console.close();
    connector.close();
  });

  // Contract: every byte after opened is raw: bytes that arrive with the
  // opened frame and after it reach output as they are, never read as
  // frames, and a write is sent as is, with no stdin framing.
  it("carries raw bytes both ways after opened", async () => {
    const { connector, worker } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1", replayBytes: 4 };
    worker.afterOpened = Uint8Array.of(0, 0, 0, 9);
    const console = await connector.openSystemConsole(COMPUTER);
    worker.deliverRaw(enc.encode("ok\r\n"));
    expect(await bytesOf(console.output, 8)).toEqual(
      Uint8Array.from([0, 0, 0, 9, ...enc.encode("ok\r\n")]),
    );
    console.write(enc.encode("ls\r"));
    const [rawSent] = [...worker.raw.values()];
    await vi.waitFor(() => {
      expect(rawSent).toEqual([enc.encode("ls\r")]);
    });
    console.close();
    console.write(enc.encode("late"));
    await vi.waitFor(() => {
      expect(worker.requests.at(-1)?.type).toBe("finish");
    });
    expect(rawSent).toHaveLength(1);
    connector.close();
  });

  // Contract: the end of the endpoint's stream closes output; a stream
  // lost with its connection errors it.
  it("closes output at the stream's end and errors it when broken", async () => {
    const h = await harness();
    h.worker.answerOpen = { type: "opened", session: "s-1", replayBytes: 0 };
    const ended = await h.connector.openSystemConsole(COMPUTER);
    h.worker.endStream();
    expect(await ended.output.getReader().read()).toEqual({
      done: true,
      value: undefined,
    });
    const broken = await h.connector.openSystemConsole(COMPUTER);
    h.worker.endStream(true);
    await expect(broken.output.getReader().read()).rejects.toThrow(
      "the System Console connection was lost",
    );
    h.connector.close();
  });

  // Contract: an opened that does not carry the replay length, or carries
  // anything but the session and it, fails the open with a FrameError.
  it("refuses an opened without exactly its session and replay length", async () => {
    for (const answer of [
      { type: "opened", session: "s-1" },
      { type: "opened", session: "s-1", replayBytes: 1, shell: "/bin/sh" },
      { type: "opened", session: "s-1", replayBytes: -1 },
    ]) {
      const { connector, worker } = await harness();
      worker.answerOpen = answer;
      await expect(connector.openSystemConsole(COMPUTER)).rejects.toThrow(
        FrameError,
      );
      connector.close();
    }
  });

  // Contract: an error frame before opened rejects the open naming the
  // endpoint's code, and nothing the endpoint wrote beyond a token.
  it("rejects with the endpoint's refusal", async () => {
    const { connector, worker } = await harness();
    worker.answerOpen = {
      type: "error",
      code: "mode-unavailable",
      message: "secret detail",
    };
    const opening = connector.openSystemConsole(COMPUTER);
    await expect(opening).rejects.toThrow(
      "the System Console did not open: mode-unavailable",
    );
    await expect(opening).rejects.not.toThrow("secret detail");
    connector.close();
  });

  // Contract: a System Console never rides a connection to the session
  // endpoint, nor a terminal one to the console endpoint: each target has
  // its own connection, and the terminal's open-computer is unchanged.
  it("keeps the console's connection apart from the session endpoint's", async () => {
    const { connector, worker } = await harness();
    const shell = await connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    worker.answerOpen = { type: "opened", session: "s-2", replayBytes: 0 };
    const console = await connector.openSystemConsole(COMPUTER);
    worker.answerOpen = { type: "opened", session: "s-3" };
    const again = await connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    const opens = worker.requests.filter((r) => r.type === "open-computer");
    expect(opens.map((r) => r.target)).toEqual(["endpoint", "console"]);
    const streams = [...worker.streamsOn.entries()];
    expect(streams).toHaveLength(3);
    expect(streams[0]?.[1]).toBe(streams[2]?.[1]);
    expect(streams[1]?.[1]).not.toBe(streams[0]?.[1]);
    shell.close();
    again.close();
    console.close();
    connector.close();
  });

  // Contract: open refuses mode system-console before anything is sent.
  it("is refused by open", async () => {
    const { connector, worker, creates } = await harness();
    await expect(
      connector.open(COMPUTER, {
        mode: "system-console",
      } as unknown as SessionOpen),
    ).rejects.toThrow(TypeError);
    expect(creates).toEqual([]);
    expect(worker.requests).toEqual([]);
    connector.close();
  });
});

describe("an endpoint that never answered", () => {
  // Contract: when the host answers that the Computer's endpoint did not
  // take the connection (endpoint-unavailable), a shell, an exec and a
  // System Console each reject with ComputerEndpointUnavailableError.
  it("rejects every open with the typed error", async () => {
    const opens: ((c: ComputerConnector) => Promise<unknown>)[] = [
      (c) => c.open(COMPUTER, { mode: "shell", ...TERMINAL }),
      (c) => c.open(COMPUTER, { mode: "exec", command: ["true"] }),
      (c) => c.openSystemConsole(COMPUTER),
    ];
    for (const open of opens) {
      const { connector, worker } = await harness();
      worker.next.push({ refuse: "endpoint-unavailable", code: 4 });
      const error = await open(connector).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ComputerEndpointUnavailableError);
      expect((error as Error).message).toBe(
        "the Computer's endpoint did not answer",
      );
      connector.close();
    }
  });

  // Contract: no other cause raises it: another refusal of the host, an
  // endpoint whose certificate is refused, and a connection that was made
  // and then lost each end otherwise.
  it("is raised for no other cause", async () => {
    for (const next of [
      { refuse: "node-unavailable", code: 6 },
      { refuse: "stale-epoch", code: 3 },
      { failed: "tls: endpoint identity" },
    ]) {
      const { connector, worker } = await harness();
      worker.next.push(next);
      const error = await connector
        .open(COMPUTER, { mode: "shell", ...TERMINAL })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ComputerEndpointUnavailableError);
      connector.close();
    }
    const { connector, worker } = await harness();
    const session = await connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    const [handle] = [...worker.streamsOn.values()];
    // The session's reattach is refused, so the lost connection ends it.
    worker.answerOpen = { type: "error", code: "ended" };
    worker.endLane(worker.lanes[0] ?? 0);
    expect(handle).toBeDefined();
    const seen = await first(session.output, 3);
    expect(seen.at(-1)).toEqual({ type: "broken" });
    connector.close();
  });
});

describe("desktop", () => {
  // Contract: openDesktop creates a desktop session that states its mode
  // alone, rides the connection that carries the Computer's terminals,
  // opens its stream with raw-after-opened alone and no terminal, and
  // resolves once opened carries the session.
  it("opens on the session endpoint with its own create and open", async () => {
    const { connector, worker, creates } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1" };
    const desktop = await connector.openDesktop(COMPUTER);
    expect(desktop.id).toBe("s-1");
    expect(Object.keys(desktop).sort()).toEqual([
      "close",
      "id",
      "output",
      "write",
    ]);
    expect(creates[0]).toEqual({
      operation: "shell",
      attachment: "endpoint",
      endpoint: { mode: "desktop" },
      idempotencyKey: expect.any(String) as string,
      client: "sdk",
    });
    expect(
      worker.requests.filter((r) => r.type === "open-computer"),
    ).toMatchObject([{ target: "endpoint", computer: COMPUTER }]);
    const [stream] = [...worker.sent.keys()];
    expect(worker.sent.get(stream ?? 0)).toEqual([
      {
        type: "open",
        profile: "workload-session/json-v2",
        requestID: creates[0]?.idempotencyKey,
        mode: "desktop",
        tty: false,
        features: ["raw-after-opened"],
      },
    ]);
    desktop.close();
    connector.close();
  });

  // Contract: a desktop's stream opens only once its session is created,
  // where the client last saw the Computer too. A terminal's, the control,
  // opens there while its create is pending.
  it("opens nothing until its session is created", async () => {
    for (const mode of ["shell", "desktop"] as const) {
      const h = await harness({
        known: { epoch: 12, sequence: 3 },
        holdCreate: true,
      });
      const { connector, worker } = h;
      if (mode === "desktop") {
        worker.answerOpen = { type: "opened", session: "s-1" };
      }
      await connector.ready();
      const opening =
        mode === "desktop"
          ? connector.openDesktop(COMPUTER)
          : connector.open(COMPUTER, { mode, ...TERMINAL });
      const reached = () =>
        worker.requests.some((r) => r.type === "open-computer");
      if (mode === "shell") {
        await vi.waitFor(() => {
          expect(worker.sent.size).toBe(1);
        });
      } else {
        await vi.waitFor(() => {
          expect(h.release).toBeDefined();
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(reached()).toBe(false);
        expect(worker.sent.size).toBe(0);
      }
      h.release?.();
      (await opening).close();
      expect(reached()).toBe(true);
      expect(worker.sent.size).toBe(1);
      connector.close();
    }
  });

  // Contract: a desktop that IDYL refuses rejects with the refusal and
  // never reaches the Computer, where the client last saw the Computer too.
  it("never reaches the Computer when its session is refused", async () => {
    const refused = new ApiError({
      status: 409,
      message: "",
      code: "ERROR_CODE_FULL_VM_REQUIRED",
    });
    const { connector, worker } = await harness({
      known: { epoch: 12, sequence: 3 },
      refuseCreate: refused,
    });
    await connector.ready();
    expect(await refusal(connector.openDesktop(COMPUTER))).toBe(refused);
    expect(worker.requests.some((r) => r.type === "open-computer")).toBe(false);
    expect(worker.sent.size).toBe(0);
    connector.close();
  });

  // Contract: the desktop's greeting, which can arrive with opened, reaches
  // output as it is, and a write is sent as is, with no stdin framing.
  // Nothing written after close is sent.
  it("carries raw bytes both ways after opened", async () => {
    const { connector, worker } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1" };
    const greeting = enc.encode("RFB 003.008\n");
    worker.afterOpened = greeting;
    const desktop = await connector.openDesktop(COMPUTER);
    worker.deliverRaw(Uint8Array.of(1, 1));
    expect(await bytesOf(desktop.output, 14)).toEqual(
      Uint8Array.from([...greeting, 1, 1]),
    );
    desktop.write(greeting);
    const [rawSent] = [...worker.raw.values()];
    await vi.waitFor(() => {
      expect(rawSent).toEqual([greeting]);
    });
    desktop.close();
    desktop.write(enc.encode("late"));
    await vi.waitFor(() => {
      expect(worker.requests.at(-1)?.type).toBe("finish");
    });
    expect(rawSent).toEqual([greeting]);
    connector.close();
  });

  // Contract: a Computer with no desktop rejects the open with a
  // ComputerNoDesktopError, and a desktop that did not start with another
  // Error that names the endpoint's code and never its message.
  it("tells a Computer with no desktop from one that did not start", async () => {
    for (const [code, none] of [
      ["no_desktop", true],
      ["start_failed", false],
    ] as const) {
      const { connector, worker } = await harness();
      worker.answerOpen = { type: "error", code, message: "from the endpoint" };
      const error = await connector
        .openDesktop(COMPUTER)
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof ComputerNoDesktopError).toBe(none);
      expect((error as Error).message).toBe(
        none
          ? "the Computer has no desktop"
          : "the desktop did not open: start_failed",
      );
      connector.close();
    }
  });

  // Contract: a desktop's opened carries its session alone, and any other
  // member fails the open.
  it("refuses an opened that carries more than the session", async () => {
    for (const extra of [
      { replayBytes: 0 },
      { shell: "/bin/sh" },
      { cursor: 0 },
    ]) {
      const { connector, worker } = await harness();
      worker.answerOpen = { type: "opened", session: "s-1", ...extra };
      await expect(connector.openDesktop(COMPUTER)).rejects.toThrow();
      connector.close();
    }
  });

  // Contract: open refuses the mode before anything is sent.
  it("opens only with openDesktop", async () => {
    const { connector, creates } = await harness();
    await expect(
      connector.open(COMPUTER, { mode: "desktop" as "shell" }),
    ).rejects.toThrow(
      new TypeError("a desktop session opens with openDesktop"),
    );
    expect(creates).toEqual([]);
    connector.close();
  });
});

describe("a view of a desktop", () => {
  // Contract: viewDesktop creates a session of a mode of its own, which its
  // stream names too, and otherwise carries what a desktop's does: the
  // desktop's bytes arrive on output as they are.
  it("opens as a desktop does, under its own mode", async () => {
    const { connector, worker, creates } = await harness();
    worker.answerOpen = { type: "opened", session: "s-1" };
    const greeting = enc.encode("RFB 003.008\n");
    worker.afterOpened = greeting;
    const view = await connector.viewDesktop(COMPUTER);
    expect(view.id).toBe("s-1");
    expect(creates).toEqual([
      {
        operation: "shell",
        attachment: "endpoint",
        endpoint: { mode: "desktop-view" },
        idempotencyKey: expect.any(String) as string,
        client: "sdk",
      },
    ]);
    const [stream] = [...worker.sent.keys()];
    expect(worker.sent.get(stream ?? 0)).toEqual([
      {
        type: "open",
        profile: "workload-session/json-v2",
        requestID: creates[0]?.idempotencyKey,
        mode: "desktop-view",
        tty: false,
        features: ["raw-after-opened"],
      },
    ]);
    expect(await bytesOf(view.output, greeting.length)).toEqual(greeting);
    view.close();
    connector.close();
  });

  // Contract: a desktop that does not run rejects the view with a
  // ComputerDesktopNotRunningError. An endpoint that does not have the mode
  // rejects it with another Error that names the endpoint's code and never
  // its message.
  it("tells a desktop that does not run from another refusal", async () => {
    for (const [code, message] of [
      ["desktop_not_running", "the Computer's desktop does not run"],
      ["unsupported", "the desktop did not open: unsupported"],
    ] as const) {
      const { connector, worker } = await harness();
      worker.answerOpen = { type: "error", code, message: "from the endpoint" };
      const error = await connector
        .viewDesktop(COMPUTER)
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof ComputerDesktopNotRunningError).toBe(
        code === "desktop_not_running",
      );
      expect((error as Error).message).toBe(message);
      connector.close();
    }
  });

  // Contract: a view of a Computer that is not awake rejects with IDYL's
  // refusal and never reaches the Computer.
  it("never reaches a Computer that is not awake", async () => {
    const refused = new ComputerNotAwakeError({
      status: 409,
      message: "",
      code: "COMPUTER_NOT_AWAKE",
    });
    const { connector, worker } = await harness({
      known: { epoch: 12, sequence: 3 },
      refuseCreate: refused,
    });
    await connector.ready();
    expect(await refusal(connector.viewDesktop(COMPUTER))).toBe(refused);
    expect(worker.requests.some((r) => r.type === "open-computer")).toBe(false);
    expect(worker.sent.size).toBe(0);
    connector.close();
  });

  // Contract: open refuses the mode before anything is sent.
  it("opens only with viewDesktop", async () => {
    const { connector, creates } = await harness();
    await expect(
      connector.open(COMPUTER, { mode: "desktop-view" as "shell" }),
    ).rejects.toThrow(
      new TypeError("a desktop-view session opens with viewDesktop"),
    );
    expect(creates).toEqual([]);
    connector.close();
  });
});

describe("an open that waits until the machine is ready", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const NOT_READY = {
    type: "error",
    code: "machine_not_ready",
    message: "the machine's services had not finished starting",
  } as const;
  const EXEC = {
    mode: "exec",
    command: ["systemctl", "status"],
    waitUntilReady: true,
  } as const;

  /**
   * A harness whose creates each answer a session of their own, numbered
   * from 1, and whose cancels are recorded.
   */
  async function waiting(
    options: Parameters<typeof harness>[0] = {},
  ): Promise<Harness & { readonly cancels: string[][] }> {
    const cancels: string[][] = [];
    let created = 0;
    const h = await harness({
      cancels,
      answer: (session) => ({
        ...session,
        id: `01954e20-7540-7ec4-93ec-14f783e6ac${String(++created).padStart(2, "0")}` as ServedSession["id"],
      }),
      ...options,
    });
    await h.connector.ready();
    return { ...h, cancels };
  }

  /** The session ID the nth create answered, counted from 1. */
  function sessionId(n: number): string {
    return `01954e20-7540-7ec4-93ec-14f783e6ac${String(n).padStart(2, "0")}`;
  }

  /** The open frames the endpoint was sent, in order. */
  function opens(
    worker: FakeWorker,
  ): { requestID: string; features?: string[] }[] {
    return [...worker.sent.values()]
      .flat()
      .filter((f) => (f as { type: string }).type === "open") as {
      requestID: string;
      features?: string[];
    }[];
  }

  // Contract: an exec or a shell that waits asks for wait-until-ready
  // after the features its mode takes; any other mode is refused before
  // anything is sent, as is a value that is not a boolean.
  it("asks for the feature on an exec and a shell, and on no other mode", async () => {
    const h = await waiting();
    await h.connector.open(COMPUTER, EXEC);
    await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
      waitUntilReady: true,
    });
    expect(opens(h.worker).map((o) => o.features)).toEqual([
      ["reattach", "save-result", "wait-until-ready"],
      ["reattach", "wait-until-ready"],
    ]);
    const sent = h.worker.requests.length;
    await expect(
      h.connector.open(COMPUTER, {
        mode: "files",
        waitUntilReady: true,
      } as unknown as SessionOpen),
    ).rejects.toThrow(
      new TypeError("only an exec or a shell takes waitUntilReady"),
    );
    await expect(
      h.connector.open(COMPUTER, {
        mode: "exec",
        command: ["true"],
        waitUntilReady: "yes",
      } as unknown as SessionOpen),
    ).rejects.toThrow(new TypeError("waitUntilReady must be a boolean"));
    expect(
      h.worker.requests.slice(sent).filter((r) => r.type === "write"),
    ).toEqual([]);
    expect(h.creates).toHaveLength(2);
    h.connector.close();
  });

  // Contract: an open without the option sends exactly the bytes it sent
  // before the option existed.
  it("leaves an open without the option byte for byte as it was", async () => {
    const h = await waiting();
    await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["echo", "READY"],
    });
    await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
      waitUntilReady: false,
    });
    const writes = h.worker.requests.filter((r) => r.type === "write") as {
      bytes: Uint8Array;
    }[];
    const texts = writes.map((w) =>
      new TextDecoder().decode(w.bytes.subarray(4)),
    );
    const [exec, shell] = opens(h.worker);
    expect(texts).toEqual([
      `{"type":"open","profile":"workload-session/json-v2","requestID":"${String(exec?.requestID)}","mode":"exec","command":["echo","READY"],"tty":false,"features":["reattach","save-result"]}`,
      `{"type":"open","profile":"workload-session/json-v2","requestID":"${String(shell?.requestID)}","mode":"shell","tty":true,"size":{"cols":80,"rows":24},"term":"xterm","features":["reattach"]}`,
    ]);
    h.connector.close();
  });

  // Contract: a machine that is ready at once takes one session, which is
  // kept, and the stream's output still begins with its opened.
  it("takes one session when the machine is ready at once", async () => {
    const h = await waiting();
    const session = await h.connector.open(COMPUTER, EXEC);
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(h.creates).toHaveLength(1);
    expect(h.cancels).toEqual([]);
    session.close();
    h.connector.close();
  });

  // Contract: each machine_not_ready is followed at once by a whole new
  // session, with a new create and a new request ID; each refused session
  // is cancelled, and the stream returned is the attempt that opened.
  it("opens again until the machine is ready", async () => {
    const h = await waiting();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    h.worker.answers.push(
      { frame: NOT_READY, afterMs: 20_000 },
      { frame: NOT_READY, afterMs: 20_000 },
      { frame: { type: "opened", session: "s-3" }, afterMs: 5_000 },
    );
    const opening = h.connector.open(COMPUTER, EXEC);
    await vi.advanceTimersByTimeAsync(45_000);
    const session = await opening;
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-3" },
    ]);
    const sent = opens(h.worker);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((o) => o.requestID)).size).toBe(3);
    expect(h.creates.map((c) => c.idempotencyKey)).toEqual(
      sent.map((o) => o.requestID),
    );
    for (const open of sent) {
      expect(open.features).toEqual([
        "reattach",
        "save-result",
        "wait-until-ready",
      ]);
    }
    await vi.waitFor(() => {
      expect(h.cancels).toEqual([
        [COMPUTER, sessionId(1)],
        [COMPUTER, sessionId(2)],
      ]);
    });
    session.close();
    h.connector.close();
  });

  // Contract: an open whose machine is never ready stops once 120 s have
  // passed since the first attempt began: with the agent holding each for
  // 20 s, the sixth attempt is the last. Every session is cancelled, and the
  // stream returned carries the last machine_not_ready; an exec run on it
  // fails with that code.
  it("stops 120 s after the first attempt began", async () => {
    const h = await waiting();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    for (let i = 0; i < 10; i++) {
      h.worker.answers.push({ frame: NOT_READY, afterMs: 20_000 });
    }
    const opening = h.connector.open(COMPUTER, EXEC);
    await vi.advanceTimersByTimeAsync(200_000);
    const session = await opening;
    expect(await first(session.output, 1)).toEqual([NOT_READY]);
    expect(h.creates).toHaveLength(6);
    await vi.waitFor(() => {
      expect(h.cancels).toEqual(
        [1, 2, 3, 4, 5, 6].map((n) => [COMPUTER, sessionId(n)]),
      );
    });
    session.close();
    h.connector.close();
  });

  // Contract: a create is sent once more only while somebody waits for its
  // session: not once the caller of the open has left, nor once the
  // connector is closed.
  it("no longer wants the session of an open that was given up", async () => {
    const h = await harness({ holdCreate: true });
    const controller = new AbortController();
    const left = h.connector.open(COMPUTER, EXEC, {
      signal: controller.signal,
    });
    left.catch(() => undefined);
    const waiting = h.connector.open(OTHER, EXEC);
    waiting.catch(() => undefined);
    await vi.waitFor(() => {
      expect(h.wanted).toHaveLength(2);
    });
    expect(h.wanted.map((wanted) => wanted())).toEqual([true, true]);
    controller.abort(new Error("caller stopped"));
    expect(h.wanted.map((wanted) => wanted())).toEqual([false, true]);
    h.connector.close();
    expect(h.wanted.map((wanted) => wanted())).toEqual([false, false]);
  });

  // Contract: the caller's signal bounds the whole wait. Aborted between
  // attempts, it ends the open with its reason and no further session is
  // created; the refused session is cancelled.
  it("stops when the caller's signal aborts between attempts", async () => {
    const controller = new AbortController();
    const reason = new Error("the caller left");
    const h = await waiting();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    h.worker.answers.push(
      { frame: NOT_READY, afterMs: 20_000 },
      { frame: { type: "opened", session: "s-2" }, afterMs: 1_000 },
    );
    const opening = refusal(
      h.connector.open(COMPUTER, EXEC, { signal: controller.signal }),
    );
    await vi.advanceTimersByTimeAsync(19_999);
    expect(h.creates).toHaveLength(1);
    // The refusal arrives, and the signal aborts before the next attempt
    // would begin.
    vi.advanceTimersByTime(1);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await opening).toBe(reason);
    expect(h.creates).toHaveLength(1);
    expect(h.cancels).toEqual([[COMPUTER, sessionId(1)]]);
    h.connector.close();
  });

  // Contract: a signal that has already aborted sends nothing.
  it("sends nothing when the signal has already aborted", async () => {
    const h = await waiting();
    const reason = new Error("gone");
    const sent = h.worker.requests.length;
    expect(
      await refusal(
        h.connector.open(COMPUTER, EXEC, { signal: AbortSignal.abort(reason) }),
      ),
    ).toBe(reason);
    expect(h.creates).toEqual([]);
    expect(
      h.worker.requests.slice(sent).filter((r) => r.type === "write"),
    ).toEqual([]);
    h.connector.close();
  });

  // Contract: an agent older than the option answers unsupported. The open
  // rejects with ComputerWaitUntilReadyUnsupportedError, the session is
  // cancelled, and the open is never sent again, with or without the wait.
  // An unsupported answer to an open that does not wait stays the frame it
  // is.
  it("is not sent again to an agent older than the option", async () => {
    const h = await waiting();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const unsupported = {
      type: "error",
      code: "unsupported",
      message: 'feature "wait-until-ready" is not one this profile has',
    };
    h.worker.answers.push({ frame: unsupported, afterMs: 5_000 });
    const opening = refusal(h.connector.open(COMPUTER, EXEC));
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await opening;
    expect(error).toBeInstanceOf(ComputerWaitUntilReadyUnsupportedError);
    expect(String(error)).not.toContain("profile");
    expect(opens(h.worker)).toHaveLength(1);
    expect(opens(h.worker)[0]?.features).toEqual([
      "reattach",
      "save-result",
      "wait-until-ready",
    ]);
    expect(h.cancels).toEqual([[COMPUTER, sessionId(1)]]);
    vi.useRealTimers();

    h.worker.answerOpen = unsupported;
    const plain = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    expect(await first(plain.output, 1)).toEqual([unsupported]);
    h.connector.close();
  });

  // Contract: a session create refused on a later attempt ends the open
  // with that refusal at once, as it ends an open that does not wait; it is
  // not asked again, and only the earlier session, which the endpoint
  // refused, is cancelled.
  it("ends with a session create refused on a later attempt", async () => {
    const refused = new ApiError({
      status: 429,
      message: "",
      code: "ERROR_CODE_SESSION_BUDGET_EXCEEDED",
    });
    const h = await waiting({ refuseCreateAt: { n: 2, error: refused } });
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    h.worker.answers.push({ frame: NOT_READY, afterMs: 20_000 });
    // The refusal rejects the open, or, once the stream was sent to the
    // place the first attempt learned, fails the stream's output.
    const opening = h.connector.open(COMPUTER, EXEC).then(
      (session) => refusal(first(session.output, 1)),
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await opening).toBe(refused);
    expect(h.creates).toHaveLength(2);
    expect(h.cancels).toEqual([[COMPUTER, sessionId(1)]]);
    h.connector.close();
  });

  // Contract: an agent that answers machine_not_ready without holding the
  // session for a second is not asked again: the open resolves with that
  // answer after one session.
  it("does not open again when the agent did not hold the session", async () => {
    const h = await waiting();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    h.worker.answers.push(
      { frame: NOT_READY, afterMs: 999 },
      { frame: { type: "opened", session: "s-2" } },
    );
    const opening = h.connector.open(COMPUTER, EXEC);
    await vi.advanceTimersByTimeAsync(5_000);
    const session = await opening;
    expect(await first(session.output, 1)).toEqual([NOT_READY]);
    expect(h.creates).toHaveLength(1);
    session.close();
    h.connector.close();
  });

  // Contract: an open that waits sets no 30 s limit on the endpoint's
  // answer: an agent that answers after 45 s still opens the session.
  /**
   * A Computer handle whose sessions open on the harness's connector, read
   * before time is faked.
   */
  async function handleOn(h: Harness): Promise<Computer> {
    const network = new FakeNetwork((request) =>
      request.url.pathname.endsWith("/api-dev")
        ? json({ computer: computerRecord() })
        : undefined,
    );
    const computer = await network.client().computers.get("api-dev");
    handleStateOf(computer).state.connections.adopt(h.connector);
    return computer;
  }

  // Contract: computer.exec() with waitUntilReady asks the open to wait. A
  // wait that runs out rejects with a CommandSessionError whose code is
  // machine_not_ready, after the sessions the bound allows, every one
  // cancelled; an older agent rejects with
  // ComputerWaitUntilReadyUnsupportedError after one session.
  it("surfaces through computer.exec()", async () => {
    const h = await waiting();
    const computer = await handleOn(h);
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    for (let i = 0; i < 10; i++) {
      h.worker.answers.push({ frame: NOT_READY, afterMs: 20_000 });
    }
    const running = refusal(
      computer.exec(["systemctl", "status"], { waitUntilReady: true }),
    );
    await vi.advanceTimersByTimeAsync(200_000);
    const ranOut = await running;
    expect(ranOut).toBeInstanceOf(CommandSessionError);
    expect((ranOut as CommandSessionError).code).toBe("machine_not_ready");
    expect(h.creates).toHaveLength(6);
    expect(opens(h.worker)[0]?.features).toEqual([
      "reattach",
      "wait-until-ready",
    ]);
    await vi.waitFor(() => {
      expect(h.cancels).toHaveLength(6);
    });

    h.worker.answers.length = 0;
    h.worker.answers.push({
      frame: {
        type: "error",
        code: "unsupported",
        message: 'feature "wait-until-ready" is not one this profile has',
      },
      afterMs: 5_000,
    });
    const older = refusal(
      computer.exec(["systemctl", "status"], { waitUntilReady: true }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await older).toBeInstanceOf(ComputerWaitUntilReadyUnsupportedError);
    expect(h.creates).toHaveLength(7);
    h.connector.close();
  });

  // Contract: the signal of computer.exec() bounds the whole wait: once it
  // aborts, the call rejects with its reason and no further session is
  // created.
  it("ends the wait of computer.exec() when its signal aborts", async () => {
    const h = await waiting();
    const computer = await handleOn(h);
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    for (let i = 0; i < 10; i++) {
      h.worker.answers.push({ frame: NOT_READY, afterMs: 20_000 });
    }
    const controller = new AbortController();
    const reason = new Error("the caller left");
    const running = refusal(
      computer.exec(["true"], {
        waitUntilReady: true,
        signal: controller.signal,
      }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.creates).toHaveLength(2);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await running).toBe(reason);
    expect(h.creates).toHaveLength(2);
    expect(h.cancels).toContainEqual([COMPUTER, sessionId(1)]);
    h.connector.close();
  });

  // Contract: computer.terminal() with waitUntilReady asks the open to
  // wait. A wait that runs out resolves with a terminal whose output
  // carries machine_not_ready; an older agent rejects with
  // ComputerWaitUntilReadyUnsupportedError.
  it("surfaces through computer.terminal()", async () => {
    const h = await waiting();
    const computer = await handleOn(h);
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    for (let i = 0; i < 10; i++) {
      h.worker.answers.push({ frame: NOT_READY, afterMs: 20_000 });
    }
    const opening = computer.terminal({ waitUntilReady: true });
    await vi.advanceTimersByTimeAsync(200_000);
    const terminal = await opening;
    expect(await first(terminal.output, 1)).toEqual([NOT_READY]);
    expect(h.creates).toHaveLength(6);
    expect(opens(h.worker)[0]?.features).toEqual([
      "reattach",
      "wait-until-ready",
    ]);
    terminal.close();

    h.worker.answers.length = 0;
    h.worker.answers.push({
      frame: {
        type: "error",
        code: "unsupported",
        message: 'feature "wait-until-ready" is not one this profile has',
      },
      afterMs: 5_000,
    });
    const older = refusal(computer.terminal({ waitUntilReady: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await older).toBeInstanceOf(ComputerWaitUntilReadyUnsupportedError);
    h.connector.close();
  });

  it("waits past 30 s for the endpoint's answer", async () => {
    const h = await waiting();
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    h.worker.answers.push({
      frame: { type: "opened", session: "s-1" },
      afterMs: 45_000,
    });
    const opening = h.connector.open(COMPUTER, EXEC);
    await vi.advanceTimersByTimeAsync(45_000);
    const session = await opening;
    expect(await first(session.output, 1)).toEqual([
      { type: "opened", session: "s-1" },
    ]);
    expect(h.worker.requests.some((r) => r.type === "finish")).toBe(false);
    expect(h.cancels).toEqual([]);
    session.close();
    h.connector.close();
  });
});

describe("a session whose stream is lost", () => {
  /** The session ID every create of the harness answers. */
  const SESSION = "01954e20-7540-7ec4-93ec-14f783e6ab20";
  const OPENED = { type: "opened", session: "s-1" } as const;
  /** The endpoint's answer to a reattach: an `opened` naming the session. */
  const ATTACHED = { type: "opened", session: SESSION } as const;

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The frames sent on the last stream opened, as JSON. */
  function lastStream(h: Harness): unknown[] {
    return [...h.worker.sent.values()].at(-1) ?? [];
  }

  /** The open of a stream that reattaches the session from `cursor`. */
  function reattachOpen(
    h: Harness,
    cursor: number,
    features: readonly string[],
  ): unknown {
    return {
      type: "open",
      profile: "workload-session/json-v2",
      requestID: h.creates.at(-1)?.idempotencyKey,
      mode: "reattach",
      tty: false,
      session: SESSION,
      cursor,
      features,
    };
  }

  // Contract: a terminal whose dock ends is reattached on a new dock. The
  // reattach's create names the same session in mode `reattach`, so no
  // session is created and nothing runs twice; its stream opens from the
  // output already delivered; and input written meanwhile is sent once the
  // session is reattached, its output following in order with no break.
  it("carries a terminal on after its dock ends", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    session.write(enc.encode("ab"));
    expect(await first(session.output, 2)).toEqual([
      OPENED,
      { type: "stdout", data: enc.encode("ab") },
    ]);
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    session.write(enc.encode("cd"));
    expect(await first(session.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("cd") },
    ]);
    expect(h.creates.map((c) => c.endpoint)).toEqual([
      { mode: "shell" },
      { mode: "reattach", session: SESSION },
    ]);
    expect(lastStream(h)).toEqual([
      reattachOpen(h, 2, ["reattach"]),
      { type: "stdin", data: encodeBase64(enc.encode("cd")) },
    ]);
    session.close();
    h.connector.close();
  });

  // Contract: a draining lane costs the reattach one immediate redial.
  // The same grant serves the same session from its output cursor, and
  // input queued during the redial reaches that session once.
  it("reattaches on another lane when the first lane drains", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    try {
      session.write(enc.encode("ab"));
      expect(await first(session.output, 2)).toEqual([
        OPENED,
        { type: "stdout", data: enc.encode("ab") },
      ]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const [lane] = h.worker.lanes;
      h.worker.draining.add(lane ?? 0);
      h.worker.answers.push({ frame: { ...ATTACHED, cursor: 2 } });
      h.worker.endComputer();
      session.write(enc.encode("cd"));
      await vi.advanceTimersByTimeAsync(0);

      const { requests, lanes } = h.worker;
      expect(requests.filter((r) => r.type === "dock")).toHaveLength(1);
      expect(lanes).toHaveLength(2);
      expect(requests.filter((r) => r.type === "open-computer")).toMatchObject([
        { computer: COMPUTER, lane },
        { computer: COMPUTER, lane },
        { computer: COMPUTER, lane: lanes[1] },
      ]);
      expect(requests.filter((r) => r.type === "open-stream")).toHaveLength(2);
      expect(h.creates.map((c) => c.endpoint)).toEqual([
        { mode: "shell" },
        { mode: "reattach", session: SESSION },
      ]);
      expect(lastStream(h)).toEqual([
        reattachOpen(h, 2, ["reattach"]),
        { type: "stdin", data: encodeBase64(enc.encode("cd")) },
      ]);
      expect(await first(session.output, 1)).toEqual([
        { type: "stdout", data: enc.encode("cd") },
      ]);
    } finally {
      session.close();
      h.connector.close();
    }
  });

  // Contract: a second drain returns control to the session's reattach
  // schedule. Only a later attempt opens a third lane, with the same grant.
  it("waits for the next reattach attempt after two refusals", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    try {
      expect(await first(session.output, 1)).toEqual([OPENED]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      h.worker.drainEvery = true;
      h.worker.answers.push({ frame: ATTACHED });
      h.worker.endComputer();
      await vi.advanceTimersByTimeAsync(0);
      const { requests, lanes } = h.worker;
      expect(lanes).toHaveLength(2);
      expect(requests.filter((r) => r.type === "open-computer")).toHaveLength(
        3,
      );
      expect(requests.filter((r) => r.type === "open-stream")).toHaveLength(1);

      h.worker.drainEvery = false;
      await vi.advanceTimersByTimeAsync(100);
      expect(lanes).toHaveLength(3);
      expect(h.creates).toHaveLength(2);
      expect(lastStream(h)).toEqual([reattachOpen(h, 0, ["reattach"])]);
    } finally {
      session.close();
      h.connector.close();
    }
  });

  // Contract: an exec that was sent no input is reattached, and the end of
  // its input, sent before the loss, is sent again before any other frame;
  // its exit and save result then arrive on the reattached stream.
  it("carries an exec sent no input on and sends its input's end again", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["cat"],
    });
    session.closeInput();
    h.worker.deliver({ type: "stdout", data: encodeBase64(enc.encode("x")) });
    expect(await first(session.output, 2)).toEqual([
      OPENED,
      { type: "stdout", data: enc.encode("x") },
    ]);
    h.worker.answers.push({ frame: { ...ATTACHED, cursor: 1 } });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach" });
      expect(lastStream(h)).toHaveLength(2);
    });
    expect(lastStream(h)).toEqual([
      reattachOpen(h, 1, ["reattach", "save-result"]),
      { type: "close_input" },
    ]);
    h.worker.deliver({ type: "exit", code: 0 });
    h.worker.deliver({ type: "saved", outcome: "published", revision: 3 });
    expect(await first(session.output, 2)).toEqual([
      { type: "exit", code: 0 },
      { type: "saved", outcome: "published", revision: 3 },
    ]);
    expect(h.creates).toHaveLength(2);
    session.close();
    h.connector.close();
  });

  // Contract: an exec that was sent input is not reattached when its stream
  // is lost, since some of that input may not have reached the process: its
  // output ends as broken with `inputLost`, and its process is ended over an
  // attachment made solely to end it, which asks for no feature, sends no
  // input, and sends `end` once the endpoint answers.
  it("ends an exec sent input with its input lost", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["cat"],
    });
    session.write(enc.encode("in"));
    expect(await first(session.output, 2)).toEqual([
      OPENED,
      { type: "stdout", data: enc.encode("in") },
    ]);
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock();
    expect(await first(session.output, 2)).toEqual([
      { type: "broken", inputLost: true },
    ]);
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
      expect(lastStream(h)).toHaveLength(2);
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach" });
    });
    expect(h.creates.map((c) => c.endpoint)).toEqual([
      { mode: "exec" },
      { mode: "reattach", session: SESSION },
    ]);
    expect(lastStream(h)).toEqual([
      {
        type: "open",
        profile: "workload-session/json-v2",
        requestID: h.creates.at(-1)?.idempotencyKey,
        mode: "reattach",
        tty: false,
        session: SESSION,
        cursor: 0,
      },
      { type: "end" },
    ]);
    session.close();
    h.connector.close();
  });

  // Contract: a session the caller gives up on purpose is sent `end` before
  // its stream is finished: by close, by cancelling its output, and by the
  // signal of the command it runs.
  it("sends end when the caller closes a live session", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    session.close();
    await vi.waitFor(() => {
      expect(lastStream(h).at(-1)).toEqual({ type: "end" });
    });
    await vi.waitFor(() => {
      expect(h.worker.requests.at(-1)?.type).toBe("finish");
    });
    h.connector.close();
  });

  it("sends end when the caller cancels a live session's output", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    await session.output.cancel();
    await vi.waitFor(() => {
      expect(lastStream(h).at(-1)).toEqual({ type: "end" });
    });
    await vi.waitFor(() => {
      expect(h.worker.requests.at(-1)?.type).toBe("finish");
    });
    h.connector.close();
  });

  it("sends end when a command's signal aborts", async () => {
    const h = await harness();
    const controller = new AbortController();
    const reason = new Error("stopped");
    const running = runCommand(
      h.connector,
      COMPUTER,
      { mode: "exec", command: ["sleep", "60"] },
      () => Promise.reject(new Error("the session was read")),
      controller.signal,
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.waitFor(() => {
      expect(lastStream(h)).toHaveLength(1);
    });
    controller.abort(reason);
    expect(await running).toBe(reason);
    await vi.waitFor(() => {
      expect(lastStream(h).at(-1)).toEqual({ type: "end" });
    });
    h.connector.close();
  });

  // Contract: an open the endpoint refuses before the session starts, as an
  // endpoint that does not take a feature does, behaves as it always has:
  // closing it sends no `end`, and the session is cancelled once.
  it("sends no end to a session the endpoint refused", async () => {
    const cancels: string[][] = [];
    const h = await harness({ cancels });
    h.worker.answerOpen = { type: "error", code: "unsupported" };
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([
      { type: "error", code: "unsupported" },
    ]);
    session.close();
    expect(lastStream(h).map((f) => (f as { type: string }).type)).toEqual([
      "open",
    ]);
    await vi.waitFor(() => {
      expect(cancels).toEqual([[COMPUTER, SESSION]]);
    });
    h.connector.close();
  });

  // Contract: a session closed after its stream ended before its first
  // frame, with no stream left to send `end` on, is cancelled once its
  // create answers.
  it("cancels a session closed with no stream left", async () => {
    const cancels: string[][] = [];
    const h = await harness({
      holdCreate: true,
      known: { epoch: 12, sequence: 3 },
      cancels,
    });
    h.worker.answerOpen = undefined;
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    h.worker.endStream(true);
    session.close();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    h.release?.();
    await vi.waitFor(() => {
      expect(cancels).toEqual([[COMPUTER, SESSION]]);
    });
    expect(lastStream(h).map((f) => (f as { type: string }).type)).toEqual([
      "open",
    ]);
    h.connector.close();
  });

  // Contract: output the endpoint no longer held when the session was
  // reattached is reported by an `opened` with `dropped` set and `cursor`
  // at the output that follows, before that output.
  it("reports output lost while the session was reattached", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    session.write(enc.encode("ab"));
    expect(await first(session.output, 2)).toEqual([
      OPENED,
      { type: "stdout", data: enc.encode("ab") },
    ]);
    h.worker.answers.push({ frame: { ...ATTACHED, cursor: 5, dropped: true } });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    session.write(enc.encode("z"));
    expect(await first(session.output, 2)).toEqual([
      { ...ATTACHED, cursor: 5, dropped: true },
      { type: "stdout", data: enc.encode("z") },
    ]);
    session.close();
    h.connector.close();
  });

  // Contract: a session the caller closes while it is reattached is not
  // reattached: its output ends as broken, and no stream is opened for it
  // once its reattach's grant arrives.
  it("does not reattach a session closed while it is reattached", async () => {
    const h = await harness({ holdCreateAt: 2 });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    const streams = (): number =>
      h.worker.requests.filter((r) => r.type === "open-stream").length;
    const before = streams();
    session.close();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    h.release?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(streams()).toBe(before);
    h.connector.close();
  });

  // Contract: a session is renewed while it is reattached; once a renewal
  // answers that the platform no longer holds it, its reattach is given up,
  // its output ends as broken, and it is never renewed again.
  it("ends a session the platform no longer holds and stops renewing it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewals: string[][] = [];
    let gone = false;
    const h = await harness({
      holdCreateAt: 2,
      renewals,
      renew: (_computer, held, over) => {
        if (gone) held.forEach(over);
        return Promise.resolve();
      },
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    // The first answers the new dock, the second the minute after it.
    vi.advanceTimersByTime(60_000);
    expect(renewals).toEqual([[SESSION], [SESSION]]);
    gone = true;
    vi.advanceTimersByTime(60_000);
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    vi.advanceTimersByTime(60_000);
    expect(renewals).toEqual([[SESSION], [SESSION], [SESSION]]);
    h.connector.close();
  });

  /**
   * A shell whose permit lasts three minutes from the last renewal the
   * platform answered, as the platform's does. Time runs a second at a
   * time; `away` says whether the network is.
   */
  async function permitted(
    away: (second: number) => boolean,
    options: { readonly failure?: Error; readonly dock?: boolean } = {},
  ) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let second = 0;
    let renewedAt = 0;
    let lapsed = false;
    const tries: number[] = [];
    const h = await harness({
      renew: (_computer, held, over) => {
        tries.push(second);
        if (away(second))
          return Promise.reject(options.failure ?? new TypeError("no network"));
        lapsed ||= second - renewedAt >= 180;
        if (lapsed) held.forEach(over);
        else renewedAt = second;
        return Promise.resolve();
      },
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    return {
      h,
      tries,
      renewedAt: () => renewedAt,
      held: () => !lapsed && second - renewedAt < 180,
      run: async (seconds: number) => {
        for (let n = 0; n < seconds; n++) {
          second++;
          await vi.advanceTimersByTimeAsync(1_000);
          lapsed ||= second - renewedAt >= 180;
        }
      },
    };
  }

  // Contract: the platform ends a session three minutes after its last
  // renewal. A network that was away for up to 85 seconds, whichever
  // renewals it met, costs no session: a renewal that failed is tried again
  // within seconds.
  it.each([0, 20, 40, 55, 59])(
    "keeps a shell whose network is away from second %i",
    async (from) => {
      for (const seconds of [61, 85]) {
        const shell = await permitted(
          (now) => now > from && now <= from + seconds,
        );
        await shell.run(400);
        expect(shell.held(), String(seconds)).toBe(true);
        shell.h.connector.close();
      }
    },
    30_000,
  );

  // Contract: a network away for up to 110 seconds that took the dock with
  // it costs no session either: the first dock after it renews at once,
  // whatever pause a failed renewal left.
  it("renews at once on the dock after a lost one", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const shell = await permitted((now) => now > 59 && now < 169);
    await shell.run(169);
    expect(shell.renewedAt()).toBe(0);
    shell.h.worker.answerOpen = { type: "opened", session: SESSION };
    shell.h.worker.endDock();
    await settle(() => shell.renewedAt() > 0);
    expect(shell.renewedAt()).toBe(169);
    await shell.run(200);
    expect(shell.held()).toBe(true);
    shell.h.connector.close();
  });

  // Contract: while renewals fail the pause between them doubles from
  // seconds to 32, so an outage costs the platform at most ten requests a
  // session for as long as a session can outlast it.
  it("spaces out renewals that keep failing", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const shell = await permitted(() => true);
    await shell.run(179);
    const gaps = shell.tries
      .slice(1)
      .map((at, n) => at - (shell.tries[n] ?? 0));
    expect(shell.tries[0]).toBe(60);
    expect(gaps).toEqual([4, 8, 16, 32, 32]);
    shell.h.connector.close();
    const sent = shell.tries.length;
    await shell.run(120);
    expect(shell.tries).toHaveLength(sent);
  });

  // Contract: a longer pause the platform asks for is kept.
  it("waits as long as the platform asks after a refused renewal", async () => {
    const shell = await permitted((now) => now === 60, {
      failure: new ApiError({
        status: 429,
        message: "slow down",
        retryAfterMs: 20_000,
      }),
    });
    await shell.run(100);
    expect(shell.tries).toEqual([60, 80]);
    shell.h.connector.close();
  });

  // Contract: a renewal that is never answered holds up no later one, and a
  // successor that replaces a working dock renews nothing.
  it("renews each minute whatever the renewal before it does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewals: string[][] = [];
    const h = await harness({
      renewals,
      renew: () => new Promise<void>(() => undefined),
    });
    await h.connector.open(COMPUTER, { mode: "shell", ...TERMINAL });
    await vi.advanceTimersByTimeAsync(180_500);
    expect(renewals).toEqual([[SESSION], [SESSION], [SESSION]]);
    h.connector.close();
  });

  // Contract: a session that cannot be reattached within its lease of three
  // minutes from the loss is given up at that bound, whatever its attempt
  // waits for: its output ends as broken and it is no longer renewed.
  it("gives a session up at the bound of its lease", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });
    const renewals: string[][] = [];
    const h = await harness({ holdCreateAt: 2, renewals });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await settle(() => h.creates.length === 2);
    expect(h.creates).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(177_000);
    expect(renewals.at(-1)).toEqual([SESSION]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    const renewed = renewals.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(renewals).toHaveLength(renewed);
    h.connector.close();
  }, 30_000);

  // Contract: a reattach the endpoint refuses for good ends the session's
  // output as broken and stops its renewals; nothing is created again.
  it("ends a session whose reattach the endpoint refuses", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewals: string[][] = [];
    const h = await harness({ renewals });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.answers.push({ frame: { type: "error", code: "ended" } });
    h.worker.endDock();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    // The new dock renewed it before the endpoint refused it.
    vi.advanceTimersByTime(60_000);
    expect(renewals).toEqual([[SESSION]]);
    expect(h.creates.map((c) => c.endpoint?.mode)).toEqual([
      "shell",
      "reattach",
    ]);
    h.connector.close();
  });
});

describe("a lost session's reattach, case by case", () => {
  const SESSION = "01954e20-7540-7ec4-93ec-14f783e6ab20";
  const OPENED = { type: "opened", session: "s-1" } as const;
  const ATTACHED = { type: "opened", session: SESSION } as const;

  afterEach(() => {
    vi.useRealTimers();
  });

  function lastStream(h: Harness): unknown[] {
    return [...h.worker.sent.values()].at(-1) ?? [];
  }

  function types(frames: unknown[]): string[] {
    return frames.map((f) => (f as { type: string }).type);
  }

  // Contract: what is written to a terminal while it is reattached waits and
  // is sent in order on the reattached stream, after its open.
  it("sends what was typed while a terminal reattached, in order", async () => {
    const h = await harness({ holdCreateAt: 2 });
    h.worker.echo = false;
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    session.write(enc.encode("1"));
    session.resize({ cols: 100, rows: 30 });
    session.write(enc.encode("2"));
    h.worker.answers.push({ frame: ATTACHED });
    h.release?.();
    await vi.waitFor(() => {
      expect(lastStream(h)).toHaveLength(4);
    });
    expect(lastStream(h).slice(1)).toEqual([
      { type: "stdin", data: encodeBase64(enc.encode("1")) },
      { type: "resize", size: { cols: 100, rows: 30 } },
      { type: "stdin", data: encodeBase64(enc.encode("2")) },
    ]);
    session.close();
    h.connector.close();
  });

  // Contract: the input's end of a session without a terminal, given while
  // it is reattached, is sent once, first, on the reattached stream.
  it("sends the input's end once when it is given while reattaching", async () => {
    const h = await harness({ holdCreateAt: 2 });
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["cat"],
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    session.closeInput();
    h.worker.answers.push({ frame: ATTACHED });
    h.release?.();
    await vi.waitFor(() => {
      expect(types(lastStream(h))).toEqual(["open", "close_input"]);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(types(lastStream(h))).toEqual(["open", "close_input"]);
    session.close();
    h.connector.close();
  });

  // Contract: input written to a session without a terminal while it is
  // reattached is not sent: the reattached stream is sent `end`, and the
  // output ends as broken with `inputLost`.
  it("ends as input lost when input is written while it reattaches", async () => {
    const h = await harness({ holdCreateAt: 2 });
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["cat"],
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    session.write(enc.encode("x"));
    h.worker.answers.push({ frame: ATTACHED });
    h.release?.();
    expect(await first(session.output, 1)).toEqual([
      { type: "broken", inputLost: true },
    ]);
    await vi.waitFor(() => {
      expect(types(lastStream(h))).toEqual(["open", "end"]);
    });
    session.close();
    h.connector.close();
  });

  // Contract: a reattach IDYL refuses for good ends the session as broken at
  // once, with no attempt after it.
  it("ends when IDYL refuses the reattach", async () => {
    const h = await harness({
      refuseCreateAt: {
        n: 2,
        error: new ApiError({
          status: 404,
          code: "COMPUTER_SESSION_NOT_FOUND",
          message: "gone",
        }),
      },
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.creates).toHaveLength(2);
    h.connector.close();
  });

  // Contract: a machine that does not answer for a moment ends no session.
  // The reattach is tried again once the platform's refusals stop, sooner
  // than the minute they advise, and the output carries on where it was.
  it("carries a terminal on after its machine was away", async () => {
    const h = await harness({
      refuseCreateAt: { n: 2, last: 3, error: machineAway() },
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    h.worker.deliver({ type: "stdout", data: encodeBase64(enc.encode("ab")) });
    expect(await first(session.output, 2)).toEqual([
      OPENED,
      { type: "stdout", data: enc.encode("ab") },
    ]);
    h.worker.answers.push({ frame: { ...ATTACHED, cursor: 2 } });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach", cursor: 2 });
    });
    h.worker.deliver({ type: "stdout", data: encodeBase64(enc.encode("cd")) });
    expect(await first(session.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("cd") },
    ]);
    expect(h.creates).toHaveLength(4);
    session.close();
    h.connector.close();
  });

  // Contract: a grant the platform admits and then fails because the machine
  // does not answer is the same absence, and is asked for again.
  it("carries a terminal on after a grant failed on an absent machine", async () => {
    let created = 0;
    const h = await harness({
      answer: (session) => {
        created += 1;
        return created === 2
          ? {
              ...session,
              status: {
                phase: "failed",
                reason: "COMPUTER_UNREACHABLE",
                readyBy: session.status.readyBy,
              },
            }
          : session;
      },
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.answers.push({ frame: { ...ATTACHED, cursor: 0 } });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach", cursor: 0 });
    });
    h.worker.deliver({ type: "stdout", data: encodeBase64(enc.encode("ab")) });
    expect(await first(session.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("ab") },
    ]);
    expect(h.creates).toHaveLength(3);
    session.close();
    h.connector.close();
  });

  // Contract: the pauses that grew while the machine was away hold up no
  // other failure. Once the machine answers again and something else fails,
  // the next attempt comes at the ordinary pace.
  it("goes back to the ordinary pace once the machine answers", async () => {
    const at: number[] = [];
    const busy = new ApiError({ status: 503, code: "BUSY", message: "busy" });
    const h = await harness({
      refuseCreateAt: {
        n: 2,
        last: Infinity,
        error: (n) => (n < 12 ? machineAway() : busy),
      },
      renew: () => Promise.resolve(),
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    h.worker.endDock();
    for (let i = 0; i < 2_000 && h.creates.length < 15; i++) {
      await vi.advanceTimersByTimeAsync(50);
      while (at.length < h.creates.length) at.push(Date.now());
    }
    const gap = (n: number): number => (at[n - 1] ?? 0) - (at[n - 2] ?? 0);
    expect(gap(12)).toBeGreaterThan(3_900);
    // At most two seconds, and one step of the clock on either side.
    for (const n of [13, 14, 15]) expect(gap(n)).toBeLessThanOrEqual(2_100);
    session.close();
    h.connector.close();
  });

  // Contract: a machine that stays away ends the session when its lease would
  // have lapsed, and is asked for it a bounded number of times until then.
  it("gives a session up when its machine stays away for its lease", async () => {
    const at: number[] = [];
    const h = await harness({
      refuseCreateAt: { n: 2, last: Infinity, error: machineAway() },
      renew: () => Promise.resolve(),
    });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    h.worker.endDock();
    const seenEnd = new Set<true>();
    const last = first(session.output, 1).then((frames) => {
      seenEnd.add(true);
      return frames;
    });
    for (let seen = 1; seenEnd.size === 0 && Date.now() - start < 200_000;) {
      await vi.advanceTimersByTimeAsync(50);
      if (h.creates.length > seen) {
        seen = h.creates.length;
        at.push(Date.now() - start);
      }
    }
    expect(await last).toEqual([{ type: "broken" }]);
    expect(Date.now() - start).toBeGreaterThan(170_000);
    expect(Date.now() - start).toBeLessThanOrEqual(180_050);
    expect(at.length).toBeGreaterThan(20);
    expect(at.length).toBeLessThan(56);
    expect(
      Math.max(...at.slice(1).map((t, i) => t - (at[i] ?? 0))),
    ).toBeLessThanOrEqual(8_050);
    h.connector.close();
  });

  // A missing session may have run the command. Its reattach can fail
  // before the replacement dock is ready, and only the caller may retry.
  it("rejects the command when reattach fails before the dock is ready", async () => {
    const options = {
      certificateGate: Promise.resolve(),
      refuseCreateAt: {
        n: 2,
        error: new ApiError({
          status: 404,
          code: "NOT_FOUND",
          message: "gone",
        }),
      },
    };
    const h = await harness(options);
    const running = refusal(
      runCommand(
        h.connector,
        COMPUTER,
        { mode: "exec", command: ["true"] },
        () => Promise.reject(new Error("the session was read")),
        undefined,
      ),
    );
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "exec" });
    });
    let admit!: () => void;
    options.certificateGate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      h.worker.endDock();
      await vi.waitFor(() => {
        expect(h.creates[1]?.endpoint).toEqual({
          mode: "reattach",
          session: SESSION,
        });
      });
      // Give Node.js a turn to report a rejection without a handler.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      const error = await running;
      expect(error).toBeInstanceOf(CommandSessionError);
      expect(error).toMatchObject({ code: "broken" });
      expect(h.creates).toHaveLength(2);
      expect(h.worker.sent.size).toBe(1);
    } finally {
      process.off("unhandledRejection", unhandled);
      admit();
      h.connector.close();
    }
  });

  // Contract: an endpoint that holds no grant for the reattach is answered
  // by a new grant, and the session carries on.
  it("creates again when the endpoint holds no grant", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.answers.push({ frame: { type: "error", code: "not_granted" } });
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(3);
    });
    expect(h.creates.slice(1).map((c) => c.endpoint)).toEqual([
      { mode: "reattach", session: SESSION },
      { mode: "reattach", session: SESSION },
    ]);
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach" });
    });
    session.write(enc.encode("on"));
    expect(await first(session.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("on") },
    ]);
    session.close();
    h.connector.close();
  });

  // Contract: a reattached `opened` that names another session fails the
  // reattach for good.
  it("ends when the reattached opened names another session", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    expect(h.creates).toHaveLength(2);
    h.connector.close();
  });

  // Contract: a loss after a session's last frame ends it as before: a
  // shell after its exit; an exec between its exit and its save result is
  // reattached and its save result arrives.
  it("does not reattach after the last frame", async () => {
    const shell = await harness();
    const done = await shell.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    shell.worker.deliver({ type: "exit", code: 0 });
    expect(await first(done.output, 2)).toEqual([
      OPENED,
      { type: "exit", code: 0 },
    ]);
    shell.worker.endDock();
    expect(await first(done.output, 1)).toEqual([{ type: "broken" }]);
    expect(shell.creates).toHaveLength(1);
    shell.connector.close();

    const exec = await harness();
    const saving = await exec.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
    });
    exec.worker.deliver({ type: "exit", code: 0 });
    expect(await first(saving.output, 2)).toEqual([
      OPENED,
      { type: "exit", code: 0 },
    ]);
    exec.worker.answers.push({ frame: ATTACHED });
    exec.worker.endDock();
    await vi.waitFor(() => {
      expect(lastStream(exec)[0]).toMatchObject({ mode: "reattach" });
    });
    exec.worker.deliver({ type: "saved", outcome: "published", revision: 2 });
    expect(await first(saving.output, 1)).toEqual([
      { type: "saved", outcome: "published", revision: 2 },
    ]);
    saving.close();
    exec.connector.close();
  });

  // Contract: an exec that wants no save result asks for none, when it opens
  // and when it is reattached, and its exit is its last frame: a loss after
  // it ends the output and reattaches nothing.
  it("ends an exec without its save result at its exit", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
      saveResult: false,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    expect(lastStream(h)[0]).toMatchObject({ features: ["reattach"] });
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({
        mode: "reattach",
        features: ["reattach"],
      });
    });
    h.worker.deliver({ type: "exit", code: 0 });
    expect(await first(session.output, 1)).toEqual([{ type: "exit", code: 0 }]);
    const creates = h.creates.length;
    h.worker.endDock();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    expect(h.creates).toHaveLength(creates);
    h.connector.close();
  });

  // Contract: a session whose exit has arrived is closed without `end`: its
  // command is over, and nothing is left to end.
  it("sends no end to an exec closed after its exit", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "exec",
      command: ["true"],
      saveResult: false,
    });
    h.worker.deliver({ type: "exit", code: 0 });
    expect(await first(session.output, 2)).toEqual([
      OPENED,
      { type: "exit", code: 0 },
    ]);
    session.close();
    expect(types(lastStream(h))).toEqual(["open"]);
    h.connector.close();
  });

  // Contract: a stream lost before its first frame, whose session the
  // caller never closes, leaves the renewals at once.
  it("stops renewing a session whose output ends broken", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewals: string[][] = [];
    const h = await harness({ renewals });
    h.worker.answerOpen = undefined;
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    await vi.waitFor(() => {
      expect(session.id).toBe(SESSION);
    });
    h.worker.endStream(true);
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    vi.advanceTimersByTime(60_000);
    expect(renewals).toEqual([]);
    h.connector.close();
  });

  // Contract: a dock that ends as the Worker reports it, its Computer
  // connections and lanes first and then the dock, costs a reattach no
  // attempt: one grant, made once the dock's end is known, and one stream on
  // the new dock; no request names the dock that ended.
  it("reattaches at the first attempt when the Worker ends a dock", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock(undefined, true);
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach" });
    });
    expect(h.creates.map((c) => c.endpoint?.mode)).toEqual([
      "shell",
      "reattach",
    ]);
    expect(h.worker.deadDock).toBe(0);
    const streams = h.worker.requests.filter((r) => r.type === "open-stream");
    expect(streams.map((r) => (r as { dock: number }).dock)).toEqual([1, 2]);
    session.write(enc.encode("on"));
    expect(await first(session.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("on") },
    ]);
    session.close();
    h.connector.close();
  });

  /** The opens of mode `reattach` the endpoint was sent, in order. */
  function reattachOpens(
    h: Harness,
  ): { readonly mode?: string; readonly requestID?: string }[] {
    return [...h.worker.sent.values()]
      .map((frames) => frames[0] as { mode?: string; requestID?: string })
      .filter((open) => open.mode === "reattach");
  }

  // Contract: a grant serves one reattach. A session lost again after it was
  // reattached is reattached under a new grant, and its stream names the new
  // grant's request ID, never one already sent.
  it("creates a new grant for each loss after a reattach", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(reattachOpens(h)).toHaveLength(1);
    });
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(reattachOpens(h)).toHaveLength(2);
    });
    expect(h.creates.map((c) => c.endpoint?.mode)).toEqual([
      "shell",
      "reattach",
      "reattach",
    ]);
    const [once, again] = reattachOpens(h);
    expect(once?.requestID).toBe(h.creates[1]?.idempotencyKey);
    expect(again?.requestID).toBe(h.creates[2]?.idempotencyKey);
    expect(again?.requestID).not.toBe(once?.requestID);
    session.write(enc.encode("on"));
    expect(await first(session.output, 1)).toEqual([
      { type: "stdout", data: enc.encode("on") },
    ]);
    session.close();
    h.connector.close();
  });

  // Contract: one grant is tried for 30 s while the Computer cannot be
  // reached, with no create for each attempt, and is then created again.
  it("tries one grant for 30 s, then creates another", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    for (let i = 0; i < 200; i++) h.worker.next.push({ failed: "transport" });
    h.worker.endDock();
    await settle(() => h.creates.length === 2);
    expect(h.creates).toHaveLength(2);
    const reached = (): number =>
      h.worker.requests.filter((r) => r.type === "open-computer").length;
    const before = reached();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.creates).toHaveLength(2);
    expect(reached() - before).toBeGreaterThan(3);
    await settle(() => h.creates.length === 3);
    expect(h.creates.map((c) => c.endpoint?.mode)).toEqual([
      "shell",
      "reattach",
      "reattach",
    ]);
    session.close();
    h.connector.close();
  }, 30_000);

  // Contract: a create IDYL refuses with HTTP 429 is followed by the next no
  // earlier than its Retry-After, and no later than 30 s however long it
  // asks.
  it("waits as IDYL asks before the next create, at most 30 s", async () => {
    for (const [asked, waits] of [
      [5_000, 5_000],
      [120_000, 30_000],
    ] as const) {
      const h = await harness({
        refuseCreateAt: {
          n: 2,
          error: new ApiError({
            status: 429,
            code: "RATE_LIMITED",
            message: "slow down",
            retryAfterMs: asked,
          }),
        },
      });
      const session = await h.connector.open(COMPUTER, {
        mode: "shell",
        ...TERMINAL,
      });
      expect(await first(session.output, 1)).toEqual([OPENED]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      h.worker.answers.push({ frame: ATTACHED });
      h.worker.endDock();
      await settle(() => h.creates.length === 2);
      expect(h.creates).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(waits - 200);
      expect(h.creates).toHaveLength(2);
      await settle(() => h.creates.length === 3);
      expect(h.creates).toHaveLength(3);
      session.close();
      h.connector.close();
      vi.useRealTimers();
    }
  }, 30_000);

  // Contract: a reattach after a dock the edge ended with a retry-after
  // docks again, and creates its grant, no earlier than the edge allows.
  it("docks again no earlier than the edge asks", async () => {
    const h = await harness();
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const docks = (): number =>
      h.worker.requests.filter((r) => r.type === "dock").length;
    h.worker.answers.push({ frame: ATTACHED });
    h.worker.endDock(5_000);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(docks()).toBe(1);
    expect(h.creates).toHaveLength(1);
    await settle(() => docks() === 2 && h.creates.length === 2);
    expect(docks()).toBe(2);
    expect(h.creates).toHaveLength(2);
    session.close();
    h.connector.close();
  }, 30_000);

  // Contract: the connector's close stops a reattach under way: the
  // session's output ends as broken and nothing is attempted after it.
  it("stops a reattach when the connector closes", async () => {
    const h = await harness({ holdCreateAt: 2 });
    const session = await h.connector.open(COMPUTER, {
      mode: "shell",
      ...TERMINAL,
    });
    expect(await first(session.output, 1)).toEqual([OPENED]);
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(h.creates).toHaveLength(2);
    });
    h.connector.close();
    expect(await first(session.output, 1)).toEqual([{ type: "broken" }]);
    h.release?.();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.creates).toHaveLength(2);
  });

  // Contract: a command whose output the endpoint no longer held when it was
  // reattached resolves with `outputLost`.
  it("marks a command's output as lost", async () => {
    const h = await harness();
    const running = runCommand(
      h.connector,
      COMPUTER,
      { mode: "exec", command: ["seq", "100"] },
      () => Promise.reject(new Error("the session was read")),
      undefined,
    );
    await vi.waitFor(() => {
      expect(lastStream(h)).toHaveLength(1);
    });
    h.worker.deliver({ type: "stdout", data: encodeBase64(enc.encode("1")) });
    h.worker.answers.push({ frame: { ...ATTACHED, cursor: 9, dropped: true } });
    h.worker.endDock();
    await vi.waitFor(() => {
      expect(lastStream(h)[0]).toMatchObject({ mode: "reattach" });
    });
    h.worker.deliver({ type: "stdout", data: encodeBase64(enc.encode("9")) });
    h.worker.deliver({ type: "exit", code: 0 });
    h.worker.deliver({ type: "saved", outcome: "published", revision: 4 });
    expect(await running).toMatchObject({
      exitCode: 0,
      stdout: "19",
      outputLost: true,
    });
    h.connector.close();
  });
});
